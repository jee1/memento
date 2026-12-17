#!/usr/bin/env node
/* eslint-disable security/detect-non-literal-fs-filename -- 운영자가 정한 DB 경로만 본다 */
import { existsSync } from 'node:fs';
import { announceDbWrite, openDb, isMain, resolveDbPath } from './lib/cli.js';
import { vacuumAndMeasure } from './lib/vacuum.js';

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      '사용법: npm run db:vacuum   DB 를 VACUUM 하고 줄어든 크기를 JSON 으로 낸다(쓰기)\n' +
      '쓰기 전에 같은 DB 를 쓰는 서버를 멈추고 백업한다.\n',
    );
    return 0;
  }
  const dbPath = resolveDbPath();
  // 경로를 잘못 적으면 빈 DB 를 만들고 성공으로 끝나지 않게 한다.
  if (!existsSync(dbPath)) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: `DB 파일이 없습니다: ${dbPath}` })}\n`);
    return 1;
  }
  announceDbWrite(dbPath);
  const db = openDb(dbPath);
  try {
    const result = vacuumAndMeasure(db, dbPath);
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
    return 1;
  } finally {
    db.close();
  }
}

if (isMain(import.meta.url)) {
  main().then(code => {
    process.exitCode = code;
  });
}
