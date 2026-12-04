/**
 * 서버가 기억 본문과 주입 글에 만드는 줄 머리 (#1937 spec 4.3, 9.2). 줄을 만드는 쪽과 남이 쓴 글에서 가짜 머리 줄을 막는 쪽이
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
  /** 「원본」 뒤 콜론 앞의 글자는 무엇이든 본다. 라틴 sha256 을 다른 문자의 닮은 글자로 바꾼 위조도 막는다 */
  sha256: { render: (hex: string) => `원본 sha256: ${hex}`, guard: /^원본[^:]{1,12}:/u },
  truncated: { render: () => '(이하 생략)', guard: /^\(이하생략\)/u },
  emptyPages: { render: (count: number) => `(글 층 없는 쪽 ${count}개는 빠짐)`, guard: /^\(글층없는쪽/u },
  injectionAttachment: {
    render: (index: number, hostPath: string, stateWord?: string) => `첨부 ${index}: ${hostPath}${stateWord ? ` (${stateWord})` : ''}`,
    guard: /^첨부\p{Nd}+:/u,
  },
  partialSupersedeHeading: { render: () => '## 일부 값이 바뀐 기억', guard: /^#+일부값이바뀐기억/u },
  partialSupersedeItem: {
    render: (position: number, memoryId: string) => `- ${position}번 기억은 일부 값이 바뀜: ${memoryId}`,
    guard: /^-\p{Nd}+번기억은일부값이바뀜/u,
  },
} as const;

/** 남이 쓴 줄이 이 가운데 하나와 맞으면 서버 줄로 보이지 않게 막는다 */
export const SERVER_LINE_GUARDS: readonly RegExp[] = Object.values(SERVER_LINE_HEADS).map((head) => head.guard);
