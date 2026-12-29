import { describe, expect, it } from 'vitest';
import { checkMissingTargets } from './check-missing-targets.js';

function rules(files: Record<string, string>): string[] {
  return checkMissingTargets({ paths: Object.keys(files), read: (path) => files[path] ?? '' }).map((f) => `${f.rule}:${f.file}:${f.line}`);
}
const lines = (...rows: string[]): string => rows.join('\n');

describe('checkMissingTargets 잡는 예', () => {
  it('없는 상대 경로와 없는 workspace 패키지', () => {
    expect(rules({
      'a.ts': lines("import { x } from './gone.js';", "const y = await import('@memento/corex/y.js');"),
      'packages/core/package.json': '{"name":"@memento/core"}',
    })).toEqual(['import-missing:a.ts:1', 'import-missing:a.ts:2']);
  });

  it('package.json scripts 와 workflow 가 부르는 없는 파일', () => {
    expect(rules({
      'package.json': lines('{"scripts": {', '"one": "tsx scripts/gone.ts --fix"', '}}'),
      '.github/workflows/ci.yml': lines('on:', '  push:', '    paths:', "      - 'src/old/**'", "      - '*.json'", 'jobs:', '  - run: node scripts/gone.mjs'),
    })).toEqual(['package-script-missing:package.json:2', 'workflow-path-missing:.github/workflows/ci.yml:4', 'workflow-path-missing:.github/workflows/ci.yml:7']);
  });

  it('Dockerfile 이 복사하는 없는 폴더와 소스 없는 dist', () => {
    expect(rules({
      Dockerfile: lines('FROM node AS b', 'COPY old/ ./old/', 'FROM node', 'COPY --from=b /app/packages/gone/dist ./dist'),
      'packages/core/src/index.ts': '',
    })).toEqual(['docker-copy-missing:Dockerfile:2', 'docker-copy-missing:Dockerfile:4']);
  });

  it('npm 으로 나가는 스크립트가 안 나가는 소스를 가리킴', () => {
    expect(rules({
      'package.json': '{"files": ["scripts/setup.js"]}',
      'scripts/setup.js': "run('npx tsx packages/core/src/init.ts');",
      'packages/core/src/init.ts': '',
    })).toEqual(['npm-file-not-shipped:scripts/setup.js:1']);
  });

  it('DB 를 여는 명령이 이미지에 없는 소스를 가리킴', () => {
    expect(rules({
      Dockerfile: lines('FROM node', 'COPY scripts/ ./scripts/'),
      'package.json': lines('{"scripts": {', '"a": "tsx scripts/fix.ts",', '"b": "tsx packages/core/src/cli.ts"', '}}'),
      'scripts/fix.ts': lines("import { openDb } from '../packages/core/src/db.js';", 'openDb();'),
      'packages/core/src/cli.ts': 'openDb();',
      'packages/core/src/db.ts': '',
    })).toEqual(['image-file-not-shipped:scripts/fix.ts:1', 'image-file-not-shipped:package.json:3']);
  });

  it('DB 를 여는 명령이 한 단계 건너 이미지에 없는 소스를 가리킴', () => {
    expect(rules({
      Dockerfile: lines('FROM node', 'COPY scripts/ ./scripts/'),
      'package.json': '{"scripts": {"a": "tsx scripts/fix.ts"}}',
      'scripts/fix.ts': "import './lib/run.js';\nopenDb();",
      'scripts/lib/run.ts': lines("import type { Db } from '../../packages/core/src/db.js';", "import { open } from '../../packages/core/src/db.js';", "import '../fix.js';"),
      'packages/core/src/db.ts': '',
    })).toEqual(['image-file-not-shipped:scripts/lib/run.ts:2']);
  });
});

describe('checkMissingTargets 안 잡는 예', () => {
  it('확장자를 바꾼 import, 폴더의 index, 소스가 있는 dist, 외부 패키지', () => {
    expect(rules({
      'a.ts': lines("import './b.js';", "import './dir';", "import './packages/core/dist/index.js';", "import 'vitest';", "import '@memento/core/sub.js';"),
      'b.ts': '',
      'dir/index.ts': '',
      'packages/core/src/index.ts': '',
      'packages/core/package.json': '{"name":"@memento/core"}',
    })).toEqual([]);
  });

  it('맞는 파일이 있는 paths 와 실행 파일, 빼는 무늬', () => {
    expect(rules({
      '.github/workflows/ci.yml': lines('on:', '  push:', '    paths:', "      - 'src/**/*.ts'", "      - '!docs/**'", 'jobs:', '  - run: node scripts/a.mjs'),
      'scripts/a.mjs': '',
      'src/x/y.ts': '',
    })).toEqual([]);
  });

  it('패키지 폴더 기준의 scripts, 이미지에 다 든 명령, DB 를 안 여는 개발 명령', () => {
    expect(rules({
      Dockerfile: lines('FROM node', 'COPY scripts/ ./scripts/'),
      'package.json': '{"scripts": {"a": "tsx scripts/fix.ts", "lint": "tsx tools/lint.ts"}}',
      'scripts/fix.ts': "import './lib.js';\nopenDb();",
      'scripts/lib.ts': '',
      'tools/lint.ts': '',
      'packages/core/package.json': '{"scripts": {"b": "node tools/x.mjs"}}',
      'packages/core/tools/x.mjs': '',
    })).toEqual([]);
  });
});
