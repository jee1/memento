import type Database from 'better-sqlite3';

/** Promise 를 돌려주는 콜백은 타입에서 막는다. await 전에 구간이 끝나 그 뒤 쓰기가 구간 밖에서 돈다 */
type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * 이 호출 동안만 secure_delete 를 켜 지운 칸과 고쳐 쓴 행의 옛 칸을 0 으로 쓴다. 끝나면 연결 설정을 되돌린다.
 * 연결 기본값은 바꾸지 않는다(기능이 꺼진 설치의 동작을 바꾸지 않는다, wipe_memory PR 2010 결정).
 * 콜백은 동기여야 한다. thenable 이 돌아오면 설정을 되돌린 뒤 던진다.
 */
export function withSecureDelete<T>(db: Database.Database, fn: () => SyncResult<T>): SyncResult<T> {
  const previous = Number(db.pragma('secure_delete', { simple: true }));
  db.pragma('secure_delete = ON');
  let result: SyncResult<T>;
  try {
    result = fn();
  } finally {
    // 2 는 FAST 다. 숫자 2 를 주면 ON 으로 읽혀 이름으로 되돌린다
    db.pragma(`secure_delete = ${previous === 2 ? 'FAST' : previous}`);
  }
  if (typeof (result as { then?: unknown } | null)?.then === 'function') {
    throw new TypeError('withSecureDelete 는 동기 콜백만 받는다(비동기 쓰기는 구간 밖에서 돈다)');
  }
  return result;
}
