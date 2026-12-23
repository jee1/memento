/**
 * 멈춘 받는 폴더가 첨부 위치 조회를 붙잡지 않는지 (#1937).
 * 상한을 넘으면 위치만 빼고, 멈춘 동안 새 조회는 바로 돌아오고, 도는 파일 확인은 하나뿐이다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type State = 'present' | 'missing' | 'changed';

/** 확인 하나를 시험이 정한 대로 끝낸다. 기본은 곧바로 present */
const probe = vi.hoisted(() => ({ calls: 0, next: null as null | (() => Promise<'present'>) }));
vi.mock('../attachment-path-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../attachment-path-guard.js')>()),
  probeInboxFile: (): Promise<State> => {
    probe.calls += 1;
    return probe.next ? probe.next() : Promise.resolve('present');
  },
}));

const entry = (count: number) => [{
  id: 'm1',
  originSource: JSON.stringify({
    attachments: Array.from({ length: count }, (_, i) => ({ kind: 'image', sha256: 'a'.repeat(64), size_bytes: 10, path: `${i}.png` })),
  }),
}];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let lookup: (count?: number) => Promise<Array<{ state?: State }> | undefined>;
let restore: () => void;

beforeEach(async () => {
  probe.calls = 0;
  probe.next = null;
  // 줄의 상태가 시험 사이에 남지 않게 모듈을 다시 읽는다
  vi.resetModules();
  const { mementoConfig } = await import('../../../../shared/config/index.js');
  const saved = { attachmentsEnabled: mementoConfig.attachmentsEnabled, attachmentInboxDir: mementoConfig.attachmentInboxDir };
  Object.assign(mementoConfig, { attachmentsEnabled: true, attachmentInboxDir: '/tmp/none' });
  restore = () => Object.assign(mementoConfig, saved);
  const { attachmentViewsForOrigins } = await import('../attachment-read-view.js');
  lookup = async (count = 1) => (await attachmentViewsForOrigins(entry(count), new Set(['m1']))).get('m1');
});

afterEach(() => restore());

/** 시험이 풀 때까지 끝나지 않는 확인 */
function hang(): { release: () => void; fail: () => void } {
  let release!: () => void;
  let fail!: () => void;
  const stuck = new Promise<'present'>((resolve, reject) => {
    release = () => resolve('present');
    fail = () => reject(new Error('stale handle'));
  });
  probe.next = () => stuck;
  return { release, fail };
}

describe('첨부 위치 조회 상한 (#1937)', () => {
  it('확인이 끝나지 않으면 위치 없이 돌아오고 파일 확인은 하나만 돈다', async () => {
    hang();

    expect(await lookup(3)).toBeUndefined();
    expect(probe.calls).toBe(1);
  }, 5_000);

  it('멈춘 동안 새 조회는 상한을 기다리지 않고 바로 돌아온다', async () => {
    hang();
    await lookup();
    await sleep(20);

    const started = performance.now();
    expect(await lookup()).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(100);
    expect(probe.calls).toBe(1);
  }, 5_000);

  it.each(['release', 'fail'] as const)('멈춘 확인이 돌아오면(%s) 다시 위치를 낸다', async (how) => {
    const stuck = hang();
    await lookup();
    await sleep(20);
    // 멈춤 상태에 들어갔다: 새 조회는 확인을 돌리지 않고 돌아온다
    expect(await lookup()).toBeUndefined();
    expect(probe.calls).toBe(1);

    stuck[how]();
    await sleep(10);
    probe.next = null;

    expect((await lookup())?.[0]?.state).toBe('present');
  }, 5_000);

  it('동시에 부른 조회 둘에서도 파일 확인은 하나만 돈다', async () => {
    hang();

    const results = await Promise.all([lookup(), lookup()]);

    expect(results).toEqual([undefined, undefined]);
    expect(probe.calls).toBe(1);
  }, 5_000);

  it('앞 조회가 밀렸을 뿐이면 멈춤으로 보지 않고 뒤 조회는 차례를 기다린다', async () => {
    probe.next = () => sleep(150).then(() => 'present' as const);
    const slow = lookup(5);
    await sleep(400);
    const queued = lookup();

    expect(await slow).toBeUndefined();
    expect((await queued)?.[0]?.state).toBe('present');
  }, 5_000);
});
