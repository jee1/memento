#!/usr/bin/env node
import { isMain, parseArgs as parseCliArgs, type CliDatabase } from './lib/cli.js';
/**
 * Ground Truth 데이터 생성 CLI 스크립트
 * 
 * 사용법:
 *   npm run quality:ground-truth:generate
 *   npm run quality:ground-truth:generate -- --seed 12345
 *   npm run quality:ground-truth:generate -- --queries "React,TypeScript,database"
 *   npm run quality:ground-truth:generate -- --relevant-count 10
 *   npm run quality:ground-truth:generate -- --strategy random
 *   npm run quality:ground-truth:generate -- --output custom-path.json
 * 
 * 예제:
 *   npm run quality:ground-truth:generate
 *   npm run quality:ground-truth:generate -- --seed 12345 --queries "React,TypeScript" --relevant-count 5
 *   npm run quality:ground-truth:generate -- --strategy pattern --output data/my-ground-truth.json
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { intOption } from './lib/int-option.js';
import { causeText } from './lib/cause-text.js';
import { buildMemoryFilterSql } from '@memento/core/shared/utils/memory-filter-sql.js';
import { openReadonlyDatabase, mementoConfig, DatabaseUtils, sqliteRepositoryProvider } from '@memento/core';
import {
  generateGroundTruth,
  saveGroundTruth,
  loadGroundTruth,
  type GroundTruthGenerationOptions,
  type GroundTruth
} from '@memento/core/domains/monitoring/services/quality-assurance/vector-search-quality-metrics.js';
import { HybridSearchFactory } from '@memento/core/domains/search/factories/hybrid-search.factory.js';
import { getStopWords } from '@memento/core/shared/utils/stopwords.js';

/** Minimal query shape for HybridSearchFactory engine.search */
type HybridSearchQuery = {
  query: string;
  limit?: number;
  [key: string]: unknown;
};

/**
 * CLI 옵션
 */
interface CliOptions {
  seed?: number;
  queries?: string;
  relevantCount?: number;
  strategy?: 'random' | 'first' | 'pattern' | 'search';
  output?: string;
  force?: boolean;
  help?: boolean;
  autoQueries?: boolean; // 메모리 내용에서 쿼리 자동 생성
  queryCount?: number; // 자동 생성할 쿼리 수 (기본값: 5)
}

const STRATEGIES = ['random', 'first', 'pattern', 'search'] as const;

/**
 * 명령줄 인자 파싱. 모르는 옵션, 값 없는 옵션, 범위 밖 값은 던진다.
 */
function parseArgs(): CliOptions {
  const { values } = parseCliArgs({
    strict: true,
    allowPositionals: false,
    options: {
      seed: { type: 'string' },
      queries: { type: 'string' },
      'relevant-count': { type: 'string' },
      strategy: { type: 'string' },
      output: { type: 'string' },
      force: { type: 'boolean' },
      'auto-queries': { type: 'boolean' },
      'query-count': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const text = (name: string): string | undefined => {
    const value = values[name] as string | undefined;
    if (value !== undefined && !value.trim()) throw new Error(`--${name} 값이 비었습니다.`);
    return value;
  };

  const strategy = text('strategy') as CliOptions['strategy'];
  if (strategy !== undefined && !STRATEGIES.includes(strategy)) {
    throw new Error(`--strategy 는 ${STRATEGIES.join(', ')} 중 하나여야 합니다: ${strategy}`);
  }
  const options: CliOptions = {
    seed: intOption('seed', text('seed'), 0),
    queries: text('queries'),
    relevantCount: intOption('relevant-count', text('relevant-count'), 1),
    strategy,
    output: text('output'),
    force: values.force === true,
    help: values.help === true,
    autoQueries: values['auto-queries'] === true,
    queryCount: intOption('query-count', text('query-count'), 1),
  };
  if (strategy === 'search' && !options.help && !options.autoQueries && !options.queries) {
    throw new Error('--strategy search 에는 --queries 나 --auto-queries 가 필요합니다.');
  }
  return options;
}

/**
 * 도움말 출력
 */
function printHelp(): void {
  console.log(`
Ground Truth 데이터 생성 CLI

사용법:
  npm run quality:ground-truth:generate [options]

옵션:
  --seed <number>              시드 값 (재현성을 위해 사용, 기본값: 12345)
  --queries <string>           쿼리 목록 (쉼표로 구분, 기본값: "React,TypeScript,database,MCP,optimization")
  --relevant-count <number>    각 쿼리당 관련 결과 수 (기본값: 5)
  --strategy <strategy>        관련 결과 선택 전략 (random|first|pattern|search, 기본값: random)
  --auto-queries               메모리 내용에서 쿼리 자동 생성 (권장)
  --query-count <number>       자동 생성할 쿼리 수 (기본값: 5, --auto-queries 사용 시)
  --output <file>              출력 파일 경로 (기본값: data/vector-search-quality-ground-truth.json)
  --force                      기존 파일이 있어도 덮어쓰기
  --help, -h                   도움말 출력

전략 설명:
  random:  랜덤 선택 (시드 기반, 재현 가능)
  first:   처음 N개 선택
  pattern: 패턴 기반 선택 (쿼리별로 다른 패턴)
  search:  실제 검색을 수행하여 관련 메모리 찾기 (--auto-queries와 함께 사용 권장)

예제:
  npm run quality:ground-truth:generate
  npm run quality:ground-truth:generate -- --auto-queries --strategy search
  npm run quality:ground-truth:generate -- --seed 12345 --queries "React,TypeScript" --relevant-count 5
  npm run quality:ground-truth:generate -- --auto-queries --query-count 10 --strategy search
  npm run quality:ground-truth:generate -- --strategy pattern --output data/my-ground-truth.json
  npm run quality:ground-truth:generate -- --force
`);
}

/** 검색이 돌려주는 기억만 정답 후보다. 삭제됐거나 대체된 기억은 뺀다. */
const LIVE_MEMORY_SQL = [
  'COALESCE(mi.is_deleted, 0) = 0',
  ...buildMemoryFilterSql(undefined, { itemAlias: 'mi' }).clauses,
].join(' AND ');

/**
 * 데이터베이스에서 메모리 ID 목록 조회
 */
async function getMemoryIds(db: CliDatabase, limit: number = 1000): Promise<string[]> {
  const memories = await DatabaseUtils.all(
    db,
    `SELECT mi.id FROM memory_item mi WHERE ${LIVE_MEMORY_SQL} ORDER BY mi.created_at DESC LIMIT ?`,
    [limit]
  );
  
  return memories.map((memory: any) => memory.id);
}

/**
 * 메모리 내용에서 키워드 추출
 * 빈도 기반으로 주요 키워드를 추출합니다.
 */
function extractKeywordsFromMemories(
  memories: Array<{ content: string }>,
  maxKeywords: number = 10
): string[] {
  const stopWords = getStopWords();
  const wordFreq = new Map<string, number>();

  // 각 메모리에서 단어 추출 및 빈도 계산
  for (const memory of memories) {
    const words = memory.content
      .toLowerCase()
      .replace(/[^\w\s가-힣]/g, ' ') // 특수문자 제거, 한글 유지
      .split(/\s+/)
      .filter(word => {
        // 불용어 제거 및 최소 길이 체크
        return word.length >= 2 && 
               word.length <= 20 && 
               !stopWords.has(word) &&
               !/^\d+$/.test(word); // 숫자만 있는 단어 제외
      });

    for (const word of words) {
      wordFreq.set(word, (wordFreq.get(word) || 0) + 1);
    }
  }

  // 빈도순으로 정렬하고 상위 키워드 선택
  const sortedKeywords = Array.from(wordFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxKeywords * 2) // 더 많이 선택하여 필터링
    .map(([word]) => word)
    .filter(word => word.length >= 2); // 최소 길이 재확인

  // 최종 키워드 선택 (중복 제거 및 길이 제한)
  const uniqueKeywords = Array.from(new Set(sortedKeywords))
    .slice(0, maxKeywords);

  return uniqueKeywords;
}

/**
 * 실제 검색을 수행하여 관련 메모리 찾기
 */
async function generateGroundTruthFromSearch(
  db: CliDatabase,
  queries: string[],
  relevantCount: number = 5
): Promise<GroundTruth[]> {
  const groundTruths: GroundTruth[] = [];
  const searchEngine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider);

  for (const query of queries) {
    try {
      const searchQuery: HybridSearchQuery = {
        query: query,
        limit: relevantCount * 2 // 더 많은 결과를 가져와서 필터링
      };

      const searchResult = await searchEngine.search(db, searchQuery);
      
      // 검색 결과에서 상위 N개를 관련 메모리로 선택
      const relevantIds = searchResult.items
        .slice(0, relevantCount)
        .map(item => item.id);

      if (relevantIds.length > 0) {
        groundTruths.push({
          queryId: query,
          relevantIds
        });
      }
    } catch (error) {
      // 일부만 담긴 정답은 측정을 조용히 틀리게 하므로 파일을 쓰지 않는다
      throw new Error(`쿼리 "${query}" 검색 실패: ${causeText(error)}`, { cause: error });
    }
  }

  return groundTruths;
}

/**
 * 메인 함수
 */
async function main(): Promise<void> {
  try {
    const options = parseArgs();

    if (options.help) {
      printHelp();
      process.exit(0);
    }

    // 조회만 하므로 읽기 전용으로 연다 (#1878)
    console.log('🗄️  SQLite 데이터베이스 여는 중(읽기 전용)...');
    const db = await openReadonlyDatabase(mementoConfig.dbPath);

    // 메모리 ID 목록 조회
    console.log('📋 메모리 ID 목록 조회 중...');
    const memoryIds = await getMemoryIds(db);

    if (memoryIds.length === 0) {
      console.error('❌ 데이터베이스에 메모리가 없습니다. 먼저 메모리를 저장해주세요.');
      db.close();
      process.exit(1);
    }

    console.log(`✅ ${memoryIds.length}개의 메모리 ID를 찾았습니다.`);

    // 출력 파일 경로 결정
    const defaultPath = join(process.cwd(), 'data', 'vector-search-quality-ground-truth.json');
    const outputPath = options.output || defaultPath;

    // 기존 파일 확인
    if (existsSync(outputPath) && !options.force) {
      console.log(`⚠️  기존 Ground Truth 파일이 존재합니다: ${outputPath}`);
      console.log('   --force 옵션을 사용하여 덮어쓸 수 있습니다.');
      const loaded = loadGroundTruth(outputPath);
      if (loaded) {
        console.log(`   현재 파일에는 ${loaded.length}개의 Ground Truth가 있습니다.`);
      }
      db.close();
      process.exit(0);
    }

    // 쿼리 목록 결정
    let queries: string[] | undefined;
    
    if (options.autoQueries) {
      // 메모리 내용에서 키워드 자동 추출
      console.log('🔍 메모리 내용에서 키워드 추출 중...');
      const memories = await DatabaseUtils.all(
        db,
        `SELECT mi.content FROM memory_item mi WHERE ${LIVE_MEMORY_SQL} ORDER BY mi.created_at DESC LIMIT 100`
      );
      
      const queryCount = options.queryCount || 5;
      const extractedKeywords = extractKeywordsFromMemories(memories, queryCount);
      queries = extractedKeywords;
      
      console.log(`✅ ${queries.length}개의 키워드 추출 완료:`, queries.join(', '));
    } else if (options.queries) {
      // 수동으로 지정된 쿼리 사용
      queries = options.queries.split(',').map(q => q.trim()).filter(q => q.length > 0);
    }

    if (options.strategy === 'search' && !queries?.length) {
      throw new Error('검색할 쿼리가 없습니다. --queries 로 지정하세요.');
    }

    // Ground Truth 생성
    let groundTruths: GroundTruth[];
    
    if (options.strategy === 'search' && queries) {
      // 실제 검색을 수행하여 관련 메모리 찾기
      console.log('🔧 실제 검색을 수행하여 Ground Truth 생성 중...');
      console.log(`   쿼리 수: ${queries.length}`);
      console.log(`   쿼리당 관련 결과 수: ${options.relevantCount || 5}`);
      
      groundTruths = await generateGroundTruthFromSearch(
        db,
        queries,
        options.relevantCount || 5
      );
    } else {
      // 기존 방식 (랜덤/패턴 선택)
      const generationOptions: GroundTruthGenerationOptions = {
        seed: options.seed,
        queries: queries,
        relevantCountPerQuery: options.relevantCount,
        selectionStrategy: options.strategy
      };

      console.log('🔧 Ground Truth 생성 중...');
      console.log(`   시드: ${generationOptions.seed ?? 12345}`);
      console.log(`   쿼리 수: ${queries?.length || 5}`);
      console.log(`   쿼리당 관련 결과 수: ${generationOptions.relevantCountPerQuery || 5}`);
      console.log(`   선택 전략: ${generationOptions.selectionStrategy || 'random'}`);

      groundTruths = generateGroundTruth(memoryIds, generationOptions);
    }

    // search 는 결과가 없는 쿼리를 빼고, 다른 전략은 빈 relevantIds 로 남긴다. 기본 쿼리면 queries 가 없다
    const answered = new Set(groundTruths.filter((t) => t.relevantIds.length > 0).map((t) => t.queryId));
    const unanswered = [...new Set([...(queries ?? []), ...groundTruths.map((t) => t.queryId)])]
      .filter((query) => !answered.has(query));
    if (unanswered.length > 0) console.warn(`⚠️  정답이 없는 쿼리: ${unanswered.join(', ')}`);

    if (!groundTruths.some((truth) => truth.relevantIds.length > 0)) {
      throw new Error('정답이 하나도 없어 파일을 쓰지 않습니다.');
    }

    // Ground Truth 저장
    console.log(`💾 Ground Truth 저장 중: ${outputPath}`);
    saveGroundTruth(groundTruths, outputPath);

    console.log(`✅ Ground Truth 생성 완료!`);
    console.log(`   생성된 Ground Truth 수: ${groundTruths.length}`);
    console.log(`   저장 위치: ${outputPath}`);
    console.log(`\n📊 생성된 Ground Truth 요약:`);
    groundTruths.forEach((gt, index) => {
      console.log(`   ${index + 1}. 쿼리: "${gt.queryId}", 관련 결과: ${gt.relevantIds.length}개`);
    });

    console.log(`\n💡 다음 단계:`);
    console.log(`   1. 품질 리포트 생성: npm run quality:report`);
    console.log(`   2. Ground Truth 확인: cat ${outputPath}`);

    db.close();
  } catch (error) {
    console.error('❌ 오류 발생:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

// 스크립트 직접 실행 시
if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error('예상치 못한 오류:', error);
    process.exit(1);
  });
}
