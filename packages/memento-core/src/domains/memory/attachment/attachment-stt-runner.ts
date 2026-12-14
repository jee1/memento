/* eslint-disable security/detect-non-literal-fs-filename -- 운영자가 정한 받아쓰기 명령의 첫 칸과 /proc/<자식 pid>/oom_score_adj 만 다룬다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 받아쓰기 명령 실행기(#1937 단계 4, spec 19.5). 셸 없이 argv 로만 띄우고, env 는 허용 목록만 넘긴다.
 * 명령 출력은 믿지 못할 글이라 크기 상한, 제어 문자 지우기, 공백 정리를 거친다(서버 머리 줄 막기는 본문을 쓸 때 renderTranscribedLines 가 한다).
 * 받아쓰기를 켠 설치에서만 boot 가 동적으로 불러온다.
 */
import { MAX_TIMER_MS } from '../../../shared/utils/timer-delay.js';
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../../../shared/utils/logger.js';
import { tidyConvertedText } from './attachment-body.js';
import type { TranscriptionErrorCode } from './attachment-errors.js';
import { processMarkOf, signalGroup, terminateRecordedGroup } from './attachment-proc.js';
import { sttConverterOf } from './attachment-stt-converter.js';
import type { TranscriptionJobRow } from './attachment-transcription-job.js';
import type { TranscriptionOutcome, TranscriptionRun, TranscriptionRunner } from './attachment-transcription-worker.js';

/** 서버 env 에 있을 때만 자식에 넘기는 이름(spec 19.5). API 토큰, 관리자 키, LLM 키, MEMENTO_* 는 넘기지 않는다 */
const STT_ENV_ALLOWLIST = [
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

/** 표준 출력 상한(19.4). 30분 받아쓴 글(약 30KB)의 30배 */
const STT_STDOUT_LIMIT_BYTES = 1024 * 1024;
const CHILD_PRIORITY = 10;
const OOM_SCORE_ADJ = '1000';
/** \n, \t 밖의 C0, DEL, C1 제어 문자. 줄바꿈 꼴(\r, U+0085)은 tidyConvertedText 가 먼저 \n 으로 바꾼다 */
const CONTROL_CHARS = /[^\P{Cc}\n\t]/gu;

/**
 * 기동 때 명령 첫 칸 검사(spec 19.5): 링크를 따라간 끝이 일반 파일이고 실행 권한이 있는가.
 * venv 의 python 은 보통 심볼릭 링크라 lstat 이 아니라 stat 으로 본다. 모양(JSON, 절대 경로)은 설정 해석이 이미 봤다
 */
export function isRunnableSttCommand(argv: readonly string[]): boolean {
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
  for (const name of STT_ENV_ALLOWLIST) {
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
export function cleanTranscript(bytes: Buffer): string {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return tidyConvertedText(tidyConvertedText(decoded).replace(CONTROL_CHARS, ''));
}

type Stop = 'timeout' | 'overflow' | null;

export interface SttRunnerOptions {
  argv: readonly string[];
  timeLimitMs: (job: TranscriptionJobRow) => number;
  /** 시간 상한의 SIGTERM 뒤 SIGKILL 까지 */
  killGraceMs?: number;
}

/**
 * 받아쓰기 실행기. 자식은 자기 프로세스 묶음의 우두머리(detached)라 신호를 묶음에 보내 손자(ffmpeg 등)도 함께 끝낸다.
 * 우두머리가 끝나면(exit) 남은 손자를 묶음째 끝낸다. 손자가 표준 출력을 쥐고 있어도 close 를 기다리며 멈추지 않는다
 */
export function createSttRunner(options: SttRunnerOptions): TranscriptionRunner {
  const argv = [...options.argv];
  const converter = sttConverterOf(argv);
  const killGraceMs = options.killGraceMs ?? 3000;
  return {
    start(job, { spoolPath, workDir }): TranscriptionRun {
      const child = spawn(argv[0]!, [...argv.slice(1), spoolPath], {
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
      if (pid === undefined) throw new Error('받아쓰기 명령을 띄우지 못했습니다');
      lowerChildPriority(pid);
      const mark = processMarkOf(pid);
      const outcome = new Promise<TranscriptionOutcome>((resolve) => {
        const chunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stop: Stop = null;
        // 우두머리가 끝난 뒤 남은 파이프 조각으로 넘쳐도 실패다(신호는 terminate 가 exited 를 보고 건너뛴다)
        let overflowed = false;
        let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
        let killTimer: NodeJS.Timeout | null = null;
        const terminate = (reason: Exclude<Stop, null>) => {
          if (stop || exited) return;
          stop = reason;
          if (reason === 'overflow') {
            signalGroup(pid, 'SIGKILL');
            return;
          }
          signalGroup(pid, 'SIGTERM');
          killTimer = setTimeout(() => {
            if (!exited) signalGroup(pid, 'SIGKILL');
          }, killGraceMs);
          killTimer.unref();
        };
        const timer = setTimeout(() => terminate('timeout'), Math.min(options.timeLimitMs(job), MAX_TIMER_MS));
        timer.unref();
        child.stdout!.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > STT_STDOUT_LIMIT_BYTES) {
            overflowed = true;
            terminate('overflow');
          } else if (!overflowed) chunks.push(chunk);
        });
        // 안 읽으면 파이프가 차 자식이 멈춘다. 받아쓴 글이 들기도 해 길이만 센다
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
          logger.debug('받아쓰기 명령이 끝났습니다', { exitCode: code, signal, stderrBytes, stdoutBytes });
          resolve(settle());
        });
        const settle = (): TranscriptionOutcome => {
          const fail = (error: TranscriptionErrorCode): TranscriptionOutcome => ({ ok: false, error });
          if (stop === 'timeout') return fail('attachment_conversion_timeout');
          if (overflowed || spawnError) return fail('attachment_conversion_failed');
          if (exited?.signal === 'SIGKILL') {
            // 실행기가 보내지 않은 SIGKILL 은 커널 OOM(oom_score_adj 1000 이라 서버보다 먼저 죽는다)이거나 일꾼의 중단(기억 삭제, 서버 종료)이다
            logger.warn('받아쓰기 명령이 SIGKILL 로 끝났습니다. 기억 삭제나 서버 종료 때가 아니면 메모리 부족입니다. 받아쓰기를 켜면 기계에 8GB 이상 여유가 필요합니다', { code: 'stt_oom' });
            return fail('attachment_conversion_failed');
          }
          if (exited?.code !== 0) return fail('attachment_conversion_failed');
          const text = cleanTranscript(Buffer.concat(chunks));
          return text ? { ok: true, text, converter } : fail('attachment_conversion_empty');
        };
      });
      return { pid, outcome };
    },
  };
}
