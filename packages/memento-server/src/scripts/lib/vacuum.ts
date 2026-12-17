/* eslint-disable security/detect-non-literal-fs-filename */
import { statSync } from 'node:fs';
import type { CliDatabase } from './cli.js';

/** FR-010: 잔재 정리가 VACUUM 보다 앞이어야 한다 — 아니면 감소량이 크게 과소 보고된다. */
export function vacuumAndMeasure(db: CliDatabase, dbPath: string): {
  before: number; after: number; reclaimed: number;
} {
  // -wal 을 본체로 접어 넣지 않으면 statSync 가 사이드카를 놓쳐 회수량이 어긋난다.
  db.pragma('wal_checkpoint(TRUNCATE)');
  const before = statSync(dbPath).size;
  db.exec('VACUUM');
  const after = statSync(dbPath).size;
  return { before, after, reclaimed: before - after };
}
