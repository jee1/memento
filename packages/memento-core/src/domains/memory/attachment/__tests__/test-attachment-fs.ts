import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface Sandbox {
  base: string;
  inbox: string;
  outside: string;
  cleanup(): void;
}

/** 시험마다 새 임시 폴더: base/inbox(받는 폴더), base/outside(밖). 실제 fs 를 쓴다. */
export function createSandbox(): Sandbox {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'memento-attach-')));
  const inbox = path.join(base, 'inbox');
  const outside = path.join(base, 'outside');
  mkdirSync(inbox);
  mkdirSync(outside);
  return {
    base,
    inbox,
    outside,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

export function put(file: string, content: string | Buffer = 'hello'): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
