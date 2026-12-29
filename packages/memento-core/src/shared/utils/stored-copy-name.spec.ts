import { describe, expect, it } from 'vitest';
import { opensInboxFile } from './attachment-egress.js';
import { namesStoredCopy, STORED_COPY_EXTENSIONS } from './stored-copy-name.js';

const FOLDER = '0123456789abcdef'.repeat(2);
const SHA = 'ab'.repeat(32);
const at = (sep: string, sha = SHA, ext = 'png', shard = sha.slice(0, 2)) => `${sep}data${sep}${FOLDER}${sep}${shard}${sep}${sha}.${ext}`;

describe('복사본의 파일 이름 (#1937)', () => {
  it('보관하는 모든 확장자의 경로 꼴을 알아본다. 어느 폴더 아래든 같다', () => {
    for (const ext of STORED_COPY_EXTENSIONS.values()) {
      expect(namesStoredCopy(at('/', SHA, ext)), ext).toBe(true);
      expect(opensInboxFile(JSON.stringify({ file_path: at('/', SHA, ext) })), ext).toBe(true);
    }
  });

  it('역슬래시 경로와 JSON 으로 겹친 글도 같은 꼴로 본다', () => {
    const windows = { file_path: `C:${at('\\')}` };
    expect(opensInboxFile(JSON.stringify(windows))).toBe(true);
    expect(opensInboxFile(JSON.stringify({ input: JSON.stringify(windows) }))).toBe(true);
    expect(opensInboxFile(JSON.stringify({ command: `cat "${at('/').toUpperCase()}"를 읽고` }))).toBe(true);
  });

  it('같은 파일을 가리키는 다른 표기도 같은 꼴로 본다', () => {
    for (const sep of ['//', '/./', '/././/', '\\.\\']) {
      expect(namesStoredCopy(at(sep)), sep).toBe(true);
      expect(namesStoredCopy(JSON.stringify(JSON.stringify(at(sep)))), sep).toBe(true);
    }
  });

  it('구분자가 길게 이어진 글도 바로 끝난다', () => {
    const long = '/'.repeat(100_000);
    const started = performance.now();
    for (const text of [`${FOLDER}${long}`, `${FOLDER}/ab${long}x`, `${FOLDER}${'/.'.repeat(50_000)}`, `${FOLDER}/ab/`.repeat(5_000)]) {
      expect(namesStoredCopy(text)).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('두 글자가 이름과 다르거나, 확장자가 없거나 다르거나, 길이가 다르면 아니다', () => {
    const others = [at('/', SHA, 'png', 'cd'), at('/', SHA, 'txt'), at('/', SHA, 'pngx'), at('/', SHA.slice(2)), at('/').slice(0, -4), `/data/ab/${SHA}.png`, `sha256 ${SHA}`, `/repo/.git/objects/ab/${SHA}`];
    expect(others.filter(namesStoredCopy)).toEqual([]);
  });
});
