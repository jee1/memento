/**
 * #1972 재기동 뒤 첫 수면 정리 측정. 프로세스 하나가 재기동 한 번이다.
 * 사용: npx tsx scripts/measure-cluster-judge-restart.ts --db <사본.db> [--runs 2] [--no-store]
 * 같은 사본으로 프로세스를 두 번 돌리면 두 번째가 재기동 뒤 첫 실행이다. 저장소를 못 쓰는 옛 코드와 비교하려면 --no-store.
 * 판정기는 실제 JevClusterJudge 에 127.0.0.1 가짜 서버(쌍 내용 해시로 점수가 정해진다)를 붙인다. 유료 호출과 운영 서버 요청은 없다.
 * dryRun 이라 기억을 바꾸지 않는다. 판정 점수 저장소를 쓰면 사본 DB 의 cluster_judge_score 에 행이 쌓인다.
 * 출력에 본문과 경로를 싣지 않는다.
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { UnifiedEmbeddingService } from '../packages/memento-core/src/domains/embedding/services/unified-embedding-service.js';
import { ClusteringService } from '../packages/memento-core/src/domains/consolidation/services/clustering-service.js';
import { ClusterJudgeScoreRepository } from '../packages/memento-core/src/domains/consolidation/repositories/consolidation-cache-repository.js';
import { ConsolidationRestartCacheMigration } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migrations/076-consolidation-restart-cache.js';
import { JevClusterJudge } from '../packages/memento-core/src/domains/consolidation/services/cluster-judge.js';
import { SleepConsolidationService } from '../packages/memento-core/src/domains/consolidation/services/sleep-consolidation-service.js';
import { ConsolidationRepository } from '../packages/memento-core/src/domains/consolidation/repositories/consolidation-repository.js';
import { getClusterJudgeThreshold } from '../packages/memento-core/src/shared/config/cluster-judge-config.js';

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const dbPath = argValue('--db');
if (!dbPath) {
  process.stderr.write('사용: measure-cluster-judge-restart.ts --db <사본.db> [--runs 2]\n');
  process.exit(64);
}
if ([resolve(dbPath), realpathSync(dbPath)].some(path => path.includes(`${sep}.memento${sep}`))) {
  process.stderr.write('운영 DB 경로는 받지 않는다. 읽기 전용 사본을 만들어 그 경로를 준다.\n');
  process.exit(64);
}
const runs = Number(argValue('--runs') ?? '2');

const phaseMs = new Map<string, number>();
const callCount = new Map<string, number>();
function timed<T extends object>(proto: T, method: string, label: string): void {
  const original = (proto as Record<string, unknown>)[method] as (...args: unknown[]) => unknown;
  (proto as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
    const started = performance.now();
    callCount.set(label, (callCount.get(label) ?? 0) + 1);
    const finish = (): void => {
      phaseMs.set(label, (phaseMs.get(label) ?? 0) + performance.now() - started);
    };
    const out = original.apply(this, args);
    if (out instanceof Promise) {
      return out.finally(finish);
    }
    finish();
    return out;
  };
}
timed(ConsolidationRepository.prototype, 'findEpisodicCandidates', 'findEpisodicCandidates');
timed(ConsolidationRepository.prototype, 'loadEmbeddingsMap', 'loadEmbeddingsMap');
timed(ClusteringService.prototype, 'buildClusters', 'buildClusters');
const servicePrototype = SleepConsolidationService.prototype as unknown as object;
timed(UnifiedEmbeddingService.prototype, 'generateEmbedding', 'generateEmbedding');
timed(servicePrototype, 'useLabelFreeEmbeddings', 'useLabelFreeEmbeddings');
timed(servicePrototype, 'verifyClustersWithJudge', 'verifyClustersWithJudge');

let requests = 0;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', chunk => chunks.push(chunk as Buffer));
  req.on('end', () => {
    requests++;
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      state: Record<string, string>;
      questions: Record<string, unknown>;
    };
    const answers: Record<string, { noul: number }> = {};
    Object.keys(body.questions).forEach((_, k) => {
      const digest = createHash('sha256').update(`${body.state[`a${k}`]}\n${body.state[`b${k}`]}`).digest();
      answers[`q${k}`] = { noul: digest.readUInt32BE(0) / 0xffffffff };
    });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ answers }));
  });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const db = new Database(dbPath);
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

const useStore = !process.argv.includes('--no-store');
await new ConsolidationRestartCacheMigration().up(db);
if (!useStore) {
  db.exec('DELETE FROM consolidation_label_free_vector');
}
const judge = new JevClusterJudge({
  apiKey: 'stub',
  baseUrl,
  scoreStore: useStore ? new ClusterJudgeScoreRepository(db) : undefined
});
const threshold = getClusterJudgeThreshold();
const passedKeys: string[] = [];
const originalScorePairs = judge.scorePairs.bind(judge);
let cacheHits = 0;
let judgedPairs = 0;
judge.scorePairs = async pairs => {
  const scores = await originalScorePairs(pairs);
  judgedPairs += pairs.length;
  scores.forEach((s, i) => {
    if (s.cacheHit) cacheHits++;
    if (Number.isFinite(s.score) && s.score >= threshold) {
      const pair = pairs[i]!;
      passedKeys.push(createHash('sha256').update(`${pair.a}\n${pair.b}`).digest('hex').slice(0, 16));
    }
  });
  return scores;
};

const service = new SleepConsolidationService(db, {
  relationGraph: undefined as never,
  clusterJudge: judge
});

const report: Array<Record<string, unknown>> = [];
for (let i = 0; i < runs; i++) {
  phaseMs.clear();
  callCount.clear();
  requests = 0;
  cacheHits = 0;
  judgedPairs = 0;
  passedKeys.length = 0;
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const cpuBefore = process.cpuUsage();
  const wallStart = performance.now();
  const result = await service.run({ dryRun: true });
  const wallMs = performance.now() - wallStart;
  const cpu = process.cpuUsage(cpuBefore);
  delay.disable();
  report.push({
    run: i + 1,
    wallMs: Math.round(wallMs),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    cpuCores: Number(((cpu.user + cpu.system) / 1000 / wallMs).toFixed(2)),
    judgeRequests: requests,
    judgedPairs,
    cacheHits,
    clustersFound: result.clustersFound,
    judgeDeferredClusters: result.judgeDeferredClusters ?? 0,
    passedPairs: passedKeys.length,
    passedFingerprint: createHash('sha256').update([...passedKeys].sort().join('\n')).digest('hex').slice(0, 16),
    eventLoopDelayMs: { p99: Math.round(delay.percentile(99) / 1e6), max: Math.round(delay.max / 1e6) },
    phaseMs: Object.fromEntries([...phaseMs].map(([k, v]) => [k, Math.round(v)])),
    embeddingCalls: callCount.get('generateEmbedding') ?? 0
  });
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
db.close();
server.close();
process.exit(0);
