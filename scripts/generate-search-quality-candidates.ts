#!/usr/bin/env node
import { parseArgs as parseCliArgs, type CliDatabase } from './lib/cli.js';

import { writeFileSync, mkdirSync } from 'fs';
import { isAbsolute, join } from 'path';
import { intOption } from './lib/int-option.js';
import { causeText } from './lib/cause-text.js';
import { openReadonlyDatabase, mementoConfig, sqliteRepositoryProvider } from '@memento/core';
import { HybridSearchFactory } from '@memento/core/domains/search/factories/hybrid-search.factory.js';
import {
  loadBenchmarkQueries,
  loadBenchmarkCorpus,
  type BenchmarkQuery,
  type BenchmarkCorpusEntry,
} from '@memento/core/domains/monitoring/services/quality-assurance/search-quality-benchmark-fixtures.js';
import { mergeCandidateIds } from './lib/search-quality-candidate-builder.js';

interface CliOptions {
  benchmarkDir: string;
  limit: number;
  randomNegatives: number;
  help: boolean;
}

/** 모르는 옵션, 값 없는 옵션, 범위 밖 값은 던진다. */
function parseArgs(): CliOptions {
  const { values } = parseCliArgs({
    strict: true,
    allowPositionals: false,
    options: {
      'benchmark-dir': { type: 'string' },
      limit: { type: 'string' },
      'random-negatives': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const text = (name: string): string | undefined => {
    const value = values[name] as string | undefined;
    if (value !== undefined && !value.trim()) throw new Error(`--${name} 값이 비었습니다.`);
    return value;
  };
  const dir = text('benchmark-dir')
    ?? join(process.cwd(), 'tests', 'fixtures', 'search-quality', 'benchmark-v3');

  return {
    benchmarkDir: isAbsolute(dir) ? dir : join(process.cwd(), dir),
    limit: intOption('limit', text('limit'), 1) ?? 30,
    randomNegatives: intOption('random-negatives', text('random-negatives'), 0) ?? 10,
    help: values.help === true,
  };
}

function printHelp(): void {
  console.log(`
Search quality labeling candidate generator

Reads queries.json, runs hybrid search for each query, merges top results
with random negatives, and writes label-candidates.json. Does NOT write
ground-truth.json (human labeling only).

Usage:
  npm run quality -- benchmark candidates
  npm run quality -- benchmark candidates -- --benchmark-dir tests/fixtures/search-quality/benchmark-v3 --limit 30 --random-negatives 10

Options:
  --benchmark-dir <dir>   Benchmark directory (default: tests/fixtures/search-quality/benchmark-v3)
  --limit <n>             Max number of queries to process (default: 30)
  --random-negatives <n>  Number of random negative candidate IDs per query (default: 10)
  --help, -h              Show this help
`);
}

function buildMemoryIdToBenchmarkIdMap(corpus: BenchmarkCorpusEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of corpus) {
    map.set(entry.source_memory_id, entry.benchmark_id);
  }
  return map;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function sampleDeterministicNegatives(
  allBenchmarkIds: string[],
  exclude: Set<string>,
  count: number,
  seedSource: string
): string[] {
  const pool = allBenchmarkIds.filter((id) => !exclude.has(id));
  if (pool.length === 0 || count <= 0) return [];
  return [...pool]
    .sort((left, right) => {
      const leftHash = hashString(`${seedSource}:${left}`);
      const rightHash = hashString(`${seedSource}:${right}`);
      return leftHash - rightHash || left.localeCompare(right);
    })
    .slice(0, count);
}

export interface LabelCandidateEntry {
  query_id: string;
  query: string;
  candidate_benchmark_ids: string[];
}

async function main(): Promise<void> {
  const options = parseArgs();

  if (options.help) {
    printHelp();
    return;
  }

  let db: CliDatabase | null = null;

  try {
    const queries = loadBenchmarkQueries(options.benchmarkDir);
    const limitedQueries = queries.slice(0, options.limit);

    if (limitedQueries.length === 0) {
      throw new Error('queries.json 에 쿼리가 없습니다.');
    }
    // corpus 가 없으면 검색 결과를 benchmark id 로 옮기지 못해 후보가 모두 빈다
    const corpus = loadBenchmarkCorpus(options.benchmarkDir);

    const memoryToBenchmark = buildMemoryIdToBenchmarkIdMap(corpus);
    const allBenchmarkIds = corpus.map((e) => e.benchmark_id);

    db = await openReadonlyDatabase(mementoConfig.dbPath);
    const searchEngine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider);

    const entries: LabelCandidateEntry[] = [];
    let matched = 0;

    for (const q of limitedQueries) {
      const hybridTop: string[] = [];
      try {
        const result = await searchEngine.search(db!, { query: q.query, limit: 20 });
        for (const item of result.items) {
          const bid = memoryToBenchmark.get(item.id);
          if (bid) hybridTop.push(bid);
        }
      } catch (err) {
        throw new Error(`Search failed for query_id=${q.query_id}: ${causeText(err)}`, { cause: err });
      }

      matched += hybridTop.length;
      const excludeSet = new Set(hybridTop);
      const negatives = sampleDeterministicNegatives(
        allBenchmarkIds,
        excludeSet,
        options.randomNegatives,
        q.query_id
      );
      const candidate_benchmark_ids = mergeCandidateIds([hybridTop, negatives]);

      entries.push({
        query_id: q.query_id,
        query: q.query,
        candidate_benchmark_ids,
      });
    }

    if (matched === 0) {
      // 빈 corpus 거나 DB_PATH 가 corpus 의 원본 DB 가 아니다
      throw new Error('검색 결과가 corpus 와 하나도 맞지 않아 파일을 쓰지 않습니다.');
    }

    const outPath = join(options.benchmarkDir, 'label-candidates.json');
    mkdirSync(options.benchmarkDir, { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf-8');

    console.log(`Queries processed: ${entries.length}`);
    console.log(`Written: ${outPath}`);
  } finally {
    if (db) {
      db.close();
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
