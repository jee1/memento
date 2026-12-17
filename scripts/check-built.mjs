// 빌드 안 한 저장소에서 node 가 모듈 없음 오류를 내는 대신 먼저 빌드하라고 알리고,
// 소스보다 오래된 빌드가 옛 동작을 조용히 내지 않게 경고한다 (#2091). 이미지에는 src 가 없어 경고가 나지 않는다.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILT_PACKAGES = ['memento-agent-integration', 'memento-core', 'memento-server'];
const args = process.argv.slice(2);

if (args.length === 0) {
  process.stderr.write('사용법: node scripts/check-built.mjs <경로>...\n');
  process.exit(2);
}

for (const relative of args) {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- package.json 이 넘기는 저장소 안 경로다.
  if (!existsSync(resolve(repoRoot, relative))) {
    process.stderr.write(`빌드 결과가 없습니다: ${relative}\n`);
    process.stderr.write('먼저 npm run build 를 실행하세요.\n');
    process.exit(1);
  }
}

/** 디렉터리 아래 파일의 가장 새 수정 시각. 시험 파일은 빌드에 들지 않아 뺀다. */
function newestMtime(dir) {
  let newest = 0;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- 저장소 안 패키지 폴더다.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name.endsWith('.spec.ts')) continue;
    const path = join(dir, entry.name);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 저장소 안 패키지 폴더다.
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs);
  }
  return newest;
}

for (const name of BUILT_PACKAGES) {
  const src = join(repoRoot, 'packages', name, 'src');
  const dist = join(repoRoot, 'packages', name, 'dist');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- 저장소 안 패키지 폴더다.
  if (!existsSync(src) || !existsSync(dist)) continue;
  if (newestMtime(src) > newestMtime(dist)) {
    process.stderr.write(`packages/${name} 의 빌드가 소스보다 오래됐습니다. 옛 동작이 나올 수 있으니 npm run build 를 실행하세요.\n`);
  }
}
