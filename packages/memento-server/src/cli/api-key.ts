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
  'Memento: ADMIN_API_KEY 로 접속하는 방식은 3.0 에서 없어집니다. 서버 MEMENTO_API_TOKENS 의 토큰 secret 을 MEMENTO_API_KEY 에 넣으세요.\n';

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
export function cleanServerText(text: string, apiKey: string | undefined, limit = 200): string {
  const line = stripControlChars(text);
  const masked = apiKey ? line.split(apiKey).join('***') : line;
  return masked.length > limit ? `${masked.slice(0, limit - 1)}…` : masked;
}

const FORBIDDEN_CAUSE =
  '키는 확인됐지만 토큰의 scopes 나 agent_id, project_id 바인딩이 이 요청을 허용하지 않습니다.';

/** Memento 의 거절 본문은 message 나 reason_code 가 문자열이다. 아니면 다른 프로그램이나 프록시의 답이다. */
export function isMementoRejection(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const { message, reason_code: reasonCode } = body as { message?: unknown; reason_code?: unknown };
  return typeof message === 'string' || typeof reasonCode === 'string';
}

export function foreignRejectionHint(status: 401 | 403, check: string): string {
  return `${status} 을 받았지만 Memento 서버의 응답 형식이 아닙니다. ${check}`;
}

/** 401 은 키가 없거나 틀린 것이고, 403 은 키는 맞는데 토큰에 권한이 없는 것이다. */
export function authFailureHint(
  status: 401 | 403,
  apiKey: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (status === 403) {
    return FORBIDDEN_CAUSE
      + ' agent_id 나 project_id 를 묶은 토큰으로는 memento status, demo(project_id 는 doctor 도)를 쓸 수 없으니 묶지 않은 토큰을 쓰세요.';
  }
  if (apiKey && !env.MEMENTO_API_KEY?.trim() && apiKey === env.ADMIN_API_KEY?.trim()) {
    return 'MEMENTO_API_KEY 가 없어 ADMIN_API_KEY 를 보냈지만 서버 MEMENTO_API_TOKENS 에 없는 값입니다. MEMENTO_API_KEY 에 토큰의 secret 을 넣으세요.';
  }
  return apiKey
    ? '보낸 API key 가 서버 MEMENTO_API_TOKENS 에 없습니다. MEMENTO_API_KEY(또는 --api-key) 값과 서버의 토큰 secret(32자 이상)을 확인하세요.'
    : 'API key 를 보내지 않았습니다. MEMENTO_API_KEY 에 서버 MEMENTO_API_TOKENS 의 토큰 secret 을 넣으세요.';
}

/** 훅의 거절 안내. 403 은 CLI 명령이 아니라 훅이 쓰는 설정을 말한다. */
export function hookAuthFailureHint(
  rejection: { readonly status: 401 | 403; readonly fromMemento: boolean; readonly recall?: boolean },
  apiKey: string | undefined,
): string {
  if (!rejection.fromMemento) {
    return foreignRejectionHint(rejection.status, 'Memento 서버가 켜져 있는지, server.json 의 port 를 확인하세요.');
  }
  if (rejection.status === 401) return authFailureHint(401, apiKey);
  // recall 은 owner, project 를 보내지 않아 env 를 바꿔도 낫지 않는다.
  if (rejection.recall) return `${FORBIDDEN_CAUSE} 지침 recall 에는 tools:read(또는 tools:invoke) scope 가 필요합니다.`;
  return `${FORBIDDEN_CAUSE} 토큰에 묶은 값이 있으면 MEMENTO_OWNER_ID, MEMENTO_PROJECT_ID 를 그 값과 맞추세요.`
    + ' project 만 묶은 토큰이면 MEMENTO_OWNER_ID 는 비우세요.';
}

export type HookRejection = Parameters<typeof hookAuthFailureHint>[0];

/** 인자 오류에 실을 이름. 값이 옵션 자리에 올 수 있어 옵션 모양일 때만 되읊는다. */
export function optionLabel(arg: string): string {
  const name = /^--[a-z][a-z-]*(?==|$)/.exec(arg)?.[0];
  if (!name) return '인자';
  return arg.includes('=') ? `${name} (\`=\` 형식은 지원하지 않습니다)` : name;
}
