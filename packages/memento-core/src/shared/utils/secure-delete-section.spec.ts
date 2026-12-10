import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withSecureDelete } from './secure-delete-section.js';

describe('withSecureDelete', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
  });
  afterEach(() => db.close());

  it('async 콜백은 타입 오류이고, 실행 때도 thenable 이면 설정을 되돌린 뒤 던진다', async () => {
    db.pragma('secure_delete = FAST');
    // @ts-expect-error Promise 를 돌려주는 콜백은 받지 않는다
    expect(() => withSecureDelete(db, async () => 1)).toThrow(TypeError);
    expect(() => withSecureDelete(db, () => ({ then: () => undefined }) as never)).toThrow(TypeError);
    expect(db.pragma('secure_delete', { simple: true })).toBe(2);
    expect(withSecureDelete(db, () => Number(db.pragma('secure_delete', { simple: true })))).toBe(1);
  });
});
