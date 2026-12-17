/**
 * CLI·훅이 programmatic HTTP(/tools, /api/v1/agent, /mcp)에 보내는 키와 거절 안내.
 * ADMIN_API_KEY 는 #1241 뒤 대시보드 로그인 전용이라 여기서 읽지 않는다.
 */
export function resolveCliApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.MEMENTO_API_KEY?.trim() || undefined;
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
