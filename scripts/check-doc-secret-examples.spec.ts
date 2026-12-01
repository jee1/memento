import { describe, expect, it } from 'vitest';
import { findLongSecretExamples, isScannedDoc } from './check-doc-secret-examples.js';

const long = 'a1'.repeat(16); // 32자
const short = long.slice(1); // 31자

describe('findLongSecretExamples', () => {
  it.each([
    ['JSON 문자열 안의 secret', `"MEMENTO_API_TOKENS": "[{\\"id\\":\\"local\\",\\"secret\\":\\"${long}\\"}]"`],
    ['JSON secret', `{ "id": "dev", "secret": "${long}" }`],
    ['따옴표 export', `export MEMENTO_API_KEY="${long}"`],
    ['따옴표 없는 export', `export MEMENTO_API_KEY=${long}`],
    ['주석 처리한 env', `# ADMIN_API_KEY=${long}`],
    ['YAML', `  ADMIN_API_KEY: ${long}`],
    ['JSON env 블록', `"MEMENTO_API_KEY": "${long}"`],
    ['compose 기본값', `  ADMIN_API_KEY: \${ADMIN_API_KEY:-${long}}`],
    ['따옴표 안 compose 기본값', `  ADMIN_API_KEY: "\${ADMIN_API_KEY:-${long}}"`],
    ['다른 변수의 기본값', `MEMENTO_API_KEY="\${OTHER:-${long}}"`],
    ['콜론 없는 기본값', `  - \${ADMIN_API_KEY-${long}}`],
    ['token secret 변수', `export MEMENTO_TOKEN_SECRET=${long}`],
    ['긴 자리표시', 'export MEMENTO_API_KEY="<command that reads a token from the store>"'],
  ])('32자 이상 고정 값을 잡는다: %s', (_name, line) => {
    expect(findLongSecretExamples(line)).toHaveLength(1);
  });

  it.each([
    ['31자', `export MEMENTO_API_KEY=${short}`],
    ['생성 명령', 'export ADMIN_API_KEY=$(openssl rand -hex 32)'],
    ['변수 참조', 'export MEMENTO_API_KEY="$MEMENTO_TOKEN_SECRET_FROM_A_LONG_NAME"'],
    ['compose 전달', '  ADMIN_API_KEY: ${ADMIN_API_KEY:-}'],
    ['셸로 끼워 넣은 JSON', `{"secret":"'"$(openssl rand -hex 32)"'"}`],
    ['글자를 붙인 생성 명령', 'MEMENTO_API_KEY="prefix-for-the-generated-key-$(openssl rand -hex 32)"'],
    ['설명 문장', '`ADMIN_API_KEY`: dashboard-login-key-description-that-is-long'],
  ])('고정 secret 이 아니면 넘긴다: %s', (_name, line) => {
    expect(findLongSecretExamples(line)).toEqual([]);
  });

  it('줄 번호를 알려 주고 값은 결과에 담지 않는다', () => {
    expect(findLongSecretExamples(`x\nADMIN_API_KEY=${long}`)).toEqual([
      { line: 2, key: 'ADMIN_API_KEY', length: 32 },
    ]);
  });
});

describe('isScannedDoc', () => {
  it('문서, 설치 안내, env.example, compose 를 본다', () => {
    for (const path of [
      'docs/guides/ko/a.md',
      'README.en.md',
      'packages/memento-assistant/README.md',
      'INSTALL.md',
      'env.example',
      'compose.yaml',
      'docker-compose.base.yml',
    ]) {
      expect(isScannedDoc(path)).toBe(true);
    }
    expect(isScannedDoc('packages/memento-core/src/a.spec.ts')).toBe(false);
  });
});
