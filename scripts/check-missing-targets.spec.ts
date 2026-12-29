import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { checkMissingTargets } from './check-missing-targets.js';
import { listTreeFiles, readTreeFile } from './lib/source-scan.js';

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

describe('checkMissingTargets 형식이 다른 예', () => {
  it('타입 자리의 import, import = require, 패키지의 없는 하위 경로', () => {
    expect(rules({
      'a.ts': lines("type X = import('./gone.js').X;", "import y = require('./gone.cjs');", "import '@memento/core/gone.js';"),
      'packages/core/package.json': '{"name":"@memento/core"}',
    })).toEqual(['import-missing:a.ts:1', 'import-missing:a.ts:2', 'import-missing:a.ts:3']);
  });

  it('옵션이 붙은 실행과 저장소 맨 위 파일', () => {
    expect(rules({
      'package.json': lines('{"scripts": {', '"a": "node --import tsx scripts/gone.ts",', '"b": "node --no-warnings gone.mjs"', '}}'),
    })).toEqual(['package-script-missing:package.json:2', 'package-script-missing:package.json:3']);
  });

  it('workflow 의 한 줄 paths, paths-ignore, working-directory', () => {
    expect(rules({
      '.github/workflows/ci.yml': lines('on:', '  push:', "    paths: ['src/**', 'gone/**']", '    paths-ignore:', "      - 'old/**'", 'jobs:',
        '  - run: node x.mjs', '    working-directory: tools', '  - run: node y.mjs'),
      'src/a.ts': '',
      'tools/x.mjs': '',
    })).toEqual([3, 5, 9].map((line) => `workflow-path-missing:.github/workflows/ci.yml:${line}`));
  });

  it('여러 줄 COPY 와 배열 COPY', () => {
    expect(rules({
      Dockerfile: lines('FROM node', 'COPY --chown=a:b scripts/ \\', '  # 주석', '  gone/ \\', '  ./', 'COPY ["old dir/a.json", "./"]', 'COPY ["scripts/a.mjs", "./"]'),
      'scripts/a.mjs': '',
    })).toEqual(['docker-copy-missing:Dockerfile:2', 'docker-copy-missing:Dockerfile:6']);
  });

  it('DB 를 여는 mjs 명령과 확장자 없는 import', () => {
    expect(rules({
      Dockerfile: lines('FROM node', 'COPY scripts/ ./scripts/'),
      'package.json': '{"scripts": {"a": "node scripts/fix.mjs"}}',
      'scripts/fix.mjs': "import './lib/run';\ninitializeDatabase();",
      'scripts/lib/run.ts': lines("import { initializeDatabase } from '../../packages/core/src/db.js';", "import { type Db } from '../../packages/core/src/db.js';"),
      'packages/core/src/db.ts': '',
    })).toEqual(['image-file-not-shipped:scripts/lib/run.ts:1']);
  });
});

describe('checkMissingTargets 경계', () => {
  it('watch 와 값에 슬래시가 든 옵션 뒤의 없는 파일, 깨진 package.json 은 건너뛴다', () => {
    expect(rules({
      'fixtures/package.json': '{ broken',
      'package.json': lines('{"scripts": {', '"a": "tsx watch gone/a.ts",', '"b": "node -r dotenv/config gone/b.js",', '"c": "node --check gone/c.js x.js"', '}}'),
      'x.js': '',
    })).toEqual([2, 3, 4].map((line) => `package-script-missing:package.json:${line}`));
  });

  it('직접 실행하거나 복사하는 .js 는 같은 이름의 .ts 로 대신하지 않는다', () => {
    expect(rules({
      'package.json': '{"scripts": {"a": "node scripts/x.js", "b": "node packages/a/dist/i.js"}}',
      '.github/workflows/ci.yml': '  - run: node scripts/x.js',
      Dockerfile: lines('FROM n', 'COPY scripts/x.js ./', 'COPY --from=b /app/packages/a/dist/i.js ./'),
      'scripts/x.ts': 'openDb();',
      'packages/a/src/i.ts': '',
      'a.ts': "import './scripts/x.js';",
    })).toEqual(['package-script-missing:package.json:1', 'workflow-path-missing:.github/workflows/ci.yml:1', 'docker-copy-missing:Dockerfile:2']);
  });

  it('내용이 객체가 아니거나 값의 형식이 다른 package.json 이 있어도 나머지를 검사한다', () => {
    const others = { Dockerfile: 'FROM n', 'a.ts': "import './gone.js';" };
    for (const manifest of ['null', '[]', '"x"', '{"scripts": null}', '{"scripts": {"a": 1, "b": null}}', '{"name": 1, "files": "x", "main": 1, "bin": {"a": 1}}', '{"files": [1], "bin": null}']) {
      expect(rules({ ...others, 'package.json': manifest, 'packages/a/package.json': manifest })).toEqual(['import-missing:a.ts:1']);
    }
    expect(rules({ 'package.json': '{"scripts": {"a": 1, "b": "node gone.js"}}' })).toEqual(['package-script-missing:package.json:1']);
  });

  it('옵션이 많은 명령도 바로 끝난다', () => {
    const started = performance.now();
    rules({ 'package.json': JSON.stringify({ scripts: { a: `node${' --abc'.repeat(40)}` } }) });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('cd 로 옮긴 폴더에 있는 파일은 있다고 본다', () => {
    expect(rules({
      'package.json': '{"scripts": {"a": "cd tools && node x.mjs"}}',
      '.github/workflows/ci.yml': lines('jobs:', '  - run: |', '      cd tools', '      node x.mjs', '      node y.mjs'),
      'tools/x.mjs': '',
    })).toEqual(['workflow-path-missing:.github/workflows/ci.yml:5']);
  });

  it('index 없는 폴더 import', () => {
    expect(rules({ 'a.ts': "import './dir';", 'dir/x.ts': '' })).toEqual(['import-missing:a.ts:1']);
  });

  it('마지막 단계가 이어받은 단계의 COPY 만 이미지에 있다고 본다', () => {
    const files = {
      'package.json': lines('{"scripts": {', '"a": "tsx scripts/a.ts",', '"b": "tsx tools/b.ts"', '}}'),
      'scripts/a.ts': 'openDb();',
      'tools/b.ts': 'openDb();',
    };
    expect(rules({ ...files, Dockerfile: lines('FROM node AS base', 'COPY scripts/ ./', 'FROM node AS other', 'COPY tools/ ./', 'FROM base') }))
      .toEqual(['image-file-not-shipped:package.json:3']);
  });

  it('이미지에 안 넣은 dist 를 부르는 DB 명령', () => {
    const files = {
      'package.json': '{"scripts": {"a": "node packages/s/dist/x.js"}}',
      'packages/s/src/x.ts': "import './y.js';\nopenDb();",
      'packages/s/src/y.ts': '',
      'scripts/a.ts': '',
    };
    const copyScripts = lines('FROM node', 'COPY scripts/ ./scripts/');
    expect(rules({ ...files, Dockerfile: copyScripts })).toEqual(['image-file-not-shipped:package.json:1']);
    expect(rules({ ...files, Dockerfile: lines(copyScripts, 'COPY --from=b /app/packages/s/dist ./packages/s/dist') })).toEqual([]);
  });

  it('npm files 의 무늬와 제외, 확장자 없는 require, 값이 낀 문자열', () => {
    expect(rules({
      'package.json': '{"files": ["scripts/*.cjs", "!scripts/c.cjs"]}',
      'scripts/a.cjs': lines("require('./b');", "require('./c');", 'run(`npx tsx ${root}/packages/c/src/i.ts`);'),
      'scripts/b.cjs': '',
      'scripts/c.cjs': '',
      'packages/c/src/i.ts': '',
    })).toEqual(['npm-file-not-shipped:scripts/a.cjs:2', 'npm-file-not-shipped:scripts/a.cjs:3']);
  });
});

describe('checkMissingTargets 무늬와 복사 방식', () => {
  it('workflow 무늬는 점 파일과 0~1개 글자를 맞춘다', () => {
    expect(rules({
      '.github/workflows/ci.yml': lines("paths: ['docker/**', '**/*.yml', 'src/*.jsx?', 'src/*.tsx?']"),
      'docker/.env.example': '',
      'src/a.js': '',
    })).toEqual(['workflow-path-missing:.github/workflows/ci.yml:1']);
    expect(rules({ '.github/workflows/ci.yml': "paths: ['docker/**', '**/*.yml', 'src/*.jsx?']", 'docker/.env.example': '', 'src/a.js': '' })).toEqual([]);
  });

  it('폴더와 dist 무늬, 맨 앞 슬래시가 붙은 COPY', () => {
    expect(rules({
      Dockerfile: lines('FROM n', 'COPY packages/*/ ./', 'COPY --from=b /app/packages/*/dist ./', 'COPY tsconfig.?son /scripts ./', 'COPY gone/*/dist ./'),
      'packages/a/src/x.ts': '',
      'tsconfig.json': '',
      'scripts/a.ts': '',
    })).toEqual(['docker-copy-missing:Dockerfile:5']);
  });

  it('파일을 하나씩, 무늬로, 앞 단계의 /app 째로 복사한 이미지', () => {
    const files = {
      'package.json': '{"scripts": {"a": "tsx scripts/a.ts"}}',
      'scripts/a.ts': "import './b.js';\nopenDb();",
      'scripts/b.ts': '',
    };
    for (const Dockerfile of [
      lines('FROM n', 'COPY scripts/a.ts scripts/b.ts ./scripts/'),
      lines('FROM n', 'COPY scripts/*.ts ./scripts/'),
      lines('FROM n AS b', 'COPY . .', 'FROM n', 'COPY --from=b /app ./'),
    ]) expect(rules({ ...files, Dockerfile })).toEqual([]);
    expect(rules({ ...files, Dockerfile: lines('FROM n', 'COPY scripts/a.ts ./scripts/') })).toEqual(['image-file-not-shipped:scripts/a.ts:1']);
  });

  it('npm 이 늘 넣는 파일과 선언 파일만 있는 모듈', () => {
    expect(rules({
      'package.json': '{"files": ["scripts/a.js"], "main": "lib/i.js"}',
      'scripts/a.js': lines("import '../package.json';", "import '../lib/i.js';", "const here = '.';", "import './types.js';"),
      'scripts/index.js': '',
      'scripts/types.d.ts': '',
      'lib/i.js': '',
    })).toEqual(['npm-file-not-shipped:scripts/a.js:4']);
  });

  it('cd .. 가 있어도 다른 명령의 없는 파일을 잡고, ** 가 붙은 무늬는 하위 폴더까지 본다', () => {
    expect(rules({
      '.github/workflows/ci.yml': lines("paths: ['**.js']", '  - run: cd ..', '  - run: node scripts/gone.mjs'),
      'src/a.js': '',
    })).toEqual(['workflow-path-missing:.github/workflows/ci.yml:3']);
  });

  it('npm 으로 나가는 스크립트가 안 나가는 dist 를 가리킴', () => {
    const files = { 'scripts/a.js': "import '../packages/a/dist/i.js';", 'packages/a/src/i.ts': '' };
    expect(rules({ ...files, 'package.json': '{"files": ["scripts/a.js"]}' })).toEqual(['npm-file-not-shipped:scripts/a.js:1']);
    expect(rules({ ...files, 'package.json': '{"files": ["scripts/a.js", "packages/a/dist"]}' })).toEqual([]);
  });

  it('ADD, 패키지 안 node_modules, ./ 전체 복사, 번호로 적은 단계', () => {
    expect(rules({ Dockerfile: lines('FROM n', 'ADD gone/ ./', 'ADD https://a.b/c.tgz ./', 'COPY --from=b /app/packages/a/node_modules ./x') }))
      .toEqual(['docker-copy-missing:Dockerfile:2']);
    const files = { 'package.json': '{"scripts": {"a": "tsx scripts/a.ts"}}', 'scripts/a.ts': 'openDb();' };
    expect(rules({ ...files, Dockerfile: lines('FROM n', 'COPY ./ ./') })).toEqual([]);
    expect(rules({ ...files, Dockerfile: lines('FROM n', 'COPY . .', 'FROM n', 'COPY --from=0 /app ./') })).toEqual([]);
  });

  it('따옴표로 감싼 파일과 scripts 안의 줄 번호', () => {
    expect(rules({
      'package.json': lines('{"version": "1",', '"scripts": {', '"version": "node \\"scripts/gone.js\\""', '}}'),
    })).toEqual(['package-script-missing:package.json:3']);
  });
});

describe('checkMissingTargets 일부러 둔 곳', () => {
  const image = {
    Dockerfile: lines('FROM node', 'COPY scripts/ ./scripts/'),
    'scripts/fix.ts': "import { openDb } from '../packages/core/src/db.js';",
    'packages/core/src/db.ts': '',
  };

  it('소스를 먼저 빌드하는 명령은 이미지에서 쓰는 명령이 아니다', () => {
    expect(rules({ ...image, 'package.json': '{"scripts": {"a": "npm run build -w core && tsx scripts/fix.ts"}}' })).toEqual([]);
  });

  it('이름이 build 로 시작할 뿐인 다른 명령은 빌드로 치지 않는다', () => {
    for (const first of ['build:docs', 'build-info', 'build.docs', 'build:packages:docs']) {
      expect(rules({ ...image, 'package.json': `{"scripts": {"a": "npm run ${first} && tsx scripts/fix.ts"}}` })).toEqual(['image-file-not-shipped:scripts/fix.ts:1']);
    }
    for (const first of ['build &&', 'build:packages &&', 'build;']) {
      expect(rules({ ...image, 'package.json': `{"scripts": {"a": "npm run ${first} tsx scripts/fix.ts"}}` })).toEqual([]);
    }
  });

  it('같은 파일을 빌드 없이 부르는 명령이 하나라도 있으면 잡는다', () => {
    expect(rules({ ...image, 'package.json': '{"scripts": {"a": "npm run build && tsx scripts/fix.ts", "b": "tsx scripts/fix.ts && npm run build"}}' }))
      .toEqual(['image-file-not-shipped:scripts/fix.ts:1']);
  });

  it('체크아웃 표식 한 줄만 빼고, 같은 파일의 다른 줄은 잡는다', () => {
    const init = 'packages/memento-core/src/infrastructure/database/sqlite/init.ts';
    expect(rules({
      'package.json': '{"files": ["scripts/lib/"]}',
      'scripts/lib/postinstall-db-init.js': lines('const MARK =', `  '${init}';`, `run('npx tsx ${init}');`),
      [init]: '',
    })).toEqual(['npm-file-not-shipped:scripts/lib/postinstall-db-init.js:3']);
  });
});

describe('checkMissingTargets 안 잡는 예', () => {
  it('확장자를 바꾼 import, 폴더의 index, 소스가 있는 dist, 외부 패키지', () => {
    expect(rules({
      'a.ts': lines("import './b.js';", "import './dir';", "import './packages/core/dist/index.js';", "import 'vitest';", "import '@memento/core/sub.js';"),
      'b.ts': '',
      'dir/index.ts': '',
      'packages/core/src/index.ts': '',
      'packages/core/src/sub.ts': '',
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
      'tools/lint.ts': "import { parseArgs } from '../scripts/lib/cli.js';",
      'scripts/lib/cli.ts': "export { openDb } from './cli-runtime.js';",
      'scripts/lib/cli-runtime.ts': '',
      'packages/core/package.json': '{"scripts": {"b": "node tools/x.mjs"}}',
      'packages/core/tools/x.mjs': '',
    })).toEqual([]);
  });
});

describe('이 저장소', () => {
  it('relation-engine.yml 의 paths 필터와 실행 파일이 없는 파일을 가리키지 않는다', () => {
    const workflow = '.github/workflows/relation-engine.yml';
    const root = fileURLToPath(new URL('..', import.meta.url));
    const paths = listTreeFiles(root);
    const read = (path: string): string => readTreeFile(root, path);
    const missing = (reader: (path: string) => string) => checkMissingTargets({ paths, read: reader })
      .filter((f) => f.rule === 'workflow-path-missing' && f.file === workflow);
    // 검사가 이 파일을 읽지 못해 0건이 되는 일을 막는다: 없는 경로를 하나 끼우면 잡혀야 한다.
    const broken = read(workflow).replace("      - 'tests/fixtures/", "      - 'no-such-dir/");
    expect(broken).not.toEqual(read(workflow));
    expect(missing((path) => (path === workflow ? broken : read(path)))).not.toEqual([]);
    expect(missing(read)).toEqual([]);
  });
});
