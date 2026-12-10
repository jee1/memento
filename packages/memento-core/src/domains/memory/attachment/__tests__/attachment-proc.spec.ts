import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hostMark,
  ownerLiveness,
  parseProcStat,
  processMarkOf,
  signalGroup,
  terminateRecordedGroup,
} from '../attachment-proc.js';
import { groupMembers, killAllSpawned, spawnGroup, waitFor } from './transcription-test-kit.js';

afterEach(() => killAllSpawned());

describe('parseProcStat', () => {
  it('프로세스 이름에 괄호와 공백이 있어도 마지막 ) 뒤에서 state, pgid, starttime(22번째 칸)을 읽는다', () => {
    const rest = Array.from({ length: 30 }, (_, i) => String(100 + i));
    rest[0] = 'S'; // 3: state
    rest[2] = '4242'; // 5: pgid
    rest[19] = '987654'; // 22: starttime
    expect(parseProcStat(`77 (a) b (c) ${rest.join(' ')}\n`)).toEqual({ state: 'S', pgid: 4242, startTime: '987654' });
  });

  it('깨진 줄은 null', () => {
    expect(parseProcStat('77 no-paren S 1')).toBeNull();
    expect(parseProcStat('77 (x) S 1 2')).toBeNull();
  });
});

describe.skipIf(process.platform !== 'linux')('attachment-proc on /proc', () => {
  it('hostMark 는 boot_id 와 pid 네임스페이스 inode 를 읽는다', () => {
    const here = hostMark();
    expect(here.bootId).toBe(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
    expect(here.pidNs).toMatch(/^\d+$/);
  });

  it('이름에 괄호가 든 실행 파일의 시작 표시도 읽고, 두 번 읽어도 같다', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'proc-name-'));
    try {
      // 스크립트를 exec 하면 comm 이 스크립트 파일 이름이 된다. /bin/sleep 사본은 multi-call 바이너리(uutils)에서 이름으로 동작을 골라 바로 끝난다
      const odd = path.join(dir, 'sl) x (y');
      writeFileSync(odd, '#!/bin/sh\nsleep 30\n');
      chmodSync(odd, 0o755);
      const g = spawnGroup(`exec '${odd}'`);
      const comm = () => {
        try {
          return readFileSync(`/proc/${g.pid}/stat`, 'utf8');
        } catch {
          return '';
        }
      };
      await waitFor(() => comm().includes('sl) x (y'), 5000, 'exec');
      const a = processMarkOf(g.pid);
      expect(a.startTime).toMatch(/^\d+$/);
      expect(processMarkOf(g.pid)).toEqual(a);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('주인 살아 있음: 같은 시작 표시면 alive, 다르면 dead, 다른 boot 는 dead, 다른 ns 는 foreign', async () => {
    const g = spawnGroup('sleep 30');
    const mark = processMarkOf(g.pid);
    expect(ownerLiveness(mark)).toBe('alive');
    expect(ownerLiveness({ ...mark, startTime: '1' })).toBe('dead');
    expect(ownerLiveness({ ...mark, startTime: '' })).toBe('dead');
    expect(ownerLiveness({ ...mark, bootId: 'other-boot' })).toBe('dead');
    expect(ownerLiveness({ ...mark, pidNs: 'other-ns' })).toBe('foreign');
    process.kill(-g.pid, 'SIGKILL');
    await g.exited;
    expect(ownerLiveness(mark)).toBe('dead');
  });

  it('살아 있는 묶음은 손자까지 끝낸다', async () => {
    const g = spawnGroup('sleep 30 & sleep 30');
    await waitFor(() => groupMembers(g.pid).length >= 2, 5000, 'grandchild');
    expect(terminateRecordedGroup(processMarkOf(g.pid))).toBe('killed');
    await waitFor(() => groupMembers(g.pid).length === 0, 5000, 'group gone');
  });

  it('우두머리가 끝난 묶음의 손자도 끝낸다', async () => {
    const g = spawnGroup('sleep 30 & sleep 0.3');
    await waitFor(() => groupMembers(g.pid).length >= 2, 5000, 'grandchild');
    const mark = processMarkOf(g.pid);
    await g.exited;
    expect(groupMembers(g.pid).length).toBe(1);
    expect(terminateRecordedGroup(mark)).toBe('killed');
    await waitFor(() => groupMembers(g.pid).length === 0, 5000, 'orphan gone');
  });

  it('시작 표시가 다른 pid(재사용)와 다른 boot, 다른 ns 의 기록은 죽이지 않는다', async () => {
    const g = spawnGroup('sleep 30');
    const mark = processMarkOf(g.pid);
    expect(terminateRecordedGroup({ ...mark, startTime: '1' })).toBe('reused');
    expect(terminateRecordedGroup({ ...mark, startTime: '' })).toBe('reused');
    expect(terminateRecordedGroup({ ...mark, bootId: 'other-boot' })).toBe('gone');
    expect(terminateRecordedGroup({ ...mark, pidNs: 'other-ns' })).toBe('foreign');
    expect(groupMembers(g.pid)).toContain(g.pid);
  });

  it('이미 없는 묶음은 gone, 자기 자신과 init 에는 신호를 보내지 않는다', async () => {
    const g = spawnGroup('exit 0');
    const mark = processMarkOf(g.pid);
    await g.exited;
    await waitFor(() => groupMembers(g.pid).length === 0, 5000, 'exit');
    expect(terminateRecordedGroup(mark)).toBe('gone');
    expect(signalGroup(process.pid, 'SIGKILL')).toBe(false);
    expect(signalGroup(1, 'SIGKILL')).toBe(false);
    expect(signalGroup(0, 'SIGKILL')).toBe(false);
  });
});
