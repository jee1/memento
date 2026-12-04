import { expandHomeDirPath, mementoConfig } from '../../../shared/config/index.js';

/** 서버가 지금 쓰는 DB 경로. stdio 서버의 currentDbPath() 와 같은 규칙이다. */
export function currentDbPath(): string {
  return expandHomeDirPath(process.env.DB_PATH ?? mementoConfig.dbPath);
}

/** 폴더가 없는 DB 지정(:memory:, file: URI). 임시 폴더와 받는 폴더 검사에서 건너뛴다. */
export function isSpecialDbPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.toLowerCase().startsWith('file:');
}
