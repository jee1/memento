#!/usr/bin/env node
import { announceDbWrite, openDb, isMain, resolveDbPath } from './lib/cli.js';
import { vacuumAndMeasure } from './lib/vacuum.js';

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      '사용법: npm run db:vacuum   DB 를 VACUUM 하고 줄어든 크기를 JSON 으로 낸다(쓰기)\n' +
      '쓰기 전에 같은 DB 를 쓰는 서버를 멈추고 백업한다.\n',
    );
    return 0;
  }
  const dbPath = resolveDbPath();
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
