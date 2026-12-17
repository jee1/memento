#!/usr/bin/env node
/* eslint-disable complexity */
/* eslint-disable no-console */
import { announceDbWrite, parseArgs as parseCliArgs, type CliDatabase } from './lib/cli.js';

/**
 * 트리거 상태 확인 및 수정 스크립트
 * memory_embedding_vec_* 트리거의 TF-IDF 차원 조건·mock vec 포함 여부를 확인하고
 * 필요시 @memento/core vec-schema 원본으로 재생성합니다. --fix 는 vec 표도 다시 채웁니다.
 * 건너뛴 행이나 실패한 표가 남으면 exit 1.
 *
 * 사용법:
 *   npm run db:check-trigger
 *   npm run db:fix-trigger
 */

import {
  initializeDatabase,
  openReadonlyDatabase,
  listExistingVecTables,
  mementoConfig,
  PIIMasker,
  recreateVecTriggers,
  VEC_TRIGGER_NAMES,
} from '@memento/core';

interface TriggerInfo {
  name: string;
  sql: string;
  hasCorrectTfidfDimension: boolean;
  hasMockVec: boolean;
}

/**
 * 트리거 정보 조회
 */
function getTriggerInfo(db: CliDatabase, triggerName: string): TriggerInfo | null {
  const result = db
    .prepare(`
      SELECT name, sql FROM sqlite_master 
      WHERE type='trigger' AND name=?
    `)
    .get(triggerName) as { name: string; sql: string } | undefined;

  if (!result) {
    return null;
  }

  // TF-IDF 차원 조건 확인: dimensions = 512가 있어야 함
  const hasCorrectTfidfDimension =
    result.sql.includes("embedding_provider = 'tfidf'") &&
    result.sql.includes('dimensions = 512');
  const hasMockVec = result.sql.includes('memory_item_vec_mock');

  return {
    name: result.name,
    sql: result.sql,
    hasCorrectTfidfDimension,
    hasMockVec,
  };
}

/**
 * 트리거 수정 — vec-schema 단일 원본(listExistingVecTables + recreateVecTriggers)
 */
function fixTriggers(db: CliDatabase): void {
  console.log('🔧 트리거 수정 중...\n');

  const existing = listExistingVecTables(db);
  if (existing.length === 0) {
    console.log('⚠️  존재하는 vec 테이블이 없습니다. 트리거를 재생성하지 않습니다.\n');
    return;
  }

  recreateVecTriggers(db, existing);
  console.log(
    `✅ 트리거 수정 완료 (tables: ${existing.map(t => t.name).join(', ')})\n`,
  );
}

const FIX_NOTICE = '--fix 는 트리거가 정상이어도 vec 표를 비우고 다시 채우며, 표마다 잠깐 다른 쓰기를 막습니다.';

interface SkippedRow {
  id: number;
  provider: string;
  reason: string;
}

type VecTable = ReturnType<typeof listExistingVecTables>[number];

/**
 * 표 하나를 비우고 memory_embedding 에서 다시 채운다. vec0 가 거절하는 행(벡터 길이 불일치, NULL)은 건너뛴다.
 * 넣을 수 있는 행이 하나도 없으면 되돌려 옛 행을 남긴다.
 */
function rebuildVecTable(db: CliDatabase, table: VecTable, skipped: SkippedRow[]): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM ${table.name}`).run();
    const rows = db
      .prepare(`SELECT id, embedding_provider AS provider FROM memory_embedding WHERE ${table.filter}`)
      .all() as Omit<SkippedRow, 'reason'>[];
    const insert = db.prepare(
      `INSERT INTO ${table.name}(rowid, embedding) SELECT id, embedding FROM memory_embedding WHERE id = ?`,
    );
    // 안쪽 트랜잭션은 SAVEPOINT 라 거절된 행만 되돌린다.
    const insertOne = db.transaction((id: number) => insert.run(id));
    for (const row of rows) {
      try {
        insertOne(row.id);
      } catch (error) {
        // vec0 는 손상, 디스크 부족도 SQLITE_ERROR 로 알리므로 code 검사는 다른 코드만 거른다.
        // SQLite 가 트랜잭션 전체를 되돌린 경우는 inTransaction 으로 안다.
        if ((error as { code?: string }).code !== 'SQLITE_ERROR' || !db.inTransaction) throw error;
        skipped.push({ ...row, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (rows.length > 0 && skipped.length === rows.length) {
      throw new Error('넣을 수 있는 행이 없습니다');
    }
  })();
}

/**
 * 트리거가 고장 난 동안 저장, 갱신, 삭제한 임베딩은 vec 표에 반영되지 않았다. vec 행은 memory_embedding 에서
 * 만든 것이라 표를 다시 채운다 (#1894). 건너뛴 행이나 실패한 표가 있으면 false.
 */
function rebuildVecRows(db: CliDatabase): boolean {
  console.log(`🔧 vec 표를 다시 채우는 중... (${FIX_NOTICE})`);
  let skippedCount = 0;
  let failedCount = 0;
  let advised = false;
  for (const table of listExistingVecTables(db)) {
    const count = (where = '') =>
      (db.prepare(`SELECT COUNT(*) AS c FROM ${table.name}${where}`).get() as { c: number }).c;
    const skipped: SkippedRow[] = [];
    try {
      const before = count();
      const orphans = count(' WHERE rowid NOT IN (SELECT id FROM memory_embedding)');
      rebuildVecTable(db, table, skipped);
      // 되돌린 표의 건너뜀은 세지 않는다. 그 표는 「실패한 표」다.
      skippedCount += skipped.length;
      console.log(`📌 ${table.name}: ${before}행 → ${count()}행 (주인 없는 행 ${orphans}건 지움)`);
    } catch (error) {
      failedCount++;
      console.log(`❌ ${table.name} 다시 채우기 실패, 이 표는 바꾸지 않았습니다: ${PIIMasker.mask(error instanceof Error ? error.message : String(error)).masked}`);
    }
    advised ||= skipped.length > 0;
    for (const row of skipped) {
      console.log(`⚠️  건너뜀 ${table.name} memory_embedding id=${row.id}: ${row.reason}`);
      console.log(`   다음 할 일: npm run reindex-embeddings -- --provider ${row.provider}`);
    }
  }
  if (advised) {
    console.log('   재색인은 그 제공자로 전체 기억을 다시 임베딩합니다(원격 제공자는 비용이 듭니다). 삭제 표시한 기억의 행은 재색인이 건너뜁니다.');
  }
  const complete = skippedCount === 0 && failedCount === 0;
  console.log(
    complete
      ? '✅ vec 표를 memory_embedding 기준으로 다시 채웠습니다.\n'
      : `⚠️  다 채우지 못했습니다 (실패한 표 ${failedCount}개, 건너뛴 행 ${skippedCount}건).\n`,
  );
  return complete;
}

/**
 * 마이그레이션 버전 확인
 */
function checkMigrationVersion(db: CliDatabase): void {
  const tableExists = db
    .prepare(`
      SELECT name FROM sqlite_master 
      WHERE type='table' AND name='memento_schema_version'
    `)
    .get() as { name: string } | undefined;

  if (!tableExists) {
    console.log('⚠️  memento_schema_version 테이블이 없습니다. 마이그레이션 시스템이 초기화되지 않았을 수 있습니다.\n');
    return;
  }

  const version = db
    .prepare(`
      SELECT version, migration_name, applied_at 
      FROM memento_schema_version 
      ORDER BY applied_at DESC 
      LIMIT 1
    `)
    .get() as { version: string; migration_name: string; applied_at: string } | undefined;

  if (version) {
    console.log(`📋 현재 스키마 버전: ${version.version}`);
    console.log(`   마이그레이션: ${version.migration_name}`);
    console.log(`   적용 일시: ${version.applied_at}\n`);
  } else {
    console.log('⚠️  적용된 마이그레이션이 없습니다.\n');
  }

  // 12.0 마이그레이션 확인
  const migration12 = db
    .prepare(`
      SELECT version, migration_name, applied_at 
      FROM memento_schema_version 
      WHERE version = '12.0'
    `)
    .get() as { version: string; migration_name: string; applied_at: string } | undefined;

  if (migration12) {
    console.log(`✅ 마이그레이션 12.0 (fix-tfidf-dimension-trigger)이 적용되었습니다.`);
    console.log(`   적용 일시: ${migration12.applied_at}\n`);
  } else {
    console.log('⚠️  마이그레이션 12.0 (fix-tfidf-dimension-trigger)이 아직 적용되지 않았습니다.\n');
  }
}

/** delete 트리거는 있는 vec 표를 모두 지워야 한다. 누락은 따로 알린다. */
function deleteTriggerCovers(db: CliDatabase): boolean {
  const sql = getTriggerInfo(db, 'memory_embedding_vec_delete')?.sql;
  return !sql || listExistingVecTables(db).every((table) => sql.includes(table.name));
}

function triggersHealthy(db: CliDatabase, insert: TriggerInfo, update: TriggerInfo): boolean {
  return (
    deleteTriggerCovers(db) &&
    insert.hasCorrectTfidfDimension &&
    update.hasCorrectTfidfDimension &&
    insert.hasMockVec &&
    update.hasMockVec
  );
}

/** 누락은 위에서 이름으로 알렸다. 여기는 있는 트리거의 내용이 틀린 경우만 알린다. */
function reportWrongContent(db: CliDatabase, triggers: (TriggerInfo | null)[]): void {
  if (!deleteTriggerCovers(db)) {
    console.log('⚠️  memory_embedding_vec_delete 트리거가 모든 vec 표를 지우지 않습니다.\n');
  }
  if (triggers.some((t) => t && !(t.hasCorrectTfidfDimension && t.hasMockVec))) {
    console.log('⚠️  트리거에 문제가 있습니다. TF-IDF 차원(512) 또는 memory_item_vec_mock이 맞지 않습니다.\n');
  }
}

function openForCheck(shouldFix: boolean) {
  if (!shouldFix) return openReadonlyDatabase(mementoConfig.dbPath);
  announceDbWrite(mementoConfig.dbPath);
  return initializeDatabase();
}

async function main() {
  const cliArgs = parseCliArgs().args;
  if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
    process.stdout.write(
      '사용법: npm run db:check-trigger        트리거와 vec 표 상태를 확인한다(읽기 전용)\n' +
      '       npm run db:fix-trigger          트리거를 다시 만들고 vec 표를 다시 채운다(쓰기)\n' +
      '쓰기 전에 같은 DB 를 쓰는 서버를 멈추고 백업한다.\n',
    );
    process.exitCode = 0;
    return;
  }
  const shouldFix = cliArgs.includes('--fix');
  
  console.log('🔍 트리거 상태 확인 중...\n');
  console.log(`데이터베이스 경로: ${mementoConfig.dbPath}\n`);

  let db: CliDatabase | null = null;

  try {
    // 확인만 할 때는 읽기 전용이다. initializeDatabase 는 확인하려는 트리거와 스키마를 고친다 (#1874).
    db = await openForCheck(shouldFix);

    // 마이그레이션 버전 확인
    checkMigrationVersion(db);

    // 트리거 확인
    const insertTrigger = getTriggerInfo(db, 'memory_embedding_vec_insert');
    const updateTrigger = getTriggerInfo(db, 'memory_embedding_vec_update');

    const missing = VEC_TRIGGER_NAMES.filter((name) => !getTriggerInfo(db!, name));
    if (missing.length > 0) {
      console.log(`❌ 트리거가 존재하지 않습니다: ${missing.join(', ')}\n`);
    }

    console.log('📊 트리거 상태:');
    if (insertTrigger) console.log(`   memory_embedding_vec_insert: ${insertTrigger.hasCorrectTfidfDimension ? '✅ 올바름 (dimensions = 512)' : '❌ 잘못됨 (dimensions = 384)'}${insertTrigger.hasMockVec ? '' : ' · ❌ mock vec 누락'}`);
    if (updateTrigger) console.log(`   memory_embedding_vec_update: ${updateTrigger.hasCorrectTfidfDimension ? '✅ 올바름 (dimensions = 512)' : '❌ 잘못됨 (dimensions = 384)'}${updateTrigger.hasMockVec ? '' : ' · ❌ mock vec 누락'}\n`);

    const healthy =
      missing.length === 0 && !!insertTrigger && !!updateTrigger && triggersHealthy(db, insertTrigger, updateTrigger);
    if (!healthy) {
      reportWrongContent(db, [insertTrigger, updateTrigger]);

      if (shouldFix) {
        fixTriggers(db);
        
        // 수정 후 재확인
        const fixedInsertTrigger = getTriggerInfo(db, 'memory_embedding_vec_insert');
        const fixedUpdateTrigger = getTriggerInfo(db, 'memory_embedding_vec_update');

        const fixedOk =
          VEC_TRIGGER_NAMES.every((name) => getTriggerInfo(db!, name)) &&
          !!fixedInsertTrigger &&
          !!fixedUpdateTrigger &&
          triggersHealthy(db, fixedInsertTrigger, fixedUpdateTrigger);

        console.log('📊 수정 후 트리거 상태:');
        console.log(
          `   memory_embedding_vec_insert: ${fixedInsertTrigger?.hasCorrectTfidfDimension && fixedInsertTrigger.hasMockVec ? '✅ 올바름' : '❌ 여전히 문제 있음'}`,
        );
        console.log(
          `   memory_embedding_vec_update: ${fixedUpdateTrigger?.hasCorrectTfidfDimension && fixedUpdateTrigger.hasMockVec ? '✅ 올바름' : '❌ 여전히 문제 있음'}\n`,
        );

        if (fixedOk) {
          console.log('✅ 트리거가 성공적으로 수정되었습니다!');
          process.exitCode = rebuildVecRows(db) ? 0 : 1;
        } else {
          console.log('❌ 트리거 수정에 실패했습니다.');
          process.exitCode = 1;
        }
      } else {
        console.log('💡 트리거를 수정하려면 --fix 플래그를 사용하세요:');
        console.log('   npm run db:fix-trigger');
        console.log(`   ${FIX_NOTICE}\n`);
        process.exitCode = 1;
      }
    } else {
      console.log('✅ 모든 트리거가 올바르게 설정되어 있습니다!');
      process.exitCode = !shouldFix || rebuildVecRows(db) ? 0 : 1;
    }
  } catch (error) {
    console.error('❌ 오류 발생:', PIIMasker.mask(error instanceof Error ? error.message : String(error)).masked);
    process.exitCode = 1;
  } finally {
    if (db) {
      db.close();
    }
  }
}

main();
