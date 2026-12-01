import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SOURCE_ROOTS = ['memento-core/src', 'memento-server/src'];

/**
 * 서버 인증과 기동 판단에 쓰는 자격증명 env 는 resolveCredentialEnv(api-tokens.ts) 로만 읽는다.
 * 다른 자리가 날값을 읽으면 변수 이름이 값으로 들어간 설정을 다시 통과시킨다 (#1126).
 */
const KEY = String.raw`(?:ADMIN_API_KEY|MEMENTO_API_TOKENS)`;
const RAW_CREDENTIAL_READ = new RegExp(
  [
    String.raw`\benv\??\.${KEY}\b`,
    String.raw`\benv\??\.?\[\s*['"]${KEY}['"]\s*\]`,
    String.raw`\{[^}]*\b${KEY}\b[^}]*\}\s*=\s*(?:process\.)?env\b`,
    String.raw`\b(?:getRawEnvValue|resolveOptionalString|resolveString|resolveBoolean|resolveEnv)\([^)]*['"]${KEY}['"]`,
    String.raw`fallbackKeys\s*:\s*\[[^\]]*['"]${KEY}['"]`,
  ].join('|'),
);

/** CLI 가 서버로 보낼 키를 고르는 자리. 서버의 인증 판단이 아니다. */
const CLIENT_SIDE_READERS = new Set([
  'memento-server/src/server/server-info.ts',
  'memento-server/src/cli/agent-hook-command.ts',
  'memento-server/src/cli/cursor-hook.ts',
  'memento-server/src/cli/agent-ops.ts',
  'memento-server/src/ops-report-cli.ts',
]);

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === '__tests__' || entry.name === 'test' ? [] : listSourceFiles(full);
      }
      return /\.ts$/.test(entry.name) && !/\.(spec|test)\.ts$/.test(entry.name) ? [full] : [];
    }),
  );
  return nested.flat();
}

describe('자격증명 env 를 읽는 자리', () => {
  it('서버 코드는 ADMIN_API_KEY 와 MEMENTO_API_TOKENS 를 resolveCredentialEnv 밖에서 날값으로 읽지 않는다', async () => {
    const files = (await Promise.all(SOURCE_ROOTS.map((root) => listSourceFiles(path.join(packagesDir, root))))).flat();
    expect(files.length).toBeGreaterThan(100);

    const offenders: string[] = [];
    for (const file of files) {
      const relative = path.relative(packagesDir, file).split(path.sep).join('/');
      if (CLIENT_SIDE_READERS.has(relative)) continue;
      if (RAW_CREDENTIAL_READ.test(await readFile(file, 'utf8'))) offenders.push(relative);
    }

    expect(offenders).toEqual([]);
  });

  it('검사식은 날값 읽기를 잡는다', () => {
    expect(RAW_CREDENTIAL_READ.test("adminApiKey: resolveOptionalString('ADMIN_API_KEY'),")).toBe(true);
    expect(RAW_CREDENTIAL_READ.test('const key = process.env.ADMIN_API_KEY?.trim();')).toBe(true);
    expect(RAW_CREDENTIAL_READ.test("getRawEnvValue('MEMENTO_API_TOKENS')")).toBe(true);
    expect(RAW_CREDENTIAL_READ.test('return env.ADMIN_API_KEY?.trim();')).toBe(true);
    expect(RAW_CREDENTIAL_READ.test('const key = process.env?.MEMENTO_API_TOKENS;')).toBe(true);
    expect(RAW_CREDENTIAL_READ.test("process.env['ADMIN_API_KEY']")).toBe(true);
    expect(RAW_CREDENTIAL_READ.test('const { ADMIN_API_KEY } = process.env;')).toBe(true);
    expect(RAW_CREDENTIAL_READ.test("resolveOptionalString('X', { fallbackKeys: ['ADMIN_API_KEY'] })")).toBe(true);
    expect(RAW_CREDENTIAL_READ.test("resolveCredentialEnv('ADMIN_API_KEY')")).toBe(false);
    expect(RAW_CREDENTIAL_READ.test("logger.warn('ADMIN_API_KEY only signs in the dashboard')")).toBe(false);
  });
});
