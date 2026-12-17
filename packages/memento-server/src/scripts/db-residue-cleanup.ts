#!/usr/bin/env node
/* eslint-disable security/detect-non-literal-fs-filename */
import { announceDbWrite, parseArgs, isMain, resolveDbPath } from './lib/cli.js';
import { existsSync } from 'node:fs';

function printHelp(): void {
  process.stdout.write(`Usage:
  npm run db:residue -- report
  npm run db:residue -- cleanup-embeddings [--apply]
  npm run db:residue -- cleanup-rule-relations [--apply]

Options:
  --apply   Delete memory_embedding rows where dimensions = 0, or memory_relation rows
            where metadata.method = 'rule' (default: preview only)
`);
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    options: {
      apply: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });

  if (values.help || positionals.length === 0) {
    printHelp();
    return values.help ? 0 : 1;
  }

  const subcommand = positionals[0];
  const dbPath = resolveDbPath();
  // 조회는 읽기 전용이고, 지우는 모드만 초기화한다 (#1874). 초기화는 sqlite-vec 를 로드해 삭제 트리거가 돌고,
  // 대기 중인 마이그레이션을 적용한다.
  const writes = values.apply && (subcommand === 'cleanup-embeddings' || subcommand === 'cleanup-rule-relations');
  let db: Awaited<ReturnType<typeof import('@memento/core').initializeDatabase>> | undefined;

  try {
    // 대상 경로는 resolveDbPath 가 .env 까지 보고 정한다 (#2093). core 는 불러올 때 .env 를 먼저 읽으므로
    // 경로를 정한 뒤에 부른다(정적 import 면 시험이 resolveDbPath 의 .env 읽기를 보지 못한다).
    const {
      applyDimensionsZeroCleanup,
      applyRuleRelationCleanup,
      buildDbResidueReport,
      initializeDatabase,
      openReadonlyDatabase,
      previewDimensionsZeroCleanup,
      previewRuleRelationCleanup,
    } = await import('@memento/core');
    // initializeDatabase 는 없는 DB 를 만든다. 경로를 잘못 적은 정리가 성공으로 끝나지 않게 한다.
    if (writes && !existsSync(dbPath)) throw new Error(`DB 파일이 없습니다: ${dbPath}`);
    if (writes) announceDbWrite(dbPath);
    db = writes ? await initializeDatabase(dbPath) : await openReadonlyDatabase(dbPath);
    if (subcommand === 'report') {
      const report = buildDbResidueReport(db);
      process.stdout.write(`${JSON.stringify({ ok: true, report }, null, 2)}\n`);
      return 0;
    }

    if (subcommand === 'cleanup-embeddings') {
      const preview = previewDimensionsZeroCleanup(db);
      if (!values.apply) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, mode: 'preview', ...preview }, null, 2)}\n`,
        );
        return 0;
      }
      const deleted = applyDimensionsZeroCleanup(db);
      process.stdout.write(
        `${JSON.stringify({ ok: true, mode: 'apply', deleted, preview_ids: preview.ids }, null, 2)}\n`,
      );
      return 0;
    }

    if (subcommand === 'cleanup-rule-relations') {
      const preview = previewRuleRelationCleanup(db);
      if (!values.apply) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, mode: 'preview', ...preview }, null, 2)}\n`,
        );
        return 0;
      }
      const deleted = applyRuleRelationCleanup(db);
      process.stdout.write(
        `${JSON.stringify({ ok: true, mode: 'apply', deleted, before: preview }, null, 2)}\n`,
      );
      return 0;
    }

    printHelp();
    return 1;
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
    return 1;
  } finally {
    db?.close();
  }
}

if (isMain(import.meta.url)) {
  main().then(code => {
    process.exitCode = code;
  });
}
