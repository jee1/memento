/**
 * CLI·훅이 programmatic HTTP(/tools, /api/v1/agent, /mcp)에 보내는 키를 고르고, 서버의 거절을 안내한다.
 * ADMIN_API_KEY 폴백은 3.0 에서 지운다. 서버는 그 값이 MEMENTO_API_TOKENS 의 secret 일 때만 받는다 (#1241).
 */
export interface CliKeyPolicy {
  /** 빈 MEMENTO_API_KEY 도 지정한 것으로 보고 폴백하지 않는다 (status, demo, doctor). */
  blankBlocksFallback?: boolean;
  /** false 면 ADMIN_API_KEY 를 보지 않는다 (루프백이 아닌 endpoint). */
  allowAdminKey?: boolean;
  warn?: (line: string) => void;
}

const ADMIN_KEY_NOTICE =
  'Memento: ADMIN_API_KEY 로 접속하는 방식은 3.0 에서 없어집니다. 같은 값을 MEMENTO_API_KEY 에 넣으세요.\n';

export function resolveCliApiKey(
  env: NodeJS.ProcessEnv = process.env,
  policy: CliKeyPolicy = {},
): string | undefined {
  const own = env.MEMENTO_API_KEY?.trim();
  if (own) return own;
  if (policy.blankBlocksFallback && env.MEMENTO_API_KEY !== undefined) return undefined;
  if (policy.allowAdminKey === false) return undefined;
  const admin = env.ADMIN_API_KEY?.trim();
  if (!admin) return undefined;
  (policy.warn ?? ((line: string) => void process.stderr.write(line)))(ADMIN_KEY_NOTICE);
  return admin;
}

/** 터미널에 찍을 글에서 제어 문자(개행 포함)를 공백으로 바꾼다. */
export function stripControlChars(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}

/** 서버가 준 글은 출력 전에 한 줄로 만들고, 보낸 키를 가리고, 길이를 줄인다. */
export function cleanServerText(text: string, apiKey: string | undefined): string {
  const line = stripControlChars(text);
  return (apiKey ? line.split(apiKey).join('***') : line).slice(0, 200);
}

/** 401 은 키가 없거나 틀린 것이고, 403 은 키는 맞는데 토큰에 권한이 없는 것이다. */
export function authFailureHint(status: 401 | 403, apiKey: string | undefined): string {
  if (status === 403) {
    return '키는 확인됐지만 토큰의 scopes 나 agent_id, project_id 바인딩이 이 요청을 허용하지 않습니다.'
      + ' agent_id 나 project_id 를 묶은 토큰으로는 memento status, demo(project_id 는 doctor 도)를 쓸 수 없으니 묶지 않은 토큰을 쓰세요.';
  }
  return apiKey
    ? '보낸 API key 가 서버 MEMENTO_API_TOKENS 에 없습니다. MEMENTO_API_KEY(또는 --api-key) 값과 서버의 토큰 secret(32자 이상)을 확인하세요.'
    : 'API key 를 보내지 않았습니다. MEMENTO_API_KEY 에 서버 MEMENTO_API_TOKENS 의 토큰 secret 을 넣으세요.';
}
