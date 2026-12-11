/**
 * 들어오는 글을 NFC 로 맞춘다. 같은 글의 NFD 판(macOS 파일 이름, 일부 PDF 글, 자모로 쪼갠 한글, e 와 결합 부호로 쓴 é)은
 * 눈에는 같아도 FTS5 unicode61 에서 다른 토큰이 되고 내용 해시와 같은 글 판정이 갈린다.
 * NFKC 는 글자 자체를 바꾸므로(㈜, 전각 문자, 위첨자) 쓰지 않는다.
 */
export function toNfc(text: string): string {
  return text.normalize('NFC');
}

/**
 * 받은 바이트 그대로 두는 키. 파일을 여는 경로(Linux 에서 NFD 이름은 NFC 이름으로 안 열린다)와
 * 저장된 행과 같음(=)으로 맞추는 값이다. 같음 비교 값은 옛 행을 NFC 로 고쳐 쓰는 일과 함께 바꿔야
 * 옛 NFD 행이 필터에서 빠지지 않는다.
 */
const AS_GIVEN_KEYS = new Set([
  'path',
  'project_id',
  'owner_id',
  'agent_id',
  'session_id',
  'process_id',
  'key',
  'tags',
  'workflow_name',
  'skill_name',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** 도구 인자처럼 JSON 으로 온 값 안의 글을 NFC 로 맞춘다. AS_GIVEN_KEYS 의 값은 그대로 둔다 */
export function toNfcInput<T>(value: T): T {
  if (typeof value === 'string') return toNfc(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => toNfcInput(item)) as T;
  if (!isPlainObject(value)) return value;
  // fromEntries 는 자기 속성으로 만든다. JSON 의 "__proto__" 키를 대입하면 새 객체의 원형이 바뀐다
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, AS_GIVEN_KEYS.has(key) ? item : toNfcInput(item)]),
  ) as T;
}
