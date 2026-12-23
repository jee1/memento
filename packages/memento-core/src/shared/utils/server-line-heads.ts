/** 그대로 둬도 되는 기억 id 모양. 가져오기(JSONL)는 id 를 검사하지 않아 이 모양이 아니면 JSON 따옴표 안에 둔다 */
const PLAIN_MEMORY_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
// JSON.stringify 는 U+007F~U+009F, U+2028, U+2029 를 그대로 둔다. 훅과 같아야 한다.
const shownMemoryId = (id: string): string => (PLAIN_MEMORY_ID.test(id) ? id : JSON.stringify(id.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '\uFFFD')));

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
  /**
   * 「원본」 뒤 12자 안에 「256」 이나 숫자와 라틴, 키릴, 그리스 글자 16자가 이어지면 본다. 닮은 글자와 다른 문자의 숫자로 바꾼 sha256 과
   * 닮은 쌍점도 막고, 「원본 파일: a.pdf」 같은 보통 줄은 그대로 둔다
   */
  sha256: {
    render: (hex: string) => `원본 sha256: ${hex}`,
    guard: /^원본.{0,12}?(?:256|[\p{Nd}\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]{16})/u,
  },
  truncated: { render: () => '(이하 생략)', guard: /^\(이하생략\)/u },
  /**
   * 소리 덩어리의 받아쓰기 줄(19.1). 막는 머리는 「받아쓰기:」 와 「받아쓰기(」 둘뿐이라 「받아쓰기 연습」 같은 보통 줄은 그대로 둔다.
   * 받아쓰는 중과 실패 줄은 「받아쓰기:」 머리, 받아쓴 글 머리는 「받아쓰기(」 머리다
   */
  transcriptionPending: { render: () => '받아쓰기: 받아쓰는 중', guard: /^받아쓰기:/u },
  transcriptionFailed: { render: (code: string) => `받아쓰기: 실패(${code})`, guard: /^받아쓰기:/u },
  transcriptionText: { render: (converter: string) => `받아쓰기(${converter}):`, guard: /^받아쓰기\(/u },
  /** 그림 설명 줄 (spec 21.5). 막는 머리는 「그림설명:」 와 「그림설명(」 둘뿐이라 「그림 설명 연습」 같은 보통 줄은 그대로 둔다 */
  descriptionPending: { render: () => '그림 설명: 쓰는 중', guard: /^그림설명:/u },
  descriptionFailed: { render: (code: string) => `그림 설명: 실패(${code})`, guard: /^그림설명:/u },
  descriptionText: { render: (describer: string) => `그림 설명(모델이 씀, 장소와 제품 이름은 틀리기도 함, ${describer}):`, guard: /^그림설명\(/u },
  /** 쪽 글자 읽기를 시도하지 않은 PDF 의 글 층 없는 쪽 수 (spec 4.3, 20.5) */
  emptyPages: {
    render: (count: number) => `(글 층 없는 쪽 ${count}개는 빠짐)`,
    guard: /^\(글층없는쪽/u,
  },
  /** 쪽 글자 읽기를 시도한 PDF. targets 는 글 층이 없거나 짧은 그림 쪽 수, read 는 그 가운데 읽은 쪽 수 (spec 20.5, 20.10) */
  ocrPages: {
    render: (targets: number, read: number) => {
      if (read === targets) return `(글 층이 없거나 짧은 쪽 ${targets}개를 글자 인식으로 읽음)`;
      if (read === 0) return `(글 층이 없거나 짧은 쪽 ${targets}개를 글자 인식으로 읽지 못함)`;
      return `(글 층이 없거나 짧은 쪽 ${targets}개 중 ${read}개를 글자 인식으로 읽음, ${targets - read}개는 읽지 못함)`;
    },
    guard: /^\(글층이없거나짧은쪽/u,
  },
  /**
   * 서버 표시 경계 안의 줄 (position 은 주입 본문의 기억 번호). 앞에 붙은 목록 기호와 문장 부호는 무엇이든 본다.
   * 상태 낱말은 경로 앞에, 경로는 JSON 따옴표 안에 둔다. 파일 이름이 상태 낱말이나 다른 서버 줄을 뒤에 덧붙여도 따옴표 안에 갇힌다
   */
  injectionAttachment: {
    render: (position: number, index: number, hostPath: string, stateWord?: string) =>
      `${position}번 기억 첨부 ${index}${stateWord ? ` (${stateWord})` : ''}: ${JSON.stringify(hostPath)}`,
    guard: SERVER_NOTE_GUARD,
  },
  /** 번호가 없는 글(브리프, 연관 기억)의 첨부 위치. 기억을 id 로 가리킨다 */
  memoryAttachment: {
    render: (memoryId: string, index: number, hostPath: string, stateWord?: string) =>
      `기억 ${shownMemoryId(memoryId)} 첨부 ${index}${stateWord ? ` (${stateWord})` : ''}: ${JSON.stringify(hostPath)}`,
    guard: /^[\p{P}\p{S}]*기억(?:[A-Za-z0-9_.:-]{1,128}|".{0,512}?")첨부\p{Nd}/u,
  },
  partialSupersedeItem: {
    render: (position: number, memoryId: string) =>
      `${position}번 기억은 일부 값이 바뀜: ${shownMemoryId(memoryId)}`,
    guard: SERVER_NOTE_GUARD,
  },
} as const;

/** 남이 쓴 줄이 이 가운데 하나와 맞으면 서버 줄로 보이지 않게 막는다 */
export const SERVER_LINE_GUARDS: readonly RegExp[] = Object.values(SERVER_LINE_HEADS).map((head) => head.guard);
