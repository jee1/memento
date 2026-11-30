/**
 * #1864 — `.env` 를 읽는 CLI 진입점은 core 진입점을 정적으로 import 하지 않는다.
 * core 는 import 때 process.env 로 설정을 굳힌다. 정적 import 가 있으면 loadEnv 보다 먼저 굳어
 * `--env-file`, `~/.memento/.env` 의 DB_PATH 가 무시된다.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dirname, '..');
const STATIC_VALUE_IMPORT_OF_CORE_ROOT = /^import\s+(?!type\b)[^;]*?from\s+'@memento\/core';/m;

describe('CLI entry points load core only after loadEnv (#1864)', () => {
  it.each(['cli.ts', 'telemetry-cli.ts'])('%s has no static value import of @memento/core', (file) => {
    expect(readFileSync(join(SRC, file), 'utf8')).not.toMatch(STATIC_VALUE_IMPORT_OF_CORE_ROOT);
  });
});
