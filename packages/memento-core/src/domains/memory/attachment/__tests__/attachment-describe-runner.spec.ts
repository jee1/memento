import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../../shared/utils/logger.js';
import { createDescribeRunner } from '../attachment-describe-runner.js';
import type { DescriptionJobRow } from '../attachment-description-job.js';
import { commandTagOf } from '../attachment-stt-converter.js';
import { groupMembers, waitFor } from './transcription-test-kit.js';

let dir: string;
let workDir: string;
let spoolPath: string;
let seq = 0;

const JOB = { id: 'job1' } as DescriptionJobRow;

/** 가짜 그림 설명 명령. 서버가 맨 끝에 사본 경로를 붙인다 */
function command(body: string): string {
  seq += 1;
  const file = path.join(dir, `describe-${seq}.sh`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return file;
}

const run = (argv: string[], timeLimitMs = 10_000) =>
  createDescribeRunner({ argv, timeLimitMs: () => timeLimitMs, killGraceMs: 200 }).start(JOB, { spoolPath, workDir });

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'describe-runner-'));
  workDir = path.join(dir, 'work');
  mkdirSync(workDir, { mode: 0o700 });
  spoolPath = path.join(dir, 'abc.jpg');
  writeFileSync(spoolPath, 'JPEG');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

describe.runIf(process.platform === 'linux')('그림 설명 명령 실행 (#1937 spec 21.4)', () => {
  it('사본 경로를 맨 끝 인자로 붙이고 표준 출력이 설명이다. describer 에는 경로와 주소가 없다', async () => {
    const argv = [command('printf "%s|%s|%s" "$#" "$1" "$2"'), 'http://10.0.0.9:8000/v1'];
    const outcome = await run(argv).outcome;
    expect(outcome).toEqual({ ok: true, text: `2|http://10.0.0.9:8000/v1|${spoolPath}`, describer: commandTagOf(argv) });
    expect(commandTagOf(argv)).toMatch(/^describe-\d+\.sh#[0-9a-f]{12}$/);
  });

  it.each([
    ['75 는 잠시 안 됨', 'echo 글; exit 75', 'attachment_description_unavailable'],
    ['65 는 깨끗하지 않음', 'echo 글; exit 65', 'attachment_description_unclean'],
    ['0 인데 글이 비었으면 65 와 같다', String.raw`printf ' \n\t\001\n'`, 'attachment_description_unclean'],
    ['그 밖의 코드는 실패', 'echo 글; exit 1', 'attachment_conversion_failed'],
    ['보내지 않은 신호로 끝나면 실패', 'kill -9 $$', 'attachment_conversion_failed'],
  ])('%s', async (_name, body, error) => {
    expect(await run([command(body)]).outcome).toEqual({ ok: false, error });
  });

  it('시간 상한에서 손자까지 묶음째 끝나고 attachment_conversion_timeout', async () => {
    const started = run([command('sleep 30 & sleep 30')], 300);
    expect(await started.outcome).toEqual({ ok: false, error: 'attachment_conversion_timeout' });
    await waitFor(() => groupMembers(started.pid).length === 0, 4000, 'group gone');
  });

  it('64KB 를 넘는 출력은 앞부분만 쓴다. 명령은 끝까지 돌고 끝 코드가 다음 일을 정한다', async () => {
    const outcome = await run([command("head -c 300000 /dev/zero | tr '\\0' a")]).outcome;
    expect(outcome).toMatchObject({ ok: true });
    expect('text' in outcome ? outcome.text.length : 0).toBe(64 * 1024);
    expect(await run([command("head -c 300000 /dev/zero | tr '\\0' a; exit 75")]).outcome).toEqual({ ok: false, error: 'attachment_description_unavailable' });
  });

  it('제어 문자를 지운다', async () => {
    expect(await run([command(String.raw`printf '\033[31m빨간\001 지붕\r\n집\n'`)]).outcome).toMatchObject({ ok: true, text: '[31m빨간 지붕\n집' });
  });

  it('서버의 키, 토큰, 프록시가 넘어가지 않는다', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { MEMENTO_API_TOKENS: 'tok-secret-1', OPENAI_API_KEY: 'sk-secret-3', HTTPS_PROXY: 'http://proxy.example:1', http_proxy: 'http://proxy.example:1' });
    try {
      const outcome = await run([command('env')]).outcome;
      const text = 'text' in outcome ? outcome.text : '';
      expect(text).toContain(`TMPDIR=${workDir}`);
      for (const leak of ['tok-secret-1', 'sk-secret-3', 'proxy.example']) expect(text).not.toContain(leak);
    } finally {
      process.env = saved;
    }
  });

  it('버린 글, 표준 오류, 사본 경로가 로그에 없다', async () => {
    const spies = [vi.spyOn(logger, 'debug'), vi.spyOn(logger, 'info'), vi.spyOn(logger, 'warn')];
    await run([command('echo "버린 설명"; echo "오류 속 글" >&2; exit 65')]).outcome;
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    for (const leak of ['버린 설명', '오류 속 글', spoolPath]) expect(logged).not.toContain(leak);
  });

  it('띄우지 못하면 start 가 던진다(일꾼이 잠시 안 됨으로 다룬다)', () => {
    expect(() => run([path.join(dir, 'missing')])).toThrow();
  });
});
