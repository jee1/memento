/**
 * bench-concurrent-recall 이 자식 프로세스로 띄운다. @memento/core 는 import 할 때 작업 디렉터리의 .env 를
 * 읽으므로, 부모가 임시 폴더를 cwd 로 주고 env 를 새로 만들어 넘긴 프로세스에서만 올린다.
 *
 *   concurrent-recall-seed.ts <db> <건수> <seed>
 */
import { renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { closeDatabase, initializeDatabase, MemoryEmbeddingService } from '@memento/core';
import { seedOneCorpusRow } from './benchmark-search-database.js';
import { generateMemories } from './concurrent-recall-corpus.js';
import { assertTempDbPath } from './concurrent-recall-stats.js';

const [dbArg, count, seed] = process.argv.slice(2);
// 직접 실행해도 임시 폴더 밖의 DB 는 덮어쓰지 않는다.
const dbPath = assertTempDbPath(dbArg!, homedir());
const partial = `${dbPath}.partial`;
// 중단된 시드가 남긴 파일에 이어 쓰지 않는다.
for (const suffix of ['', '-wal', '-shm']) rmSync(`${partial}${suffix}`, { force: true });
const db = await initializeDatabase(partial);
const embeddings = new MemoryEmbeddingService();
const memories = generateMemories(Number(count), Number(seed));

for (let start = 0; start < memories.length; start += 500) {
  db.exec('BEGIN');
  for (const memory of memories.slice(start, start + 500)) {
    await seedOneCorpusRow(db, embeddings, memory, 'minilm');
  }
  db.exec('COMMIT');
  process.stderr.write(`[seed] ${Math.min(start + 500, memories.length)}/${memories.length}\n`);
}
db.pragma('wal_checkpoint(TRUNCATE)');
closeDatabase(db);
// 끝까지 만든 DB 만 재사용되도록 마지막에 이름을 바꾼다.
renameSync(partial, dbPath);
process.exit(0);
