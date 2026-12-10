/* eslint-disable security/detect-non-literal-fs-filename -- /proc 아래 고정 모양 경로만 읽는다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 받아쓰기 자식과 일꾼을 가리키는 프로세스 표시(#1937 단계 4, spec 19.2).
 * 같은 boot, 같은 pid 네임스페이스 안에서 pid 와 starttime 이 프로세스 하나를 가리킨다. /proc 가 없는 기계는 bootId 'noproc'.
 */
import { readFileSync, statSync } from 'node:fs';
import type { ProcessMark } from './attachment-transcription-job.js';

export interface HostMark {
  bootId: string;
  pidNs: string;
}

const NO_PROC_BOOT_ID = 'noproc';

let cachedHost: HostMark | null = null;

/** 프로세스가 사는 동안 바뀌지 않아 한 번만 읽는다 */
export function hostMark(): HostMark {
  if (cachedHost) return cachedHost;
  let bootId: string;
  try {
    bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || NO_PROC_BOOT_ID;
  } catch {
    bootId = NO_PROC_BOOT_ID;
  }
  let pidNs = '';
  try {
    pidNs = String(statSync('/proc/self/ns/pid').ino);
  } catch {
    // 네임스페이스를 못 읽으면 빈 값. 같은 기계의 빈 값끼리만 같다
  }
  cachedHost = { bootId, pidNs };
  return cachedHost;
}

export interface ProcStat {
  state: string;
  pgid: number;
  startTime: string;
}

/** /proc/<pid>/stat 한 줄. 프로세스 이름에 괄호와 공백이 들기도 해 마지막 ')' 뒤부터 센다(state 가 3번째 칸) */
export function parseProcStat(text: string): ProcStat | null {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const pgid = Number(fields[2]);
  const startTime = fields[19];
  if (!state || !Number.isInteger(pgid) || !startTime || !/^\d+$/.test(startTime)) return null;
  return { state, pgid, startTime };
}

function readProcStat(pid: number): ProcStat | null {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

export function processMarkOf(pid: number, here: HostMark = hostMark()): ProcessMark {
  const stat = here.bootId === NO_PROC_BOOT_ID ? null : readProcStat(pid);
  return { bootId: here.bootId, pidNs: here.pidNs, pid, startTime: stat?.startTime ?? '' };
}

/** 묶음 신호를 보내면 안 되는 pid: init, 0 이하, 이 서버 자신의 묶음 */
function isUnsafeGroup(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return true;
  const self = readProcStat(process.pid);
  return self !== null && self.pgid === pid;
}

/** 묶음 전체에 신호. 묶음이 없으면(ESRCH) false */
export function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (isUnsafeGroup(pid)) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

export type OwnerLiveness = 'alive' | 'dead' | 'foreign';

/** 점유한 일꾼이 살았는지. 다른 네임스페이스는 볼 수 없어 'foreign'(부르는 쪽이 시간 상한까지 기다린다) */
export function ownerLiveness(mark: ProcessMark, here: HostMark = hostMark()): OwnerLiveness {
  if (mark.bootId !== here.bootId) return 'dead';
  if (here.bootId === NO_PROC_BOOT_ID) return pidExists(mark.pid) ? 'alive' : 'dead';
  if (mark.pidNs !== here.pidNs) return 'foreign';
  const stat = readProcStat(mark.pid);
  // 거두지 않은 좀비는 죽은 주인이다
  return stat !== null && stat.state !== 'Z' && mark.startTime !== '' && stat.startTime === mark.startTime ? 'alive' : 'dead';
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export type TerminateResult = 'killed' | 'gone' | 'reused' | 'foreign';

/**
 * 기록된 자식 묶음을 끝낸다(spec 19.2 자식 끝내기 규칙). 'foreign' 밖의 결과는 부르는 쪽이 child 를 비워도 된다.
 * 우두머리가 이미 없어도 묶음에 SIGKILL 을 보내 손자를 끝낸다. 리눅스는 살아 있는 묶음 id 인 pid 를 새로 내주지 않는다
 */
export function terminateRecordedGroup(
  mark: ProcessMark,
  here: HostMark = hostMark(),
  signal: NodeJS.Signals = 'SIGKILL',
): TerminateResult {
  if (mark.bootId !== here.bootId) return 'gone';
  // /proc 가 없으면 남의 자식을 가려낼 수 없어 찾지 않는다
  if (here.bootId === NO_PROC_BOOT_ID) return 'gone';
  if (mark.pidNs !== here.pidNs) return 'foreign';
  const stat = readProcStat(mark.pid);
  if (stat && (mark.startTime === '' || stat.startTime !== mark.startTime)) return 'reused';
  return signalGroup(mark.pid, signal) ? 'killed' : 'gone';
}
