// scripts/lib/cli-runtime.js 와 같은 규칙을 memento-server 의 빌드되는 운영 명령에서 쓴다 (#2091). 두 곳은 cli-parity 시험이 맞춘다.
import Database from 'better-sqlite3';
import { parse } from 'dotenv';
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs, type ParseArgsConfig } from 'node:util';

export type CliDatabase = Database.Database;

// node:util parseArgs 를 관대한 기본값으로 감싸고 원본 argv 도 함께 돌려준다.
export function parseArgs<T extends ParseArgsConfig = ParseArgsConfig>(
  config: T = {} as T,
): ReturnType<typeof nodeParseArgs<T>> & { args: string[] } {
  const args = [...(config.args ?? process.argv.slice(2))];
  return {
    ...nodeParseArgs({
      ...config,
      args,
      allowPositionals: config.allowPositionals ?? true,
      strict: config.strict ?? false,
    }),
    args,
  } as ReturnType<typeof nodeParseArgs<T>> & { args: string[] };
}

// 이 모듈이 직접 실행된 진입점인지 판별한다.
export function isMain(moduleUrl: string): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) return false;
  // Node 는 메인 모듈 URL 을 실제 경로로 만든다. 링크를 거친 경로로 불러도 맞도록 실제 경로끼리 비교한다.
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 실행한 진입점 경로와 이 모듈 경로만 푼다
    return realpathSync(resolve(entrypoint)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return resolve(entrypoint) === fileURLToPath(moduleUrl);
  }
}

// better-sqlite3 핸들을 연다.
export function openDb(filename: string = ':memory:', options?: Database.Options): Database.Database {
  return new Database(filename, options);
}

function resolveConfigPath(raw: string | undefined, defaultPath: string): string {
  const value = raw?.trim();
  if (!value) {
    return defaultPath;
  }
  if (value === '~') {
    return os.homedir();
  }
  const expanded = value.startsWith('~/') || value.startsWith('~\\')
    ? join(os.homedir(), value.slice(2))
    : value;
  return resolve(expanded);
}

// core 의 config() 와 같은 규칙: 현재 폴더의 .env 를 읽고, 테스트에서는 읽지 않는다.
function dotEnvDbPath(): string | undefined {
  if (process.env.NODE_ENV === 'test') return undefined;
  try {
    return parse(readFileSync('.env', 'utf8')).DB_PATH;
  } catch {
    return undefined;
  }
}

// 쓰기 명령이 여는 DB 를 먼저 알린다. stdout 의 JSON 은 건드리지 않는다.
export function announceDbWrite(dbPath: string): void {
  process.stderr.write(`DB (쓰기): ${dbPath}\n`);
}

// DB_PATH 해석의 단일 규칙: ~ 확장, 절대경로화, 미설정이면 ~/.memento/data/memory.db.
export function resolveDbPath(raw: string | undefined = process.env.DB_PATH ?? dotEnvDbPath()): string {
  return resolveConfigPath(raw, join(os.homedir(), '.memento', 'data', 'memory.db'));
}
