/** 동시 recall 측정(bench-concurrent-recall)의 계산과 안전 검사. */
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

const PRODUCTION_PORT = 9001;

export type FailureKind = 'timeout' | 'network' | 'http' | 'rpc_error' | 'tool_error' | 'empty';

export interface RequestRecord {
  query: string;
  startMs: number;
  endMs: number;
  failure?: FailureKind;
}

export interface CellSummary {
  requests: number;
  failures: number;
  failureKinds: Partial<Record<FailureKind, number>>;
  p50Ms: number;
  p95Ms: number;
  perSecond: number;
  overlapMean: number;
  overlapMax: number;
}

/** nearest-rank 백분위. */
export function nearestRank(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
}

/** 요청마다, 진행되는 동안 겹쳐 진행된 같은 질문의 다른 요청 수. 끝과 시작이 같으면 겹치지 않는다. */
export function overlapCounts(records: readonly RequestRecord[]): number[] {
  return records.map(
    (a, i) =>
      records.filter((b, j) => i !== j && a.query === b.query && a.startMs < b.endMs && b.startMs < a.endMs).length,
  );
}

/** 백분위에는 실패한 요청의 시간도 넣고, 초당 처리 수에는 성공만 센다. */
export function summarize(records: readonly RequestRecord[], wallMs: number): CellSummary {
  const latencies = records.map((r) => r.endMs - r.startMs);
  const overlaps = overlapCounts(records);
  const failureKinds: Partial<Record<FailureKind, number>> = {};
  for (const { failure } of records) {
    if (failure) failureKinds[failure] = (failureKinds[failure] ?? 0) + 1;
  }
  const failures = records.filter((r) => r.failure).length;
  return {
    requests: records.length,
    failures,
    failureKinds,
    p50Ms: nearestRank(latencies, 50),
    p95Ms: nearestRank(latencies, 95),
    perSecond: (records.length - failures) / (wallMs / 1000),
    overlapMean: overlaps.reduce((sum, n) => sum + n, 0) / (overlaps.length || 1),
    overlapMax: Math.max(0, ...overlaps),
  };
}

/** HTTP 200 안의 오류 응답과 빈 결과도 빨리 끝나므로 성공으로 세지 않는다. */
export function classifyRecallResponse(status: number, body: string): FailureKind | undefined {
  if (status !== 200) return 'http';
  let result: { isError?: boolean; content?: Array<{ text?: string }> };
  try {
    const parsed = JSON.parse(body) as { error?: unknown; result?: typeof result };
    if (parsed.error || !parsed.result) return 'rpc_error';
    result = parsed.result;
  } catch {
    return 'rpc_error';
  }
  if (result.isError) return 'tool_error';
  try {
    const { items } = JSON.parse(result.content?.[0]?.text ?? '') as { items?: unknown };
    if (!Array.isArray(items)) return 'tool_error';
    return items.length === 0 ? 'empty' : undefined;
  } catch {
    return 'tool_error';
  }
}

/** 회차마다 단계 차례를 바꾼다. */
export function rotatedOrder<T>(items: readonly T[], round: number): T[] {
  const shift = round % (items.length || 1);
  const rotated = [...items.slice(shift), ...items.slice(0, shift)];
  return round % 2 === 1 ? rotated.reverse() : rotated;
}

export function assertSafePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`포트는 1~65535 정수여야 합니다: ${port}`);
  }
  if (port === PRODUCTION_PORT) {
    throw new Error(`${PRODUCTION_PORT} 은 운영 포트라 쓰지 않습니다`);
  }
}

/** symlink 를 따라간 실제 위치를 돌려준다. 아직 없는 끝부분은 그대로 붙인다. */
function realLocation(path: string): string {
  return existsSync(path) ? realpathSync(path) : join(realLocation(dirname(path)), basename(path));
}

const isUnder = (path: string, root: string): boolean => path.startsWith(root + sep);

/** 임시 폴더 아래의 DB 만 받는다. 홈의 .memento 는 임시 폴더 안에 있어도 거절한다. */
export function assertTempDbPath(dbPath: string, home: string): string {
  const real = realLocation(resolve(dbPath));
  if (!isUnder(real, realpathSync(tmpdir())) || isUnder(real, realLocation(join(home, '.memento')))) {
    throw new Error(`임시 폴더 아래의 DB 만 씁니다: ${dbPath}`);
  }
  return real;
}
