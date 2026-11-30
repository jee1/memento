import { describe, expect, it } from 'vitest';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDirectRun } from './is-direct-run.js';

describe('isDirectRun (#1861, #1864)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memento-direct-run-'));
  const entry = join(dir, 'migrate.js');
  writeFileSync(entry, '');
  const entryUrl = pathToFileURL(entry).href;

  it('is true when argv[1] is the module file, whatever its extension', () => {
    expect(isDirectRun(entryUrl, entry)).toBe(true);
  });

  it('is true when argv[1] omits the .js extension, as node resolves it', () => {
    expect(isDirectRun(entryUrl, entry.replace(/\.js$/, ''))).toBe(true);
  });

  it('is true through a symlinked entry path', () => {
    const link = join(dir, 'linked-migrate.js');
    symlinkSync(entry, link);
    expect(isDirectRun(entryUrl, link)).toBe(true);
  });

  it('is false when another script is the entry', () => {
    const other = join(dir, 'server.js');
    writeFileSync(other, '');
    expect(isDirectRun(entryUrl, other)).toBe(false);
  });

  it('is false instead of throwing when argv[1] is not a file or is missing', () => {
    expect(isDirectRun(entryUrl, '-')).toBe(false);
    expect(isDirectRun(entryUrl, join(dir, 'missing.js'))).toBe(false);
    expect(isDirectRun(entryUrl, undefined)).toBe(false);
  });
});
