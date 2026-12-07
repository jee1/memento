/** 서버 표시 경계의 두 줄(첨부 조회, 부분 대체)이 같이 쓰는 막는 모양 */
const SERVER_NOTE_GUARD = /^[\p{P}\p{S}]*\p{Nd}+번기억(?:첨부\p{Nd}+|은일부값이바뀜)/u;

/**
 * 서버가 기억 본문과 주입 서버 표시에 만드는 줄 머리 (#1937 spec 4.3, 9.2). 줄을 만드는 쪽과 남이 쓴 글에서 가짜 머리 줄을 막는 쪽이
 * 이 표 하나를 쓴다. 새 줄 머리는 여기에 render 와 guard 를 함께 더한다. guard 는 visibleForm(보이지 않는 글자와 공백을 지운 꼴)에 맞춘다.
 * 숫자는 \p{Nd} 로 보아 다른 문자의 숫자로 바꿔 쓴 위조도 막는다.
 */
export const SERVER_LINE_HEADS = {
  attachmentBlock: {
    render: (index: number, kindLabel: string) => `[첨부 ${index}: ${kindLabel}, 원본은 받는 폴더에]`,
    guard: /^\[첨부\p{Nd}/u,
  },
  callerDescription: { render: () => '호출자 설명:', guard: /^호출자설명:/u },
  ocrText: { render: (converter: string) => `글자 인식(${converter}):`, guard: /^글자인식\(/u },
  pdfText: { render: (converter: string) => `글 추출(${converter}):`, guard: /^글추출\(/u },
  /** 「원본」 뒤 12자 안에 16자 이상 16진수가 오면 본다. 라틴 sha256 을 닮은 글자로 바꾸거나 쌍점을 닮은 글자로 바꾼 위조도 막는다 */
  sha256: { render: (hex: string) => `원본 sha256: ${hex}`, guard: /^원본.{1,12}?[0-9a-f]{16}/iu },
  truncated: { render: () => '(이하 생략)', guard: /^\(이하생략\)/u },
  emptyPages: { render: (count: number) => `(글 층 없는 쪽 ${count}개는 빠짐)`, guard: /^\(글층없는쪽/u },
  /** 서버 표시 경계 안의 줄 (position 은 주입 본문의 기억 번호). 앞에 붙은 목록 기호와 문장 부호는 무엇이든 본다 */
  injectionAttachment: {
    render: (position: number, index: number, hostPath: string, stateWord?: string) =>
      `${position}번 기억 첨부 ${index}: ${hostPath}${stateWord ? ` (${stateWord})` : ''}`,
    guard: SERVER_NOTE_GUARD,
  },
  partialSupersedeItem: {
    render: (position: number, memoryId: string) => `${position}번 기억은 일부 값이 바뀜: ${memoryId}`,
    guard: SERVER_NOTE_GUARD,
  },
  /** 옛 서버가 본문 아래에 붙이던 모양. 만드는 곳은 없고 옛 서버에서 받은 주입을 흉내 내는 줄을 막으려고 둔다 */
  legacyInjectionAttachment: {
    render: (index: number, hostPath: string, stateWord?: string) => `첨부 ${index}: ${hostPath}${stateWord ? ` (${stateWord})` : ''}`,
    guard: /^첨부\p{Nd}+:/u,
  },
} as const;

/** 남이 쓴 줄이 이 가운데 하나와 맞으면 서버 줄로 보이지 않게 막는다 */
export const SERVER_LINE_GUARDS: readonly RegExp[] = Object.values(SERVER_LINE_HEADS).map((head) => head.guard);
