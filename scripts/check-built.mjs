// 빌드 안 한 저장소에서 node 가 모듈 없음 오류를 내는 대신, 먼저 빌드했는지 확인하고 안내한다 (#2091).
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

if (args.length === 0) {
  process.stderr.write('사용법: node scripts/check-built.mjs <경로>...\n');
  process.exit(2);
}

for (const relative of args) {
  const fullPath = resolve(repoRoot, relative);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- package.json 이 넘기는 저장소 안 경로다.
  if (!existsSync(fullPath)) {
    process.stderr.write(`빌드 결과가 없습니다: ${relative}\n`);
    process.stderr.write('먼저 npm run build 를 실행하세요.\n');
    process.exit(1);
  }
}
