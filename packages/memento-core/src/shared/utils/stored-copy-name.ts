/** 첨부 복사본의 파일 이름 (#1937 spec 10.3). 보관 모듈과 도구 기록 검사가 같은 표를 쓴다. fs 를 쓰지 않는다 */

/** 보관하는 종류와 파일 확장자. 호출자의 파일 이름은 쓰지 않는다 */
export const STORED_COPY_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['application/pdf', 'pdf'],
  ['audio/wav', 'wav'],
  ['audio/flac', 'flac'],
  ['audio/ogg', 'ogg'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp4', 'm4a'],
]);

/** JSON 안에서는 역슬래시가 겹친다. 뜻이 같은 구분자는 하나로 본다 */
const SEPARATOR = String.raw`[/\\]+(?:\.[/\\]+)*`;

// eslint-disable-next-line security/detect-non-literal-regexp -- 위 표의 상수로만 만든다
const STORED_COPY_PATH = new RegExp(
  `[0-9a-f]{32}${SEPARATOR}([0-9a-f]{2})${SEPARATOR}\\1[0-9a-f]{62}\\.(?:${[...STORED_COPY_EXTENSIONS.values()].join('|')})(?![a-z0-9_])`,
  'i',
);

/** 글에 복사본의 경로 꼴(`<하위 폴더>/<sha256 앞 두 글자>/<sha256>.<확장자>`)이 있는가 */
export function namesStoredCopy(text: string): boolean {
  return STORED_COPY_PATH.test(text);
}
