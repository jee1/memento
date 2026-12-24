/**
 * 받는 폴더의 파일 일을 하나씩 돌리는 줄 (#2149). 이름 있는 파이프로 진짜 스레드를 잡는다:
 * 쓰는 쪽이 없는 파이프를 읽기로 열면 쓰는 쪽이 열릴 때까지 돌아오지 않는다.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LIMIT_MS = 10_000;
const NOT_RESPONDING = { code: 'attachment_inbox_not_responding' };

let dir: string;
let fifo: string;
let lane: typeof import('../attachment-inbox-lane.js');
let writers: FileHandle[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'inbox-lane-'));
  fifo = path.join(dir, 'pipe');
  execFileSync('mkfifo', [fifo]);
  writers = [];
  // 줄의 상태가 시험 사이에 남지 않게 모듈을 다시 읽는다
  vi.resetModules();
  lane = await import('../attachment-inbox-lane.js');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await release();
  for (const writer of writers) await writer.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 파이프를 양쪽으로 열어 멈춘 열기를 돌려보낸다. 양쪽 열기는 기다리지 않는다 */
async function release(): Promise<void> {
  writers.push(await open(fifo, 'r+'));
}

const turns = async (count = 20) => {
  for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};
const code = (pending: Promise<unknown>) => pending.then(() => 'ok', (error: { code?: string }) => error.code);

describe('inboxStep', () => {
  it('멈춘 열기를 여러 번 불러도 잡힌 스레드는 하나라 다른 파일 일이 돈다', async () => {
    const calls = Array.from({ length: 8 }, () => code(lane.inboxStep(() => open(fifo, 'r'), lane.closeInboxHandle)));
    await turns();
    expect((await stat('/')).isDirectory()).toBe(true);

    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(await Promise.all(calls)).toEqual(Array(8).fill(NOT_RESPONDING.code));
  });

  it('멈춘 동안 새 일은 부르지 않고 거절하고, 돌아오면 다시 받는다', async () => {
    let late: FileHandle | undefined;
    const stuck = code(lane.inboxStep(() => open(fifo, 'r'), (handle) => { late = handle; lane.closeInboxHandle(handle); }));
    await turns();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    await stuck;

    const op = vi.fn(async () => 1);
    await expect(lane.inboxStep(op)).rejects.toMatchObject(NOT_RESPONDING);
    expect(op).not.toHaveBeenCalled();

    await release();
    await vi.waitFor(() => expect(late?.fd).toBe(-1));
    await expect(lane.inboxStep(op)).resolves.toBe(1);
  });

  it('줄에서 기다린 시간은 세지 않는다', async () => {
    const slow = (ms: number) => lane.inboxStep(() => new Promise<string>((resolve) => setTimeout(() => resolve('ok'), ms)));
    const calls = [slow(9000), slow(9000), slow(9000)];
    for (let i = 0; i < 3; i += 1) await vi.advanceTimersByTimeAsync(9000);
    expect(await Promise.all(calls)).toEqual(['ok', 'ok', 'ok']);
  });

  it('줄에서 기다리거나 도는 가운데 호출 상한이 지나면 바로 끝나고, 늦게 돌아온 값은 치운다', async () => {
    const controller = new AbortController();
    const late = vi.fn();
    let finish!: (value: string) => void;
    const running = code(lane.inboxStep(() => new Promise<string>((resolve) => { finish = resolve; }), late, controller.signal));
    const op = vi.fn(async () => 1);
    const queued = code(lane.inboxStep(op, undefined, controller.signal));
    const other = lane.inboxStep(async () => 'other');

    controller.abort();
    expect(await Promise.all([running, queued])).toEqual(Array(2).fill('attachment_conversion_timeout'));

    finish('late');
    expect(await other).toBe('other');
    expect(late).toHaveBeenCalledWith('late');
    expect(op).not.toHaveBeenCalled();
  });

  it('이벤트 루프가 막힌 사이 끝난 일은 멈춤으로 보지 않는다', async () => {
    vi.useRealTimers();
    const realSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // 진짜 타이머 차례에서 막아야 이벤트 루프가 도는 순서가 실제와 같다
    const done = await new Promise<{ result: Promise<string | undefined> }>((resolve) => {
      realSetTimeout(() => {
        const result = code(lane.inboxStep(() => stat('/')));
        const until = performance.now() + 100;
        while (performance.now() < until);
        vi.advanceTimersByTime(LIMIT_MS);
        resolve({ result });
      }, 0);
    });
    expect(await done.result).toBe('ok');
  });

  it('읽기가 멈춘 핸들을 닫아도 부른 쪽은 기다리지 않고, 읽기가 돌아오면 닫힌다', async () => {
    await release();
    const reader = await open(fifo, 'r');
    const read = code(lane.inboxStep(() => reader.read(Buffer.alloc(8), 0, 8, null)));
    await turns();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(await read).toBe(NOT_RESPONDING.code);

    lane.closeInboxHandle(reader);
    await turns();
    expect(reader.fd).not.toBe(-1);

    await writers[0]!.write('x');
    await vi.waitFor(() => expect(reader.fd).toBe(-1));
  });

  it('실패한 일은 그 오류로 끝나고 줄은 이어진다', async () => {
    expect(await code(lane.inboxStep(() => stat(path.join(dir, 'none'))))).toBe('ENOENT');
    expect(await code(lane.inboxStep(() => stat(dir)))).toBe('ok');
  });
});
