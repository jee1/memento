import type Database from 'better-sqlite3';

/**
 * 이 호출 동안만 secure_delete 를 켜 지운 칸과 고쳐 쓴 행의 옛 칸을 0 으로 쓴다. 끝나면 연결 설정을 되돌린다.
 * 연결 기본값은 바꾸지 않는다(기능이 꺼진 설치의 동작을 바꾸지 않는다, wipe_memory PR 2010 결정).
 */
export function withSecureDelete<T>(db: Database.Database, fn: () => T): T {
  const previous = Number(db.pragma('secure_delete', { simple: true }));
  db.pragma('secure_delete = ON');
  try {
    return fn();
  } finally {
    // 2 는 FAST 다. 숫자 2 를 주면 ON 으로 읽혀 이름으로 되돌린다
    db.pragma(`secure_delete = ${previous === 2 ? 'FAST' : previous}`);
  }
}
