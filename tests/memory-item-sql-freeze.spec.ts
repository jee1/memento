import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

/**
 * `memory_item` 직접 SQL 동결 (#1531).
 *
 * 레인마다 SQL 을 따로 들고 있어 한쪽만 고치면 어긋난다(#998, #1006, #1009, #1392).
 * 새 파일이 `memory_item` SQL 을 쓰면 이 spec 이 실패한다. 늘리려면 PR 리뷰로
 * 허용 목록과 FROZEN 상수를 같이 올려야 하고, 줄이면 둘을 같이 내린다.
 * 2026-10-30 HEAD 측정: 80파일 → server 8파일 이관 후 72파일.
 * 2026-11-15 앵커 다시 걸기 서비스 삭제로 71파일 (#1729).
 * 2026-11-17 기억 삭제 전이 파일을 더하고 wipe 도구가 빠져 71파일 그대로 (#1752).
 * 2026-11-30 옛 db:migrate 스크립트(sqlite/migrate.ts) 삭제로 70파일 (#1864).
 * 2026-11-30 047, 068 의 행 보정을 import 와 나누는 파일을 더해 71파일 (#1872).
 * 2026-12-11 받아쓰기 같은 소리 찾기가 후보 기억을 current-state 로 확인하는 파일을 더해 72파일 (#1937).
 * 2026-12-12 옛 NFD 행을 NFC 로 고쳐 쓰는 도우미(080 과 memory:import 공용)를 더해 73파일 (#2028).
 * 2026-12-17 db:residue 의 잔재 SQL 을 저장소 scripts 에서 core 로 옮겨(검사 범위 안으로 들어와) 74파일 (#2091).
 * 2026-12-23 받아쓰기 끝내기의 기억 쓰기를 그림 설명과 함께 쓰는 파일로 옮겨 74파일 그대로 (#1937).
 * 2026-12-23 첨부 글을 밖의 모델로 보내지 않는 관문이 origin_source 를 읽고 요약에 표시를 적는 파일을 더해 75파일 (#1937).
 * 방식은 #749 `dependency-boundaries.spec.ts` 를 따른다.
 */
const repoRoot = path.resolve(import.meta.dirname, '..');
const SCAN_ROOTS = ['packages/memento-core/src', 'packages/memento-server/src'] as const;

type AllowlistEntry = { readonly path: string; readonly rationale: string };

const MEMORY_ITEM_SQL_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    path: 'packages/memento-core/src/domains/agent-integration/services/sqlite-hybrid-agent-context-source.ts',
    rationale: 'agent 후보를 current-state 공용 조건으로 LIMIT 전에 제한 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/anchor/services/anchor/anchor-cache-service.ts',
    rationale: '앵커 임베딩을 읽기 전 current-state 재검증 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/anchor/services/anchor/anchor-manager.ts',
    rationale: '앵커 설정·캐시 재조회에 current-state 공용 조건 적용 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/anchor/services/anchor/n-hop-linked-memory-service.ts',
    rationale: '관계·레거시 링크의 seed와 끝점에 current-state 공용 조건 적용 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/anchor/tools/set-anchor-tool.ts',
    rationale: 'anchor 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/consolidation/repositories/consolidation-repository.ts',
    rationale: '통합 후보를 current-state 공용 조건으로 LIMIT 전에 제한 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/embedding/services/embedding-reindex-service.ts',
    rationale: 'embedding 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/forgetting/repositories/memory-delete-transitions.ts',
    rationale: '기억 삭제 전이(#1752): is_deleted, deleted_at 을 쓰고 memory_item 을 지우는 유일한 곳',
  },
  {
    path: 'packages/memento-core/src/domains/forgetting/services/forgetting-policy-service.ts',
    rationale: 'forgetting 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/attachment/attachment-transcription-job.ts',
    rationale: '같은 소리 찾기 후보 기억을 owner, 프로젝트, current-state 공용 조건으로 확인 (#1937)',
  },
  {
    path: 'packages/memento-core/src/domains/memory/attachment/attachment-job-result.ts',
    rationale: '받아쓰기와 그림 설명의 끝내기: 첨부 덩어리 본문, origin_source 항목, version 을 한 트랜잭션에서 고침 (#1937)',
  },
  {
    path: 'packages/memento-core/src/domains/memory/introspection/introspection-healing-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/introspection/meta-memory-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/procedural/procedural-memory-diff.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/procedural/procedural-memory-similarity.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/procedural/procedural-rollback-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/procedural/procedural-versioning.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/recall/recall-tool-anchor-rotation.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/recall/recall-tool-metadata-enrich.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/remember/remember-tool-db-helpers.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/remember/remember-tool-memory-item.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/remember/remember-tool-near-duplicate.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/remember/remember-tool-reflection.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/remember/remember-tool-schema.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/remember/work-record.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/repositories/memory-item-repository.ts',
    rationale: 'server 질의 소유 지점; ID 역사 옵션과 앵커·그래프 current-state 읽기 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/memory/review/memory-review-candidate-list-query.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/supersede/supersede-candidate-list-query.ts',
    rationale: 'admin 대체 후보 목록이 old/new 본문 미리보기와 lifecycle 을 memory_item 과 JOIN (#1618)',
  },
  {
    path: 'packages/memento-core/src/domains/memory/review/memory-review-candidate-persistence-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/review/memory-review-candidate-selection-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/services/admin-memory-item-preview-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/embedding/services/memory-embedding-service.ts',
    rationale: 'embedding 도메인의 임베딩 저장·유사도 검색 질의; 기존 접근 범위 유지',
  },
  {
    path: 'packages/memento-core/src/domains/memory/services/memory-jsonl-portability.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/services/memory-neighbor-service.ts',
    rationale: '이웃 검색 seed에 current-state 공용 조건 적용 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/memory/services/repetition-meta-update-service.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/tools/export-memories-tool.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/tools/feedback-tool.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/tools/forget-tool.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/tools/memory-injection-prompt.ts',
    rationale: '주입할 고정 절차 기억에 current-state 공용 조건 적용 (#1552)',
  },
  {
    path: 'packages/memento-core/src/domains/memory/tools/pin-tool.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/memory/tools/unpin-tool.ts',
    rationale: 'memory 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/monitoring/services/database-metrics-reader.ts',
    rationale: 'monitoring 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/monitoring/services/quality-assurance/storage-metrics-collector.ts',
    rationale: 'monitoring 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/relation/tools/add-relation-tool.ts',
    rationale: 'relation 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/relation/tools/extract-relations-tool.ts',
    rationale: 'relation 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/relation/tools/get-relations-tool.ts',
    rationale: 'relation 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/relation/tools/visualize-relations-tool.ts',
    rationale: 'relation 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/search/algorithms/hybrid-result-ranker.ts',
    rationale: 'search 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/search/algorithms/procedural-memory-matcher.ts',
    rationale: 'search 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/search/algorithms/search-engine/search-engine-sql-builder.ts',
    rationale: 'search 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/search/repositories/vector-search/vector-search-hybrid-query.ts',
    rationale: 'search 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/search/repositories/vector-search/vector-search-knn-query.ts',
    rationale: 'search 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/search/repositories/vector-search/vector-search-scope.ts',
    rationale: 'search 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/domains/telemetry/repositories/telemetry-memory-quality-query.ts',
    rationale: 'telemetry 도메인의 기존 기억 질의; 레인별 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/database/repositories/agent-integration-promotion-store.ts',
    rationale: '기존 저장·스키마 검증·업그레이드 경로; 이번 server 이관 범위 밖',
  },
  {
    path: 'packages/memento-core/src/infrastructure/database/sqlite/db-residue.ts',
    rationale: 'DB 잔재 진단과 dimensions=0, rule 관계 정리 운영 명령(db:residue). #2091 에서 scripts 에서 옮겨 새 SQL 은 아니다',
  },
  {
    path: 'packages/memento-core/src/infrastructure/database/sqlite/migration/idempotent-ddl.ts',
    rationale: 'migration 054/057 up() 전용 idempotent DDL; 운영 서비스 경로에서 호출하지 않음 (#1535)',
  },
  {
    path: 'packages/memento-core/src/infrastructure/database/sqlite/migration/dependency-validator.ts',
    rationale: '기존 저장·스키마 검증·업그레이드 경로; 이번 server 이관 범위 밖',
  },
  {
    path: 'packages/memento-core/src/infrastructure/database/sqlite/migration/migration-repair-helpers.ts',
    rationale: '기존 저장·스키마 검증·업그레이드 경로; 이번 server 이관 범위 밖',
  },
  {
    path: 'packages/memento-core/src/infrastructure/reflexion-procedural-memory-service.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/reflexion-procedural-memory-service/reflexion-procedural-create.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/reflexion-procedural-memory-service/reflexion-procedural-update-incremental.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/reflexion-procedural-memory-service/reflexion-procedural-update-replace.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/reflexion-reflection-recorder.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/reflexion-observation-pinned-cap.ts',
    rationale: 'Reflexion 관찰 pinned 상한·unpin (#1578); reflexion create 경로와 동일 동결',
  },
  {
    path: 'packages/memento-core/src/infrastructure/scheduler/batch-scheduler/batch-scheduler-database-stats.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/scheduler/handlers/batch-scheduler-anchor-handlers.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/infrastructure/scheduler/jobs/embedding-reconciliation-batch-job.ts',
    rationale: '기존 배치·reflexion 기억 접근; 후속 이관 대상',
  },
  {
    path: 'packages/memento-core/src/shared/utils/attachment-egress.ts',
    rationale: '보내기 직전에 첨부 표시와 요약의 근거 기억을 다시 읽음. 모든 도메인이 쓰는 관문이라 도메인 저장소에 둘 수 없음 (#1937)',
  },
  {
    path: 'packages/memento-core/src/shared/utils/legacy-nfd-rewrite.ts',
    rationale: '옛 NFD 행을 NFC 로 고쳐 쓰는 일을 마이그레이션 080 과 memory:import 가 함께 쓴다 (#2028)',
  },
  {
    path: 'packages/memento-core/src/shared/utils/memory-filter-sql.ts',
    rationale: '#1552: 텍스트·벡터 레인의 LIMIT 전 필터 및 #1551 직접 대체 유효성 SQL 단일 출처',
  },
  {
    path: 'packages/memento-core/src/shared/utils/memory-item-row-invariants.ts',
    rationale: '마이그레이션 047, 068 과 memory:import 가 같이 쓰는 행 불변식 보정 (#1872)',
  },
  {
    path: 'packages/memento-core/src/shared/utils/owned-ids.ts',
    rationale: '호출자 scope 판정과 별도 current-state ID 선택 조합 (#1552)',
  },
  {
    path: 'packages/memento-core/src/shared/utils/window-embedding-write.ts',
    rationale: '기존 공용 필터·스키마·쓰기 경로; 이번 server 이관 범위 밖',
  },
  {
    path: 'packages/memento-core/src/tools/migrate-embeddings-tool.ts',
    rationale: '기존 임베딩 이관 도구; 이번 server 이관 범위 밖',
  },
] as const;

/** 허용 목록 증가 방지 가드 — 리뷰 없이 올리지 않는다 (#1531). */
const FROZEN_MEMORY_ITEM_SQL_FILE_COUNT = 75;

/**
 * 문자열 리터럴 안의 `memory_item` 테이블 참조.
 * 절 키워드나 컬럼 한정자를 같이 봐야 테이블 이름만 담은 목록
 * (`check-migration-status.ts` 의 존재 확인 배열)이 섞이지 않는다.
 * `\b` 때문에 `memory_item_vec`·`memory_item_fts` 는 걸리지 않는다.
 */
const MEMORY_ITEM_SQL_PATTERNS = [
  /\b(?:from|join|into|update|table)\s+(?:if\s+not\s+exists\s+)?["`[]?memory_item\b/i,
  /\bmemory_item["`\]]?\s*\./i,
];

/** ts.createSourceFile 의 가상 파일명 — ScriptKind.TS 고정이라 경로는 파싱에 영향이 없다 (#926). */
const AST_VIRTUAL_FILE = 'virtual.ts';

const TEMPLATE_PART_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  return TEMPLATE_PART_KINDS.has(node.kind) ? (node as ts.TemplateLiteralLikeNode).text : null;
}

function hasMemoryItemSqlLiteral(source: string): boolean {
  const sourceFile = ts.createSourceFile(
    AST_VIRTUAL_FILE,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    const text = literalText(node);
    if (text !== null && MEMORY_ITEM_SQL_PATTERNS.some((pattern) => pattern.test(text))) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return found;
}

function isExcludedDirectory(name: string): boolean {
  return name === '__tests__' || name === 'test' || name === 'migrations';
}

function isProductionTsFile(name: string): boolean {
  return (
    name.endsWith('.ts') &&
    !name.endsWith('.d.ts') &&
    !name.endsWith('.spec.ts') &&
    !name.endsWith('.test.ts')
  );
}

async function collectProductionTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return isExcludedDirectory(entry.name) ? [] : await collectProductionTsFiles(entryPath);
      }
      if (!entry.isFile() || !isProductionTsFile(entry.name)) {
        return [];
      }
      return [path.relative(repoRoot, entryPath).split(path.sep).join('/')];
    }),
  );

  return files.flat();
}

async function collectMemoryItemSqlFiles(): Promise<string[]> {
  const roots = await Promise.all(
    SCAN_ROOTS.map(async (root) => await collectProductionTsFiles(path.join(repoRoot, root))),
  );
  const candidates = roots.flat().sort();
  const matches = await Promise.all(
    candidates.map(async (file) => {
      const source = await readFile(path.join(repoRoot, file), 'utf8');
      return hasMemoryItemSqlLiteral(source) ? [file] : [];
    }),
  );

  return matches.flat();
}

describe('memory_item SQL 동결 (#1531)', () => {
  it.each([
    "db.prepare('SELECT id FROM memory_item')",
    'db.exec(`UPDATE memory_item SET content = ${value} WHERE id = ?`)',
    'db.prepare(`SELECT id FROM "memory_item"`)',
    'db.exec(`CREATE TABLE IF NOT EXISTS memory_item (id TEXT)`)',
    'db.prepare(`SELECT memory_item.id FROM ${table}`)',
  ])('새 SQL 리터럴을 검출한다: %s', (source) => {
    expect(hasMemoryItemSqlLiteral(source)).toBe(true);
  });

  it('주석·테이블 이름 목록·다른 테이블은 제외한다', () => {
    expect(hasMemoryItemSqlLiteral(`
      // SELECT id FROM memory_item
      const tables = ['memory_item'];
      db.prepare('SELECT id FROM memory_item_vec');
      db.prepare('SELECT id FROM memory_item_fts');
    `)).toBe(false);
  });

  it('허용 목록에 없는 memory_item SQL 파일을 막는다', async () => {
    expect(MEMORY_ITEM_SQL_ALLOWLIST).toHaveLength(FROZEN_MEMORY_ITEM_SQL_FILE_COUNT);
    expect(new Set(MEMORY_ITEM_SQL_ALLOWLIST.map((entry) => entry.path)).size).toBe(
      FROZEN_MEMORY_ITEM_SQL_FILE_COUNT,
    );
    expect(MEMORY_ITEM_SQL_ALLOWLIST.every((entry) => entry.rationale.trim().length > 0)).toBe(true);

    const offenders = await collectMemoryItemSqlFiles();
    const allowlistPaths = new Set(MEMORY_ITEM_SQL_ALLOWLIST.map((entry) => entry.path));
    const unexpected = offenders.filter((file) => !allowlistPaths.has(file)).sort();
    const stale = [...allowlistPaths].filter((file) => !offenders.includes(file)).sort();

    expect(unexpected, `새 memory_item SQL (허용 목록 없음): ${unexpected.join(', ')}`).toEqual([]);
    expect(stale, `허용 목록 잔재 (항목을 지우거나 SQL 을 되살려라): ${stale.join(', ')}`).toEqual([]);
  });

  it('server 패키지에는 memory_item SQL 이 없다', async () => {
    const offenders = (await collectMemoryItemSqlFiles()).filter((file) =>
      file.startsWith('packages/memento-server/'),
    );

    expect(offenders, `server memory_item SQL: ${offenders.join(', ')}`).toEqual([]);
  });
});
