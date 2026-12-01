import { ENV_VAR_NAME_PATTERN, MIN_API_TOKEN_SECRET_LENGTH } from '../config/api-tokens.js';

/**
 * 바인드 정책 위반으로 HTTP 서버를 시작할 수 없을 때 throw되는 오류.
 * 라이브러리/테스트 호출자는 `instanceof MementoHttpSecurityStartupError` 또는 `err.code`로 구분할 수 있다.
 */
export class MementoHttpSecurityStartupError extends Error {
  readonly code = 'MEMENTO_HTTP_SECURITY_STARTUP' as const;

  constructor(message: string) {
    super(message);
    this.name = 'MementoHttpSecurityStartupError';
  }
}

/**
 * RFC 1122 §3.2.1.3: IPv4 루프백 블록 127.0.0.0/8 (127.0.0.1, 127.0.1.1 등).
 */
function isIpv4Loopback127Block(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  const octets = parts.map((p) => parseInt(p, 10));
  if (octets.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return false;
  }
  return octets[0] === 127;
}

/**
 * IPv4-mapped IPv6 (::ffff:127.x.x.x) — 루프백으로 간주.
 */
function isIpv4MappedLoopback(host: string): boolean {
  const prefix = '::ffff:';
  if (!host.startsWith(prefix)) {
    return false;
  }
  const v4 = host.slice(prefix.length);
  return isIpv4Loopback127Block(v4);
}

/**
 * HTTP 리슨 주소가 루프백 전용인지(원격에서 도달하기 어려운지) 판별.
 * - IPv4: 127.0.0.0/8 전체 (RFC 1122)
 * - IPv6: ::1 및 [::1]
 * - 호스트명: localhost
 * - IPv4-mapped: ::ffff:127.x.x.x
 * 0.0.0.0, :: 및 그 외 명시 IP는 원격 도달 가능으로 간주한다.
 */
/**
 * Node `server.listen(port, host)` 에 넘길 호스트 문자열.
 * URL/문서에서 쓰는 대괄호 IPv6 표기(`[::1]`)는 Node가 해석하지 못하므로 `::1` 로 벗긴다.
 */
export function canonicalizeHttpBindHostForListen(host: string): string {
  const t = host.trim();
  if (t.length >= 2 && t.startsWith('[') && t.endsWith(']')) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * 로그·브라우저용 `http://host:port` 의 host 부분. IPv6 리터럴은 대괄호를 포함한다.
 */
export function formatHttpBindHostForUrl(host: string): string {
  const inner = canonicalizeHttpBindHostForListen(host);
  if (inner.includes(':')) {
    return `[${inner}]`;
  }
  return inner;
}

export function isHttpBindHostRemotelyReachable(host: string): boolean {
  const raw = host.trim().toLowerCase();
  const h = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (h === 'localhost' || h === '::1') {
    return false;
  }
  if (isIpv4Loopback127Block(h) || isIpv4MappedLoopback(h)) {
    return false;
  }
  return true;
}

type AdminKeyWeakness = 'short' | 'env-var-name';

const ADMIN_KEY_WEAKNESS_TEXT: Record<AdminKeyWeakness, string> = {
  short: `${MIN_API_TOKEN_SECRET_LENGTH}자보다 짧다`,
  'env-var-name': '비밀 값이 아니라 환경 변수 이름 모양이다',
};

const ADMIN_KEY_REPLACE_HINT = `${MIN_API_TOKEN_SECRET_LENGTH}자 이상 임의 값으로 바꾸세요(예: openssl rand -hex 32).`;

/** 대시보드 로그인 키가 추측하기 쉬운지. 이름 모양은 변수 이름이 값 자리에 들어간 설정이다 (#1126). */
function adminKeyWeakness(adminApiKey: string | undefined): AdminKeyWeakness | null {
  const key = adminApiKey?.trim();
  if (!key) return null;
  if (ENV_VAR_NAME_PATTERN.test(key)) return 'env-var-name';
  if (key.length < MIN_API_TOKEN_SECRET_LENGTH) return 'short';
  return null;
}

type MementoHttpSecurityStartupDecision = {
  /** 있으면 HTTP 서버를 시작하지 않는다. */
  violation: string | null;
  warnings: string[];
};

/**
 * HTTP 기동 보안 판단. 약한 대시보드 키는 루프백에서 경고, 밖으로 여는 바인드에서는 토큰이나
 * insecure 허용이 있어도 거부한다(대시보드 로그인이 그 키로 열린다). 문구에 키 값은 넣지 않는다.
 */
export function evaluateMementoHttpSecurityStartup(config: {
  httpListenHost: string;
  adminApiKey: string | undefined;
  apiTokens: readonly unknown[];
  allowInsecureHttpAdmin: boolean;
}): MementoHttpSecurityStartupDecision {
  const remote = isHttpBindHostRemotelyReachable(config.httpListenHost);
  const weakness = adminKeyWeakness(config.adminApiKey);
  if (weakness) {
    const problem = `ADMIN_API_KEY 가 ${ADMIN_KEY_WEAKNESS_TEXT[weakness]}.`;
    return remote
      ? {
          violation: `${problem} 루프백이 아닌 주소에서는 대시보드 로그인이 이 키로 열리므로 HTTP 서버를 시작하지 않습니다. ${ADMIN_KEY_REPLACE_HINT}`,
          warnings: [],
        }
      : {
          violation: null,
          warnings: [`${problem} 루프백 바인드라 기동하지만 밖으로 열면 기동이 막힙니다. ${ADMIN_KEY_REPLACE_HINT}`],
        };
  }
  if (!remote || config.adminApiKey?.trim() || config.apiTokens.length > 0 || config.allowInsecureHttpAdmin) {
    return { violation: null, warnings: [] };
  }
  return {
    violation:
      'HTTP 서버가 루프백이 아닌 주소에 바인딩되어 있는데 programmatic API 토큰이 없습니다. ' +
      '관리·API·품질 경로 무인증 노출을 막으려면 MEMENTO_API_TOKENS 또는 ADMIN_API_KEY를 설정하거나, ' +
      '로컬 전용으로 루프백 주소(예: 127.0.0.1, ::1)를 MEMENTO_HTTP_BIND_HOST에 두세요. ' +
      '개발 전용 위험 허용은 MEMENTO_ALLOW_INSECURE_HTTP_ADMIN=true (문서 필독).',
    warnings: [],
  };
}
