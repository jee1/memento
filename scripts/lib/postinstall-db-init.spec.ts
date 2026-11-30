/**
 * #860, #1861 — postinstall DB init: published → bundled @memento/core (fail hard);
 * repository checkout → no DB init.
 */
import { describe, it, expect, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

vi.mock('node:child_process', () => ({ execSync: vi.fn() }));

const here = dirname(fileURLToPath(import.meta.url));

const STUB_CORE = `import { writeFileSync } from 'node:fs';
export async function initializeDatabase(dbPath) { writeFileSync(dbPath, ''); return {}; }
export function closeDatabase() {}
`;

function makeLayout({ checkout }: { checkout: boolean }) {
  const root = mkdtempSync(join(tmpdir(), checkout ? 'memento-mono-' : 'memento-pkg-'));
  const coreDist = join(root, 'dist', 'node_modules', '@memento', 'core', 'dist');
  mkdirSync(coreDist, { recursive: true });
  writeFileSync(join(coreDist, 'index.js'), STUB_CORE);
  if (checkout) {
    const initDir = join(root, 'packages', 'memento-core', 'src', 'infrastructure', 'database', 'sqlite');
    mkdirSync(initDir, { recursive: true });
    writeFileSync(join(initDir, 'init.ts'), '// stub');
  }
  return root;
}

describe('runPostinstallDbInit (#860)', () => {
  it('calls initializeDatabase then closeDatabase via injectable loader', async () => {
    const { runPostinstallDbInit } = await import('./postinstall-db-init.js');
    const closeDatabase = vi.fn();
    const initializeDatabase = vi.fn().mockResolvedValue({ id: 'db' });

    await runPostinstallDbInit({
      dbPath: ':memory:',
      loadCore: async () => ({ initializeDatabase, closeDatabase }),
    });

    expect(initializeDatabase).toHaveBeenCalledWith(':memory:');
    expect(closeDatabase).toHaveBeenCalledWith({ id: 'db' });
  });

  it('propagates initializeDatabase failures (no swallow)', async () => {
    const { runPostinstallDbInit } = await import('./postinstall-db-init.js');
    const closeDatabase = vi.fn();

    await expect(
      runPostinstallDbInit({
        loadCore: async () => ({
          initializeDatabase: async () => {
            throw new Error('init-failed');
          },
          closeDatabase,
        }),
      })
    ).rejects.toThrow('init-failed');

    expect(closeDatabase).not.toHaveBeenCalled();
  });

  it('leaves the DB untouched in a repository checkout (#1861)', async () => {
    const { runPostinstallDbInit, isMonorepoCheckout } = await import(
      './postinstall-db-init.js'
    );
    const root = makeLayout({ checkout: true });
    expect(isMonorepoCheckout(root)).toBe(true);
    const dbPath = join(root, 'memory.db');

    await runPostinstallDbInit({ projectRoot: root, dbPath });

    expect(existsSync(dbPath)).toBe(false);
    expect(execSync).not.toHaveBeenCalled();
  });

  it('creates the DB through the bundled core in a published layout', async () => {
    const { runPostinstallDbInit } = await import('./postinstall-db-init.js');
    const root = makeLayout({ checkout: false });
    const dbPath = join(root, 'memory.db');

    await runPostinstallDbInit({ projectRoot: root, dbPath });

    expect(existsSync(dbPath)).toBe(true);
  });

  it('uses @memento/core when packages/ source is absent (published layout)', async () => {
    const { runPostinstallDbInit, isMonorepoCheckout } = await import(
      './postinstall-db-init.js'
    );
    const root = mkdtempSync(join(tmpdir(), 'memento-pkg-'));
    expect(isMonorepoCheckout(root)).toBe(false);

    const closeDatabase = vi.fn();
    const initializeDatabase = vi.fn().mockResolvedValue({ id: 'db' });
    // loadCore forces published path even if cwd is a monorepo — also covers absent packages/
    await runPostinstallDbInit({
      projectRoot: root,
      loadCore: async () => ({ initializeDatabase, closeDatabase }),
    });
    expect(initializeDatabase).toHaveBeenCalled();
  });
});

describe('auto-setup.js postinstall DB path (#860)', () => {
  it('does not hardcode packages/ init.ts or npx tsx (helper owns the branch)', () => {
    const autoSetup = readFileSync(join(here, '..', 'auto-setup.js'), 'utf8');
    expect(autoSetup).not.toMatch(
      /packages\/memento-core\/src\/infrastructure\/database\/sqlite\/init\.ts/
    );
    expect(autoSetup).not.toMatch(/\bnpx\s+tsx\b/);
    expect(autoSetup).toMatch(/runPostinstallDbInit/);
  });
});
