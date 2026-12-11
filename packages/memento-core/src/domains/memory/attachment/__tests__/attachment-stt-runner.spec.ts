import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../../shared/utils/logger.js';
import { cleanTranscript, createSttRunner, isRunnableSttCommand } from '../attachment-stt-runner.js';
import { sttConverterOf } from '../attachment-stt-converter.js';
import type { TranscriptionJobRow } from '../attachment-transcription-job.js';
import { groupMembers, waitFor } from './transcription-test-kit.js';

const linux = process.platform === 'linux';
let dir: string;
let workDir: string;
let spoolPath: string;
let seq = 0;

const JOB = { id: 'job1', duration_ms: 1000 } as TranscriptionJobRow;

/** 가짜 받아쓰기 명령. 서버가 맨 끝에 사본 경로를 붙인다 */
function command(body: string): string {
  seq += 1;
  const file = path.join(dir, `stt-${seq}.sh`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return file;
}

function run(argv: string[], timeLimitMs = 10_000, killGraceMs = 200) {
  return createSttRunner({ argv, timeLimitMs: () => timeLimitMs, killGraceMs }).start(JOB, { spoolPath, workDir });
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'stt-runner-'));
  workDir = path.join(dir, 'work');
  mkdirSync(workDir, { mode: 0o700 });
  spoolPath = path.join(dir, 'abc.wav');
  writeFileSync(spoolPath, 'RIFF');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

describe.runIf(linux)('받아쓰기 명령 실행 (#1937 spec 19.5)', () => {
  it('셸 없이 argv 그대로 띄우고 사본 경로를 맨 끝 인자로 붙인다. 표준 출력이 받아쓴 글이다', async () => {
    const tricky = '$(touch pwned); `id` ;|&';
    const file = command('printf "%s|%s|%s" "$#" "$1" "$2"');
    const result = await run([file, tricky]).outcome;
    expect(result).toEqual({ ok: true, text: `2|${tricky}|${spoolPath}`, converter: sttConverterOf([file, tricky]) });
    expect(existsSync(path.join(workDir, 'pwned'))).toBe(false);
  });

  it('제어 문자를 지우고 틀린 UTF-8 은 U+FFFD, 줄바꿈 꼴은 \\n 으로 맞춘다', async () => {
    const file = command(String.raw`printf 'a\001b\r\nc  \377\n\033[31md\n'`);
    expect(await run([file]).outcome).toMatchObject({ ok: true, text: 'ab\nc �\n[31md' });
  });

  it('env 는 허용 목록과 TMPDIR(작업 폴더)뿐이라 서버의 키와 토큰이 넘어가지 않는다', async () => {
    const saved = { ...process.env };
    process.env.MEMENTO_API_TOKENS = 'tok-secret-1';
    process.env.ADMIN_API_KEY = 'admin-secret-2';
    process.env.OPENAI_API_KEY = 'sk-secret-3';
    process.env.HF_HOME = '/opt/hf';
    try {
      const result = await run([command('env')]).outcome;
      expect(result.ok).toBe(true);
      const text = result.ok ? result.text : '';
      for (const leak of ['tok-secret-1', 'admin-secret-2', 'sk-secret-3', 'MEMENTO_']) expect(text).not.toContain(leak);
      expect(text).toContain(`TMPDIR=${workDir}`);
      expect(text).toContain('HF_HOME=/opt/hf');
      const names = text.split('\n').map((line) => line.split('=')[0]);
      expect(names.every((n) => ['PATH', 'LANG', 'LC_ALL', 'HOME', 'XDG_CACHE_HOME', 'HF_HOME', 'HF_HUB_OFFLINE', 'OMP_NUM_THREADS', 'CUDA_VISIBLE_DEVICES', 'TMPDIR', 'PWD', 'SHLVL', '_'].includes(n!))).toBe(true);
    } finally {
      process.env = saved;
    }
  });

  it('띄운 직후 oom_score_adj 1000, 우선순위 10 이고 작업 폴더에서 돈다', async () => {
    const file = command(`sleep 0.3; cat /proc/self/oom_score_adj; awk '{print $19}' /proc/self/stat; pwd`);
    expect(await run([file]).outcome).toMatchObject({ ok: true, text: `1000\n10\n${workDir}` });
  });

  it('표준 오류는 읽어 버리고 로그에도 그 글이 없다', async () => {
    const debug = vi.spyOn(logger, 'debug');
    const warn = vi.spyOn(logger, 'warn');
    const file = command('echo "녹음 속 비밀 문장" >&2; echo 받아쓴 글');
    expect(await run([file]).outcome).toMatchObject({ ok: true, text: '받아쓴 글' });
    const logged = JSON.stringify([...debug.mock.calls, ...warn.mock.calls]);
    expect(logged).not.toContain('비밀 문장');
    expect(logged).not.toContain(spoolPath);
  });

  it('시간 상한에서 손자까지 프로세스 묶음째 끝나고 attachment_conversion_timeout', async () => {
    const started = run([command('sleep 30 & sleep 30')], 300);
    await waitFor(() => groupMembers(started.pid).length >= 2, 4000, 'child and grandchild');
    expect(await started.outcome).toEqual({ ok: false, error: 'attachment_conversion_timeout' });
    await waitFor(() => groupMembers(started.pid).length === 0, 4000, 'group gone');
  });

  it('SIGTERM 을 무시하는 명령은 유예 뒤 SIGKILL 로 끝난다', async () => {
    const started = run([command("trap '' TERM; sleep 30 & sleep 30")], 300, 300);
    const t0 = Date.now();
    expect(await started.outcome).toEqual({ ok: false, error: 'attachment_conversion_timeout' });
    expect(Date.now() - t0).toBeLessThan(5000);
    await waitFor(() => groupMembers(started.pid).length === 0, 4000, 'group gone');
  });

  it('우두머리가 끝나면 표준 출력을 쥔 손자를 끝내고 기다리지 않는다', async () => {
    const started = run([command('sleep 30 & echo 끝')], 20_000);
    const t0 = Date.now();
    expect(await started.outcome).toMatchObject({ ok: true, text: '끝' });
    expect(Date.now() - t0).toBeLessThan(5000);
    await waitFor(() => groupMembers(started.pid).length === 0, 4000, 'grandchild gone');
  });

  it('0 아닌 종료, 공백뿐인 출력, 1MB 넘는 출력, 부모가 보내지 않은 SIGKILL 은 각각 19.3 의 코드', async () => {
    const warn = vi.spyOn(logger, 'warn');
    expect(await run([command('echo 글; exit 3')]).outcome).toEqual({ ok: false, error: 'attachment_conversion_failed' });
    expect(await run([command(String.raw`printf '  \n\t\n'`)]).outcome).toEqual({ ok: false, error: 'attachment_conversion_empty' });
    const big = run([command("head -c 2000000 /dev/zero | tr '\\0' a; sleep 30")]);
    expect(await big.outcome).toEqual({ ok: false, error: 'attachment_conversion_failed' });
    await waitFor(() => groupMembers(big.pid).length === 0, 4000, 'overflow group gone');
    expect(await run([command('kill -9 $$')]).outcome).toEqual({ ok: false, error: 'attachment_conversion_failed' });
    expect(warn.mock.calls.some(([, data]) => (data as { code?: string })?.code === 'stt_oom')).toBe(true);
  });

  it('띄우지 못하면 start 가 던진다(error 이벤트로 서버가 내려가지 않는다)', () => {
    expect(() => run([path.join(dir, 'missing')])).toThrow();
  });
});

describe('받아쓰기 명령 기동 검사 (#1937 spec 19.5)', () => {
  it('일반 실행 파일과 그것을 가리키는 심볼릭 링크(venv python)는 통과', () => {
    const real = command('echo');
    const link = path.join(dir, `python-${seq}`);
    symlinkSync(real, link);
    expect(isRunnableSttCommand([real])).toBe(true);
    expect(isRunnableSttCommand([link, '/opt/stt.py'])).toBe(true);
  });

  it('상대 경로, 없는 파일, 실행 권한 없음, 디렉터리는 떨어진다', () => {
    const plain = command('echo');
    chmodSync(plain, 0o600);
    expect(isRunnableSttCommand(['stt.sh'])).toBe(false);
    expect(isRunnableSttCommand([path.join(dir, 'missing')])).toBe(false);
    expect(isRunnableSttCommand([plain])).toBe(false);
    expect(isRunnableSttCommand([dir])).toBe(false);
  });
});

describe('cleanTranscript', () => {
  it('U+0085, U+2028 같은 줄바꿈을 지우지 않고 \\n 으로 바꾼 뒤 제어 문자를 지운다', () => {
    expect(cleanTranscript(Buffer.from('하나\u0085둘 셋\u0007', 'utf8'))).toBe('하나\n둘\n셋');
  });
});
