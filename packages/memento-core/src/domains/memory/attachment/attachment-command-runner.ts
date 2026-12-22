/* eslint-disable security/detect-non-literal-fs-filename -- 운영자가 정한 명령의 첫 칸과 /proc/<자식 pid>/oom_score_adj 만 다룬다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 운영자가 정한 첨부 명령을 띄우고 끝내는 자리(#1937, spec 19.5, 21.4). 셸 없이 argv 로만 띄우고, env 는 허용 목록만 넘긴다.
 * 받아쓰기(attachment-stt-runner.ts)와 그림 설명(attachment-describe-runner.ts)이 함께 쓰고, 끝난 모양을 저마다의 결과로 옮긴다.
 * 명령 출력은 믿지 못할 글이라 크기 상한, 제어 문자 지우기, 공백 정리를 거친다(서버 머리 줄 막기는 본문을 쓸 때 한다).
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../../../shared/utils/logger.js';
import { MAX_TIMER_MS } from '../../../shared/utils/timer-delay.js';
import { tidyConvertedText } from './attachment-body.js';
import { processMarkOf, signalGroup, terminateRecordedGroup } from './attachment-proc.js';

/** 서버 env 에 있을 때만 자식에 넘기는 이름(spec 19.5). API 토큰, 관리자 키, LLM 키, 프록시, MEMENTO_* 는 넘기지 않는다 */
const COMMAND_ENV_ALLOWLIST = [
  'PATH',
  'LANG',
  'LC_ALL',
  'HOME',
  'XDG_CACHE_HOME',
  'HF_HOME',
  'HF_HUB_OFFLINE',
  'OMP_NUM_THREADS',
  'CUDA_VISIBLE_DEVICES',
] as const;

const CHILD_PRIORITY = 10;
const OOM_SCORE_ADJ = '1000';
/** \n, \t 밖의 C0, DEL, C1 제어 문자. 줄바꿈 꼴(\r, U+0085)은 tidyConvertedText 가 먼저 \n 으로 바꾼다 */
const CONTROL_CHARS = /[^\P{Cc}\n\t]/gu;

/**
 * 기동 때 명령 첫 칸 검사(spec 19.5): 링크를 따라간 끝이 일반 파일이고 실행 권한이 있는가.
 * venv 의 python 은 보통 심볼릭 링크라 lstat 이 아니라 stat 으로 본다. 모양(JSON, 절대 경로)은 설정 해석이 이미 봤다
 */
export function isRunnableCommand(argv: readonly string[]): boolean {
  const program = argv[0];
  if (!program || !path.isAbsolute(program)) return false;
  try {
    if (!statSync(program).isFile()) return false;
    accessSync(program, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function childEnv(workDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of COMMAND_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, TMPDIR: workDir };
}

/** 외부 실행 파일이라 자식이 먼저 쓰게 할 수 없다. 띄운 직후 부모가 쓴다. 못 쓰는 기계(/proc 없음, 권한)는 넘어간다 */
function lowerChildPriority(pid: number): void {
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, OOM_SCORE_ADJ);
  } catch {
    // /proc 가 없는 macOS, 이미 끝난 자식
  }
  try {
    os.setPriority(pid, CHILD_PRIORITY);
  } catch {
    // 이미 끝난 자식
  }
}

/** 명령 출력(바이트)을 본문에 넣을 글로. 틀린 UTF-8 은 U+FFFD, 줄바꿈 꼴을 \n 으로 맞춘 뒤 제어 문자를 지운다 */
export function cleanCommandOutput(bytes: Buffer): string {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return tidyConvertedText(tidyConvertedText(decoded).replace(CONTROL_CHARS, ''));
}

export interface CommandRunOptions {
  argv: readonly string[];
  /** 로그 문구에 쓰는 이름 */
  label: string;
  spoolPath: string;
  workDir: string;
  timeLimitMs: number;
  stdoutLimitBytes: number;
  /** 표준 출력이 상한을 넘을 때. fail 은 곧바로 묶음을 끝내고, truncate 는 앞부분만 두고 명령이 끝나기를 기다린다 */
  onOverflow: 'fail' | 'truncate';
  /** 시간 상한의 SIGTERM 뒤 SIGKILL 까지 */
  killGraceMs?: number;
}

/** 명령이 끝난 모양. 부르는 쪽이 실패 코드로 옮긴다 */
export type CommandEnd =
  | { kind: 'timeout' }
  | { kind: 'overflow' }
  | { kind: 'spawn_error' }
  /** 실행기가 보내지 않은 신호로 끝남. SIGKILL 은 메모리 부족이거나 일꾼의 중단이다 */
  | { kind: 'signal'; signal: NodeJS.Signals | null }
  | { kind: 'exit'; code: number; text: string };

/**
 * 명령을 띄운다. 띄우지 못하면 던진다. 자식은 자기 프로세스 묶음의 우두머리(detached)라 신호를 묶음에 보내 손자(ffmpeg 등)도 함께 끝낸다.
 * 우두머리가 끝나면(exit) 남은 손자를 묶음째 끝낸다. 손자가 표준 출력을 쥐고 있어도 close 를 기다리며 멈추지 않는다
 */
export function startCommand(options: CommandRunOptions): { pid: number; end: Promise<CommandEnd> } {
  const { argv, label, workDir, stdoutLimitBytes } = options;
  const killGraceMs = options.killGraceMs ?? 3000;
  const child = spawn(argv[0]!, [...argv.slice(1), options.spoolPath], {
    shell: false,
    detached: true,
    cwd: workDir,
    env: childEnv(workDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 띄우기 실패(ENOENT, EACCES)는 비동기 error 로 온다. 받는 쪽이 없으면 서버가 내려간다
  let spawnError: Error | null = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`${label} 명령을 띄우지 못했습니다`);
  lowerChildPriority(pid);
  const mark = processMarkOf(pid);
  const end = new Promise<CommandEnd>((resolve) => {
    const chunks: Buffer[] = [];
    let keptBytes = 0;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stopping = false;
    let timedOut = false;
    // 우두머리가 끝난 뒤 남은 파이프 조각으로 넘쳐도 실패다(신호는 terminate 가 exited 를 보고 건너뛴다)
    let overflowed = false;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    const terminate = (reason: 'timeout' | 'overflow') => {
      if (stopping || exited) return;
      stopping = true;
      if (reason === 'overflow') {
        signalGroup(pid, 'SIGKILL');
        return;
      }
      timedOut = true;
      signalGroup(pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (!exited) signalGroup(pid, 'SIGKILL');
      }, killGraceMs);
      killTimer.unref();
    };
    const timer = setTimeout(() => terminate('timeout'), Math.min(options.timeLimitMs, MAX_TIMER_MS));
    timer.unref();
    child.stdout!.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > stdoutLimitBytes && options.onOverflow === 'fail') {
        overflowed = true;
        terminate('overflow');
        return;
      }
      const kept = chunk.subarray(0, stdoutLimitBytes - keptBytes);
      if (kept.length === 0) return;
      keptBytes += kept.length;
      chunks.push(kept);
    });
    // 안 읽으면 파이프가 차 자식이 멈춘다. 결과 글이 들기도 해 길이만 센다
    child.stderr!.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
    });
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      // 우두머리가 끝나도 손자가 남기도 한다. 띄울 때 읽은 시작 표시로 대조해 재사용된 pid 의 묶음은 건드리지 않는다
      if (mark.startTime !== '') terminateRecordedGroup(mark, undefined, 'SIGKILL');
      // 시작 표시가 없으면(/proc 없음, 너무 빨리 끝남) 대조 없이 묶음에 보낸다. 손자가 남아 묶음이 살아 있는 동안 그 번호는 재사용되지 않는다.
      // shortcut: 묶음이 비고 같은 번호가 새 묶음 우두머리로 쓰이는 이 틱 안의 경합은 막지 못한다, 겪으면 pidfd 로 바꾼다
      else signalGroup(pid, 'SIGKILL');
    });
    child.on('close', () => {
      const { code, signal } = exited ?? { code: null, signal: null };
      logger.debug(`${label} 명령이 끝났습니다`, { exitCode: code, signal, stderrBytes, stdoutBytes });
      if (timedOut) return resolve({ kind: 'timeout' });
      if (overflowed) return resolve({ kind: 'overflow' });
      if (spawnError) return resolve({ kind: 'spawn_error' });
      if (code === null) return resolve({ kind: 'signal', signal });
      resolve({ kind: 'exit', code, text: cleanCommandOutput(Buffer.concat(chunks)) });
    });
  });
  return { pid, end };
}
