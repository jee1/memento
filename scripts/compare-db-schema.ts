#!/usr/bin/env tsx
/**
 * DB 스키마를 지금 코드로 새로 만든 DB 와 비교한다 (#1883).
 *
 *   npx tsx scripts/compare-db-schema.ts <db 경로>
 *
 * - 대상 DB 는 읽기 전용으로 연다. 행 데이터는 읽지도 출력하지도 않는다. 스키마 이름과, 빠진 것을 만들었어야 할
 *   마이그레이션의 버전 기록 줄(`record`: 버전, 체크섬, 적용 시각)만 나온다.
 *   대상 파일은 바뀌지 않는다. WAL 모드 DB 에 `-wal`, `-shm` 이 없으면 SQLite 가 그 부속 파일을 만들기도 한다(쓰는 중인 DB 에는 이미 있다).
 * - 정답 DB 는 임시 폴더에 경로를 직접 넘겨 initializeDatabase 로 만들고 끝나면 지운다. 셸과 .env 의 DB_PATH 는 쓰지 않는다.
 * - 빠진 것이 있으면, 그것을 만들었어야 할 번호 마이그레이션의 버전 기록(체크섬, 적용 시각)을 함께 보인다.
 * - 차이가 없으면 exit 0, 있으면 exit 1.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, initializeDatabase } from '@memento/core';
import { diffSchemas, readSchemaShape } from './lib/schema-diff.js';

const BASELINE_GAP_OWNERS: Record<string, string> = {
  'column:core_memory.version': '10.0',
  'index:idx_core_memory_version': '10.0',
  'table:meta_memory_stats': '11.0',
  'table:quality_metrics': '9.0',
  'table:quality_thresholds': '9.0',
  'table:quality_measurement_history': '9.0',
  'table:audit_log': '40.0',
};

async function main(): Promise<number> {
  const target = process.argv[2];
  if (!target || target === '--help' || target === '-h') {
    console.log('Usage: npx tsx scripts/compare-db-schema.ts <db path>   (read-only, schema names only)');
    return target ? 0 : 2;
  }
  const dir = mkdtempSync(join(tmpdir(), 'memento-schema-reference-'));
  try {
    const reference = await initializeDatabase(join(dir, 'reference.db'));
    const referenceShape = readSchemaShape(reference);
    closeDatabase(reference);

    const db = new Database(target, { readonly: true, fileMustExist: true });
    try {
      // 쓰는 중인 DB(체크포인트, 쓰기 잠금)에서도 바로 실패하지 않게 기다린다.
      db.pragma('busy_timeout = 60000');
      const hasVersionTable = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'`).get(),
      );
      const differences = diffSchemas(referenceShape, readSchemaShape(db));
      for (const d of differences) console.log(`${d.change}\t${d.object}\t${d.name}`);
      const owners = [...new Set(differences.map((d) => BASELINE_GAP_OWNERS[`${d.object}:${d.name}`]).filter(Boolean))];
      for (const version of owners) {
        if (!hasVersionTable) {
          console.log(`record\t${version}\t(no version table)`);
          continue;
        }
        const row = db
          .prepare('SELECT version, checksum, applied_at FROM memento_schema_version WHERE version = ?')
          .get(version) as { version: string; checksum: string | null; applied_at: string } | undefined;
        console.log(`record\t${version}\t${row ? `${row.checksum ?? '(null)'}\t${row.applied_at}` : '(not recorded)'}`);
      }
      console.log(`differences\t${differences.length}`);
      return differences.length === 0 ? 0 : 1;
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  },
);
