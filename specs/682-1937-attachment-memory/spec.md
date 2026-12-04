# 682: 그림, 소리, 문서를 글로 바꿔 기억하고 원본은 파일로 잇는다 (설계)

- 상태: in-flight (0단계 설계, 2026-12-04 설계 리뷰 반영)
- 이슈: [#1937](https://github.com/jee1/memento/issues/1937)
- 결정 기록: [docs/adr/2026-12-04-issue-1937-attachment-text-and-file-store.md](../../docs/adr/2026-12-04-issue-1937-attachment-text-and-file-store.md)
- 근거 연구: 2026-12-03 바이너리 기억 연구(ColPali, MIRIX, M3-Agent, SigLIP 2 전문, mem0, Graphiti, Cognee, Letta 코드). 요지는 이슈 본문에 있다.
- 대상 독자: 이 기능을 구현하는 기여자, 리뷰어, Memento 를 설치해 쓰는 외부 사용자

이 문서는 코드를 바꾸지 않는다. 단계 2 이후의 PR 이 이 문서를 기준으로 구현하고, 바뀐 결정은 이 문서를 고쳐 남긴다.

## 1. 무엇을 하나

지금 `remember` 는 글만 받는다. 화면 캡처나 PDF 의 내용을 나중에 찾으려면 에이전트가 직접 글로 옮겨 적어야 한다. 이 기능은 `remember` 가 정해 둔 폴더의 파일을 받아 서버에서 글로 바꾸고, 그 글을 기억 본문에 넣어 지금의 검색(로컬 임베딩과 FTS)에 태운다.

원본을 벡터로 바로 검색하지 않는다. 문서 검색 연구에서 글 변환 뒤 검색(nDCG@5 66~67)이 페이지 이미지 단일 벡터(51~59)보다 나았고, 이미지 직접 검색의 이득은 GPU 와 페이지당 약 258KB 가 드는 다중 벡터 방식에서만 나왔다. 화면 캡처 질문에서도 추출 글만 둔 쪽(0.595)이 원본 이미지 검색(0.441)보다 정확했다. 이 선택과 버린 대안은 결정 기록에 있다.

지금 이 일을 하는 근거는 주인 요청(항목 130)이다.

### 1.1 단계와 범위 (2026-12-04 결정)

첫 구현 조각은 그림 글자 인식(OCR), PDF 글 추출, 첨부 받는 폴더의 파일로 좁힌다. Memento 는 원본을 보관하지 않고 변환 글만 본문에 넣는다. 본문에는 원본 sha256 한 줄을 남겨, 사람이 받는 폴더의 원본과 맞춰 보게 한다.

나머지는 지우지 않고 뒤 단계로 남긴다. 「주인 설치에서 쓰이지 않는다」는 빼는 근거가 아니다. Memento 는 공개 패키지라 원격 서버, Windows, 훅 없는 클라이언트 사용자가 있다. 단계마다 시작 조건을 적는다(14절).

| 단계 | 내용 | 시작 조건 |
|---|---|---|
| 0 | 이 설계 문서, 결정 기록, 용어 | 없음 |
| 1 | 측정(12절) | 0단계 머지 |
| 2 | 첫 조각: 그림 OCR, PDF 글 추출, 받는 폴더의 파일, 묶이지 않은 호출자만, 글만 저장 | 1단계로 OCR 엔진과 상한 확정 |
| 3 | 원본 보관(10절) | 1단계 측정이 보관 기준(12.3)을 넘음 |
| 4 | 소리 받아쓰기(주인 요청에 든 것) | 1단계의 CPU 받아쓰기 시간과 디코더 의존 결정 |
| 5 | 스캔형 PDF 의 쪽 OCR | 1단계 표본에서 스캔형 PDF 가 검색 적중을 깎는 크기 확인, 렌더러 의존 결정 |
| 6 | URL 첨부(11절) | 원격 서버 사용자의 요청(이슈) |
| 7 | 묶인 토큰의 경로 첨부(owner 별 하위 폴더) | 여러 에이전트가 한 서버를 쓰는 사용자의 요청 |
| 8 | Windows 경로 첨부 | Windows 사용자 요청과 Windows CI 러너 |
| 9 | 그림 설명(vision, 유료) | 1단계에서 도표 묶음 적중 이득 확인과 유료 호출 승인 |
| 10 | 첨부 기억을 클라우드 모델 경로에서 빼는 선택지 | 사용자 요청 |

## 2. 용어

GLOSSARY.md 에 아래 넷을 더한다. 기존 용어(`Memory`, `Owner`, `Connection method`, `Stored material fence`)는 그대로 쓴다.

| 용어 | 뜻 |
|---|---|
| 첨부(Attachment) | `remember` 에 함께 넘긴 파일 하나(그림, PDF, 뒤 단계에서 소리). 단계 2 에서는 변환 글과 sha256 한 줄만 본문에 남는다. 단계 3 부터 `memory_attachment` 행과 보관 파일이 생긴다. |
| 변환기(Attachment converter) | 첨부를 글로 바꾸는 부품. 글자 인식(OCR), PDF 글 추출이 먼저고, 받아쓰기(STT), 그림 설명(vision)은 뒤 단계다. |
| 첨부 받는 폴더(Attachment inbox) | 호출자가 첨부할 파일을 넣어 두는 폴더 하나. `remember` 의 경로는 이 폴더 안만 가리킨다. 서버는 읽기만 한다. |
| 원본 보관 폴더(Attachment store) | 단계 3 에서 서버가 원본을 sha256 이름으로 두는 폴더. 사람이 직접 넣거나 지우는 곳이 아니다. |

## 3. 위협 모델

| 행위자 | 하는 일 | 막는 자리 |
|---|---|---|
| 묶이지 않은 호출자(로컬 stdio, 운영자 토큰) | 운영자로 본다. 받는 폴더 전체를 읽고, 모든 기억 본문을 본다(지금과 같음) | 받는 폴더 밖은 못 읽음(5절) |
| 묶인 토큰(`boundAgentId` 나 `boundProjectId`) | 단계 2 에서는 경로 첨부 불가 | 고정 문구로 거절(4.4) |
| 쓰기 전용 토큰 | `remember` 만 | 응답에 변환 글 없음(4.4) |
| 받는 폴더에 파일을 넣는 자 | 서버가 읽을 파일을 고름 | 폴더 안 일반 파일만, 링크와 하드 링크 거절(5.2) |
| 악성 파일 | 해석기 취약점, 압축 폭탄, 멈춤 | 매직 바이트, 크기 상한, 자식 프로세스 격리(6.3) |
| 파일 속 글 | 프롬프트 주입 | 저장 자료 경계는 일부 출구에만(4.3) |

## 4. `remember` 의 `attachments` 인자 (단계 2)

### 4.1 모양

```ts
attachments?: Array<{
  path: string;    // 첨부 받는 폴더 기준 상대 경로. 서버가 보는 받는 폴더 안의 절대 경로도 받는다
  hint?: string;   // 선택. 무엇을 찍은 그림인지 같은 한 줄 설명. 본문에 그대로 들어간다(최대 500자)
}>;                // 최대 5개(설정 MEMENTO_ATTACHMENT_MAX_PER_CALL)
```

- 종류(그림, PDF)는 받지 않는다. 서버가 파일 첫 바이트(매직 바이트)로 판별한다(6.1). 확장자는 믿지 않는다.
- base64 본문 인자는 두지 않는다. MCP 도구 입력에는 파일 첨부 규격이 없고, 큰 base64 인자는 클라이언트마다 막히기도 한다.
- `url` 칸은 단계 6 에서 더한다.
- 도구 설명 문구(훅 없는 클라이언트는 이것만 본다): 「첨부 받는 폴더 안 파일의 상대 경로. 서버가 글로 바꿔 본문에 넣는다. Memento 는 원본을 보관하지 않고, 기억을 지워도 원본 파일은 받는 폴더에 남는다. 변환 글은 기억 본문이라 설정된 LLM 제공자로 가기도 한다.」 `remember` 는 기본 노출 도구라 도구 목록 크기 상한(`toolset.spec.ts`, `toolset-surface.spec.ts` 스냅숏)을 넘지 않게 단계 2 에서 맞춘다.

### 4.2 기존 `remember` 갈래와의 관계

| 갈래 | 단계 2 처리 |
|---|---|
| `type` 이 `core`, `vault` | 검증 오류. key, value 기억에 첨부를 붙이지 않는다 |
| `memory_id` 와 `update_mode`(replace, incremental, versioned), `expected_version` | 검증 오류. 갱신에 첨부를 붙이는 규칙은 단계 3 에서 원본 보관과 함께 정한다 |
| `remember_procedure` | 인자를 더하지 않는다 |
| `record`(episodic 작업 기록) | 본문은 지금의 `record` 렌더링(`work-record.ts`) 뒤에 첨부 덩어리 |
| `working` 타입 | 받는다. 본문은 기억과 같이 48시간 뒤 망각 대상이다 |
| 검증 조건 | 지금 core/vault 밖 타입은 `content` 나 `record` 중 하나가 필요하다(`remember-tool-schema.ts` 의 refine). `content`, `record`, `attachments` 중 하나로 넓힌다 |
| 다시 확인됨, 사실 단위 병합, 근접 중복 경고(strict 거절 포함) | 바뀌지 않는다. 본문을 만든 뒤 지금 흐름을 그대로 탄다. 단계 2 는 서버에 남는 파일이 없어 거절 때 따로 치울 것이 없다 |

### 4.3 처리 순서와 본문

1. 기능 꺼짐, 묶인 토큰, Windows 를 먼저 거절한다(4.4).
2. 각 첨부를 경로 규칙(5절)으로 열고, 흘려 읽으며 sha256 을 계산하고 크기 상한에서 멈춘다.
3. 매직 바이트로 종류를 판별한다.
4. 읽은 바이트를 서버 전용 임시 폴더(`<DB 폴더>/tmp/attachments/`, 0700)의 무작위 이름 파일(0600)로 쓰고, 변환기 자식 프로세스에 그 경로를 넘긴다(6.3). 변환이 끝나거나 실패하면 `finally` 에서 지운다.
5. 하나라도 실패하면 그 자리에서 멈추고 기억을 만들지 않는다(전부 아니면 없음). 첫 실패 하나만 돌려준다.
6. 본문을 만들고 지금의 `remember` 흐름을 탄다.

본문 모양:

```
<호출자 content 또는 record 렌더링>

[첨부 1: 그림, 글자 인식 ocr:tesseract-5.3/kor+eng] <hint 가 있으면 한 줄>
<변환 글>
원본 sha256: <64자>
```

- 덩어리 머리에는 종류, 변환기, 호출자 hint 만 넣는다. 원래 파일 이름은 넣지 않는다(이름 속 개인정보). hint 에 무엇을 적을지는 호출자 몫이다.
- 변환 글은 공백을 정리한다. 글자 상한은 첨부 하나가 아니라 기억 하나에 붙는 변환 글 합계(기본 15,000자)다. 로컬 임베딩은 510토큰 창 16개, 한국어 약 17,000자까지만 벡터에 넣는다(`local-embedding-service.ts` 의 `MAX_WINDOWS`). 그 뒤는 FTS 로만 찾힌다. 넘치면 뒤 첨부부터 자르고 「(이하 생략)」을 붙인다.
- 글자를 하나도 뽑지 못한 첨부(글자 없는 사진, 글 층 없는 PDF)는 `content` 나 그 첨부의 `hint` 가 없으면 `attachment_conversion_empty` 로 거절한다. 빈 덩어리만 든 기억이 sha256 줄 말고는 같아 쓸모가 없고, 1단계 전에는 무엇을 찍었는지 알 길이 없어서다.
- PDF 는 글 층만 읽는다. 글 층이 없는 쪽이 있으면 덩어리 끝에 「(글 층 없는 쪽 N개는 빠짐)」을 붙인다. 쪽 OCR 은 단계 5.

저장 자료 경계(`Stored material fence`)는 `memory_injection`, 개인 에이전트, 클라이언트 주입(`memento-client`)에서만 기억 본문을 감싼다. `recall` 결과와 `/api/v1/agent` 응답은 감싸지 않는다. 변환 글은 남이 쓴 글이기도 해서 이 두 출구에서는 다른 기억 본문과 같은 수준으로만 보호된다. `recall` 결과를 감쌀지는 첨부만의 일이 아니라 따로 다룬다.

### 4.4 응답, 오류, 로그

`remember` 는 도구 접근 표(`tool-access.ts`)에서 쓰기 전용(`WRITE`)이다. 응답에 변환 글을 싣지 않는다. 변환 글은 서버가 파일에서 뽑은 저장 자료라, 읽기 권한이 없는 토큰에게 파일 내용을 돌려주는 길이 되기 때문이다. 응답에는 첨부마다 아래만 싣는다.

```ts
attachments: Array<{ index: number; kind: 'image' | 'pdf'; sha256: string; size_bytes: number;
                     converter: string; text_chars: number; text_truncated: boolean }>
```

오류는 두 갈래다.

- 모양 오류(검증 오류, `ToolInputValidationError`, JSON-RPC -32602): `path` 없음이나 빈 값, NUL, 4,096자 초과, 개수 초과, hint 500자 초과, 4.2 의 금지 조합. 지금 `RememberSchema` 의 검증과 같은 길이다.
- 실행 오류(`createErrorResult`): 아래 코드 하나와 `attachment_index`, 상한 오류면 `limit` 이름. 첫 실패 하나만.

| 코드 | 뜻 |
|---|---|
| `attachments_disabled` | `MEMENTO_ATTACHMENTS_ENABLED=false` |
| `attachment_bound_token_unsupported` | 묶인 토큰의 경로 첨부(단계 7 전) |
| `attachment_platform_unsupported` | Windows(단계 8 전) |
| `attachment_inbox_missing` | 받는 폴더가 없거나 폴더가 아니다 |
| `attachment_path_not_allowed` | 받는 폴더 밖(파일이 있든 없든 같다), 링크, 하드 링크, 일반 파일 아님 |
| `attachment_not_found` | 받는 폴더 안에 그 파일이 없다 |
| `attachment_unreadable` | 권한 오류(EACCES). docker 는 컨테이너 사용자(uid 1001)가 읽도록 파일을 0644 로 두라는 안내를 붙인다 |
| `attachment_too_large` | 크기, 화소 수, 쪽수 상한 초과 |
| `attachment_type_unsupported` | 판별한 형식을 받지 않거나 그 변환기가 설치되지 않았다(설치 안내를 붙인다) |
| `attachment_conversion_empty` | 뽑은 글이 없고 `content`, `hint` 도 없다 |
| `attachment_conversion_failed` | 변환기 오류 |
| `attachment_conversion_timeout` | 변환 시간 상한 초과 |

`attachment_bound_token_unsupported` 의 문구는 시험으로 고정한다: 「토큰에 묶인 연결에서는 아직 파일 첨부를 받지 않습니다. 묶이지 않은 연결(로컬 stdio 나 운영자 토큰)에서 첨부하거나, 파일 내용을 글로 옮겨 content 에 넣으십시오.」

오류 메시지에 서버의 절대 경로를 넣지 않는다. 지금 `base-tool.ts` 는 실패한 호출의 인자를 오류 로그와 실패 탐지(Reflexion)로 넘긴다. `attachments` 의 `path`, `hint` 는 그 길로 가기 전에 가린다(`[redacted]`). 경로와 hint 가 로그에 남지 않음을 시험한다.

## 5. 경로 규칙

### 5.1 첨부 받는 폴더

받는 폴더는 하나다(`MEMENTO_ATTACHMENT_INBOX_DIR`). 여러 폴더와 호스트 경로를 컨테이너 경로로 바꾸는 대응은 두지 않는다. 호출자는 받는 폴더 기준 상대 경로를 보낸다.

| 형태 | 받는 폴더 | 호출자가 파일을 넣는 법 |
|---|---|---|
| stdio(같은 PC 의 `npx`) | `~/.memento/inbox` | 그 폴더에 저장하거나 복사한다. 절대 경로로 보내도 받는다 |
| 같은 PC docker | 컨테이너 `/app/inbox`. 호스트 `${HOME}/.memento/inbox` 를 읽기 전용(`:ro`)으로 연결 | 호스트의 그 폴더에 넣고 상대 경로를 보낸다. 파일은 0644 여야 컨테이너 사용자(uid 1001)가 읽는다 |
| 원격 HTTP 서버 | 운영자가 정한 서버 폴더 | 동기화 도구나 scp 로 서버 폴더에 넣는다. URL 첨부는 단계 6 |

- 서버는 받는 폴더를 읽기만 한다. 가져온 뒤 지우지 않는다.
- 기동 때 받는 폴더를 검사한다. 있으면 디렉터리여야 하고, `realpath` 가 DB 폴더, 원본 보관 폴더, 백업 폴더, 로그 폴더, 대시보드 정적 경로(`MEMENTO_STATIC_ROOT`)와 겹치면(같거나 서로 안에 들면) 기동을 멈춘다. 받는 폴더로 DB 나 백업을 기억에 끌어오지 못하게 하려는 검사다.
- 묶이지 않은 호출자는 운영자로 보고 받는 폴더 전체를 읽는다. 묶인 토큰(`boundAgentId` 나 `boundProjectId` 가 있는 토큰)은 단계 7 까지 경로 첨부를 거절한다.

### 5.2 경로 탈출과 링크 막기

모든 경로 입력은 `memory/attachment/attachment-path-guard.ts` 한 함수를 거친다. 저장소의 `scripts/check-path-traversal.ts` 는 글자 휴리스틱이라 이 가드를 모르고, `path-validator.ts` 의 `validateFilePath` 는 문자열 비교뿐이라 기대지 않는다. 대신 「`memory/attachment/` 안의 `fs` 호출(open, realpath, stat, read, rename, unlink, link)은 가드 파일(단계 3 부터 보관 파일 모듈 포함)에만 있다」는 아키텍처 시험을 둔다.

1. Windows(`process.platform === 'win32'`)는 `attachment_platform_unsupported`. `O_NOFOLLOW` 가 없고 열린 핸들과 경로의 대조가 다르게 동작해 아래 5, 7 단계가 성립하지 않는다.
2. 받는 폴더의 `realpath` 는 기동 때 한 번 구한다(뿌리는 운영자 설정이라 링크여도 믿는다).
3. 상대 경로면 뿌리 기준으로 `path.resolve` 한다. 결과가 뿌리에 경로 구분자를 붙인 접두로 시작하지 않으면 파일 시스템을 건드리기 전에 `attachment_path_not_allowed`. 폴더 밖 파일의 있고 없음을 응답 차이로 알 수 없게 한다.
4. 부모 디렉터리의 `realpath` 가 뿌리 안인지 본다. 중간 디렉터리 링크로 밖을 가리키면 `attachment_path_not_allowed`. 부모가 없으면 `attachment_not_found`(폴더 안이라 알려도 된다).
5. `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 으로 연다. 마지막 이름이 링크면 실패(`ELOOP`)해 `attachment_path_not_allowed`. `O_NONBLOCK` 이라 FIFO 를 열어도 멈추지 않는다.
6. 열린 핸들의 `fstat` 으로 일반 파일인지(FIFO, 장치, 소켓 거절), `nlink === 1` 인지(하드 링크 거절. 받는 폴더 밖 파일을 하드 링크로 끌어오지 못하게), 크기가 상한 안인지 본다.
7. 부모의 `realpath` 를 다시 구해 4단계 값과 같은지, 경로의 `lstat` 과 열린 핸들의 `fstat` 이 같은 장치와 inode 인지 본다. 4와 5 사이에 부모나 파일이 바뀌는 경쟁을 막는다.
8. 이후 읽기는 5단계의 핸들로만 한다.

## 6. 형식 판별과 변환기

### 6.1 받는 형식 (단계 2)

| 종류 | 형식(매직 바이트) | 추가 상한(기본, 1단계에서 확정) |
|---|---|---|
| image | PNG, JPEG, WebP | 4,000만 화소(압축 폭탄 막기, 머리만 읽어 판단) |
| pdf | `%PDF-` | 50쪽 |

GIF, HEIC, SVG 는 받지 않는다. SVG 는 글 파일이라 스크립트와 외부 참조를 품기도 하고, HEIC 는 해석기 의존이 크다. 소리(WAV, FLAC, MP3, M4A, OGG)는 단계 4.

### 6.2 변환기 구조

변환기는 등록 표 하나에서 고른다.

```ts
interface AttachmentConverter {
  id: 'ocr' | 'pdf-text';          // 단계 4: 'stt', 단계 9: 'vision'
  kinds: ReadonlyArray<'image' | 'pdf'>;
  available(): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
  convert(input: { filePath: string; mime: string }, signal: AbortSignal): Promise<{ text: string; version: string }>;
}
```

- 후보: OCR 은 시스템 tesseract 명령(kor, eng 학습 자료) 또는 tesseract.js(WASM), PDF 는 pdfjs. 1단계 측정으로 정한다.
- 새 npm 의존(pdfjs, tesseract.js)은 `optionalDependencies` 와 동적 `import` 로 둔다. 첨부를 쓰지 않는 사용자에게 새 필수 의존이 없다. 설치되지 않았거나 시스템 명령이 없으면 `available()` 이 이유를 돌려주고 그 종류는 `attachment_type_unsupported` 와 설치 안내로 거절한다.
- tesseract.js 는 기본으로 언어 자료를 네트워크에서 받는다(일반 지식, 단계 2 에서 확인). 고르면 언어 자료를 로컬 경로로 고정하고, 변환 중 네트워크 요청이 없음을 시험한다.
- pdfjs 는 `isEvalSupported: false` 로 부르고, 글꼴 처리 취약점(CVE-2024-4367)을 고친 판 이상으로 최소 판을 고정한다.
- 변환기 `converter` 문자열은 `<id>:<엔진>-<판>/<언어>` 다. 변환기를 바꿨을 때 어느 기억을 다시 뽑을지 고르는 기준이다.

### 6.3 격리

남이 만든 파일을 해석하다 서버가 죽거나 멈추지 않게 변환은 자식 프로세스에서 돈다.

- 시스템 명령은 셸 없는 `execFile`, Node 해석기(pdfjs, tesseract.js)는 별도 Node 자식 프로세스.
- 자식 env 는 비우고 `PATH`, `LANG` 정도만 넘긴다. API 토큰, 관리자 키, LLM 키가 자식에 가지 않는다(시험).
- cwd 와 `TMPDIR` 은 4.3 의 서버 전용 임시 폴더.
- 시간 상한: 그림 30초, PDF 120초(1단계에서 확정). 넘으면 자식을 죽이고 `attachment_conversion_timeout`.
- 메모리 상한: Linux 는 `prlimit --as`. `--max-old-space-size` 는 WASM 과 네이티브 메모리를 못 막아 쓰지 않는다. macOS 는 시간 상한만 건다고 문서에 적는다.
- 동시에 도는 변환은 하나(뮤텍스 하나). 운영 컨테이너 `mem_limit` 1g 안에서 서버와 변환이 함께 돈다.

### 6.4 변환기와 개인정보 기본값

얼굴과 이름 기본값은 13절. 변환기 등록 표는 단계 2 에서 `ocr`, `pdf-text` 만 받고, 다른 id 를 등록하면 시험이 깨진다.

## 7. 삭제 보장 범위 (단계 2)

Memento 는 단계 2 에서 원본을 보관하지 않는다. 지워지는 자리와 남는 자리는 이렇다.

| 자리 | 기억을 지우면(forget, 망각, 프로젝트 정리) |
|---|---|
| 받는 폴더의 원본 파일 | 남는다. 호출자의 파일이고 서버는 지우지 않는다. 도구 설명과 문서에 적는다 |
| 서버 전용 임시 파일 | 변환이 끝나면 이미 지워졌다(호출마다 `finally`). 서버가 도중에 죽어 남은 파일은 기동 때와 1시간마다 1시간 지난 파일을 지운다 |
| 기억 본문의 변환 글, FTS 색인, 임베딩 | 소프트 삭제 행으로 유예 기간(`SOFT_DELETE_GRACE_PERIOD_DAYS`, 기본 30일) 동안 남고 그 뒤 영구 삭제 때 지워진다. 지금 모든 기억과 같다 |
| 대체 후보의 근거 인용, 수면 통합 요약, 관계 | 변환 글 일부가 옮겨 적혔으면 그 기록의 수명을 따른다 |
| JSONL 내보내기 결과, 배포 전 DB 백업(운영 10개), 마이그레이션 스냅숏 | 만든 때의 본문이 그대로 남는다. 보장 밖 |

시험: 기억을 지운 뒤 `recall` 이 돌려주지 않는다. 단계 2 의 `remember` 는 서버 전용 임시 폴더 밖에 파일을 만들지 않고, 호출이 끝나면 임시 폴더가 비었다(성공, 변환 실패, 시간 초과, strict 근접 중복 거절 각각).

## 8. 변환 글이 밖으로 나가는 길

그림 설명을 꺼도 변환 글은 기억 본문이라, 지금 본문이 가는 곳으로 함께 간다.

- `remember` 뒤 관계 추출(`remember-tool-augmentation.ts`), 대체 후보 판정, 수면 통합 요약이 설정된 LLM 제공자로 본문을 보낸다.
- 임베딩 제공자를 원격으로 설정했으면 본문이 그쪽으로 간다(기본은 로컬).

이 사실을 이 문서, 운영 문서, `MEMENTO_ATTACHMENTS_ENABLED` 설정 설명에 적는다. 첨부 기억을 이 경로에서 빼는 선택지는 단계 10 후보다. 바이트(원본 파일)는 단계 9 의 그림 설명을 켜기 전에는 이 기계 밖으로 나가지 않는다.

## 9. 조회 (단계 2)

단계 2 에는 첨부 표가 없어 `recall` 결과에 따로 붙는 메타가 없다. 변환 글과 sha256 줄은 본문의 일부라 지금 본문의 공개 규칙을 따른다. 묶인 토큰은 첨부를 만들 수 없으니 남의 첨부 기억이 묶인 토큰에게 생기지 않는다. 묶이지 않은 호출자는 운영자로 모든 본문을 본다(지금과 같음).

## 10. 원본 보관 (단계 3, 조건부)

1단계 측정이 보관 기준(12.3)을 넘을 때만 붙인다. 아래는 그때의 설계다. 리뷰가 짚은 거짓 주장과 경쟁을 고쳐 둔다.

### 10.1 표

```sql
CREATE TABLE IF NOT EXISTS memory_attachment (
  id                TEXT PRIMARY KEY,           -- att_<uuid>
  memory_id         TEXT NOT NULL,              -- memory_item.id. 외래키 없음
  kind              TEXT NOT NULL CHECK (kind IN ('image', 'pdf', 'audio')),
  mime_type         TEXT NOT NULL,
  sha256            TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL,
  converter         TEXT NOT NULL,              -- 판을 담는다(6.2). 따로 판 칸을 두지 않는다
  text_chars        INTEGER NOT NULL,
  text_truncated    INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_attachment_memory ON memory_attachment(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_attachment_sha ON memory_attachment(sha256);
```

- 보관 위치는 `sha256` 과 `mime_type` 에서 계산한다(`<앞 두 글자>/<sha256>.<확장자>`). 칸으로 두지 않는다.
- 삭제 트리거와 정리 요청 칸을 두지 않는다. 기억이 살아 있는지는 정리 때 `memory_item` 과 조인해 판단한다(10.3). 트리거는 `memory_item` 을 다시 만드는 미래 마이그레이션이 조용히 지우기도 하고, 아래 되살림과 맞지 않는다.
- 외래키 `ON DELETE CASCADE` 를 쓰지 않는다. 행이 함께 지워지면 파일을 가리키는 기록이 사라져 고아가 된다.
- `memory_item` 과 조인하는 SQL 은 동결 규칙(`tests/memory-item-sql-freeze.spec.ts`) 때문에 `memory-item-repository.ts` 에 둔다.
- `MEMORY_JSONL_TABLE_CLASS` 에 `memory_attachment: 'excluded_user_data'`. 첨부를 옮기는 형식은 v2(#1871).

### 10.2 되살림

0단계 초안은 「소프트 삭제를 되돌리는 길이 없다」고 적었다. 틀렸다. JSONL 내보내기는 지운 행도 싣고, 가져오기는 `ON CONFLICT DO UPDATE` 로 `is_deleted` 까지 덮는다(`memory-jsonl-portability.ts` 의 `buildUpsertStatement`). 그래서 지운 기억이 되살아나기도 한다.

- 정리 작업 전에 되살아나면 첨부 행과 원본이 그대로 있어 다시 이어진다.
- 정리 작업 뒤에 되살아나면 그 기억의 첨부 행과 원본은 이미 없다. 원본은 돌아오지 않는다고 문서에 적는다. 본문의 변환 글과 sha256 줄은 남는다.

### 10.3 보관과 정리의 경쟁

서버와 배치 스케줄러는 한 프로세스에서 better-sqlite3 연결 하나를 쓴다. 지금 `runTransaction` 은 이미 열린 트랜잭션에 합류하고 안에서 `await` 하므로(`transaction-helpers.ts`), 「같은 쓰기 잠금 안」이라는 0단계 초안의 논리는 한 연결 안에서는 성립하지 않는다. 그래서 두 임계 구역을 `await` 없는 동기 블록으로 만든다. Node 는 한 스레드라 동기 블록끼리는 끼어들지 못하고, 다른 프로세스와는 `db.transaction(...).immediate()` 의 쓰기 잠금으로 줄을 선다.

- 보관 블록(`remember`): 기억 행을 쓴 뒤 하나의 동기 `immediate` 트랜잭션에서 (1) 임시 파일을 제자리로 `renameSync`(임시 파일이 없고 제자리 파일이 있으면 이미 옮긴 것으로 보고 넘어간다. `SQLITE_BUSY` 재시도에도 두 번 옮기지 않는다), (2) 기억이 살아 있을 때만 첨부 행을 쓴다(`INSERT ... SELECT ... WHERE EXISTS (살아 있는 기억)`, 0행이면 실패). 단계 3 은 지금 async 인 기억 행 쓰기와 이 블록을 한 동기 트랜잭션으로 묶게 저장 경로를 나눈다. 다시 확인됨 경로(`reconfirmSameContentMemory`)는 트랜잭션 밖이라 같은 블록을 따로 부른다.
- 정리 블록(`attachment_purge` 작업): sha256 마다 하나의 동기 `immediate` 트랜잭션에서 (1) 살아 있는 기억(`is_deleted = 0`)과 조인되는 행이 없으면 `unlinkSync`(없으면 넘어감), (2) 그 sha256 의 죽은 행(기억이 없거나 지워진 행)을 지운다. 살아 있는 행이 있으면 파일은 두고 죽은 행만 지운다.
- 고아: `tmp/` 의 1시간 지난 파일, 어떤 행도 가리키지 않는 24시간 지난 제자리 파일을 같은 작업이 지운다. 제자리 파일 삭제도 정리 블록 안에서 행이 없음을 다시 확인한다.
- 정리 작업은 보관과 같은 단계에 들어간다. 정리 없이 보관만 배포하는 단계는 없다.

### 10.4 권한과 docker

- 보관 폴더는 DB 옆 `attachments/`(컨테이너 `/app/data/attachments`). 파일 0600, 폴더 0700, umask 와 상관없이 명시. 대시보드 정적 경로와 겹치지 않는지 기동 때 검사(5.1 과 같은 검사).
- docker 에서는 원본 소유자가 컨테이너 사용자(uid 1001, `Dockerfile`)라 호스트 사용자(uid 1000)가 원본을 직접 열지 못한다. 원본을 여는 길(MCP 리소스 등)을 만들기 전까지 docker 사용자는 `docker cp` 나 관리자 권한으로만 연다고 문서에 적는다.
- 백업: `db:backup` 과 `db:backup:docker` 가 `attachments/` 를 같은 백업 폴더에 복사한다. 그러면 백업에도 원본이 남는다(삭제 보장 밖).

### 10.5 조회 메타와 권한

- `recall` 결과 항목에 `attachments` 메타(첨부 id, 종류, mime, sha256, 크기, 변환기, 잘림, 만든 때)를 싣는다. 원본 내용과 서버 절대 경로는 싣지 않는다. 보관 폴더 기준 상대 경로를 실을지는 아직 정하지 않았다(15절).
- 싣는 조건: 호출자에게 본문 읽기 권한이 있고(`canReadMemories !== false`), 호출자가 소유자다. 소유 판정은 지금의 `filterCallerOwnedIds`(`tools/caller-scope.ts`)를 쓴다. 묶이지 않은 호출자는 모든 기억의 소유자(운영자), 묶인 호출자는 `owner_id` 가 자기 `boundAgentId` 인 기억.
- `memory_injection` 과 연관 기억에는 싣지 않는다.

### 10.6 삭제 보장 (단계 3)

기억을 지우면 다음 정리 작업(기본 1시간 간격) 뒤 보관 파일, 임시 파일, 첨부 행이 없다. 같은 원본을 다른 살아 있는 기억이 쓰면 파일은 남는다. 받는 폴더의 원본, 백업, 7절의 본문 쪽 자리는 보장 밖이다.

## 11. URL 첨부 (단계 6)

서버가 밖으로 요청을 보내므로 기본 꺼짐(`MEMENTO_ATTACHMENT_URL_ENABLED=false`). 단계 6 의 규칙:

1. `https` 만. `http` 는 설정으로 켤 때만이고, 켜지 않았으면 `https` 에서 `http` 로 가는 리다이렉트를 거절한다. URL 안의 사용자 이름과 비밀번호 거절.
2. 금지 목록이 아니라 허용 목록으로 본다. DNS 로 푼 모든 주소가 전역 유니캐스트일 때만 받는다. IPv6 안에 IPv4 를 품은 형식(IPv4 대응, NAT64, 6to4, Teredo)은 풀어 다시 검사한다. 10진, 8진, 16진 IP 표기와 끝 점 호스트를 정규화한 뒤 검사한다.
3. 검사한 주소로 직접 연결한다(호스트 헤더와 TLS SNI 는 원래 이름). `undici` 의 `connect.lookup` 을 고정 주소로 돌려주는 방식. 프록시 환경 변수는 쓰지 않는다.
4. 리다이렉트는 3번까지, 매번 1~3을 다시.
5. 연결 5초, 전체 30초. `Accept-Encoding: identity` 로 받고 흘려 읽으며 크기 상한에서 끊는다.
6. 쿠키와 인증 헤더를 보내지 않는다. User-Agent 에 사용자 정보를 넣지 않는다.
7. 허용 호스트 설정이 있어도 2번 주소 검사는 한다.
8. 막힌 주소와 DNS 실패는 같은 코드 하나로 돌려준다. 본문 머리에는 호스트만 남긴다.

## 12. 단계 1 측정 계획

목적은 단계 2 의 변환기와 상한, 단계 3 을 붙일지를 정하는 것이다. 개인 자료를 쓰지 않고 지어낸 표본만 쓴다. 결과는 이 문서를 고치는 PR 로 남긴다.

### 12.1 표본(모두 지어낸 것)

| 묶음 | 만드는 법 | 수 |
|---|---|---|
| 화면 캡처 | 알려진 문장(한국어, 영어, 숫자와 식별자 섞음)을 HTML 로 그려 헤드리스 브라우저로 캡처 | 40 |
| 사진 속 글자 | 같은 문장을 기울이고 흐리게 하고 잡음을 넣은 변형 | 20 |
| 도표 | 알려진 숫자로 막대와 선 그래프를 그려 저장 | 15 |
| PDF(글 층 있음) | 알려진 마크다운을 PDF 로 | 15 |
| PDF(스캔형) | 같은 PDF 를 이미지로 바꿔 다시 PDF 로 | 10 |
| 소리(단계 4 용) | 알려진 대본을 로컬 TTS(espeak-ng 또는 piper)로 합성, 한국어와 영어 | 20 |

표본마다 정답 사실 2~3개와 그 사실을 묻는 질문을 만든다.

### 12.2 재는 것

- 변환 품질: 정답 글 대비 글자 오류율(CER), 정답 사실 중 변환 글에 든 비율.
- 검색 적중: 변환 글을 본문으로 넣은 시험 DB 에서 질문으로 `recall` 했을 때 그 기억이 5위 안에 드는 비율. 정답 글을 본문으로 넣은 경우를 위 한계로 함께 잰다.
- 원본 보관의 값: 원본에서 다른 변환기(다른 OCR 엔진, 승인되면 그림 설명)로 다시 뽑은 본문의 5위 안 적중률.
- 비용: 이 PC(CPU) 에서 종류와 크기별 변환 시간과 최대 메모리, 5분 소리의 받아쓰기 시간.

### 12.3 정할 것과 기준

| 정할 것 | 기준 |
|---|---|
| OCR 엔진 | 한국어 화면 캡처의 정답 사실 비율이 높고 그림당 CPU 시간 30초 안 |
| 파일 크기 상한 | 표본과 볼트 이미지, PDF 크기 분포의 95% 를 받는 값. 10MB 에서 출발 |
| 변환 글 합계 상한 | PDF 50쪽의 변환 글 길이와 임베딩 창(약 17,000자)을 보고 정함. 15,000자에서 출발 |
| **원본 보관(단계 3)을 붙일지** | 그림과 PDF 표본 전체에서, 다시 뽑은 본문의 5위 안 적중률이 기본 변환기 본문보다 5%p 이상 높으면 붙인다. 5%p 미만이면 글만 유지하고 이 문서에 숫자를 남긴다 |
| 소리(단계 4) 동기, 비동기 | 5분 소리의 CPU 받아쓰기가 60초 안이면 동기(길이 상한 5분), 아니면 비동기 설계를 따로 |
| 스캔형 PDF(단계 5) | 스캔형 묶음의 적중이 글 층 묶음보다 20%p 이상 낮으면 단계 5 를 연다 |
| 그림 설명(단계 9) | 도표 묶음의 적중을 10%p 이상 올리면 후보로 올린다. 기본은 꺼짐 |

### 12.4 유료 호출

그림 설명(Claude) 측정만 유료다. 예상 규모는 그림 75장, 장당 입력 약 1,000~1,600 토큰과 출력 약 200 토큰, 합계 입력 약 12만, 출력 약 1.5만 토큰이다. Haiku 5.5 단가를 입력 100만 토큰당 0.10달러, 출력 0.50달러로 잡으면 약 0.02달러다(내부 측정 보고의 값이고 가격표로 확인하기 전이다). 측정 전에 이 건수와 비용을 운영자에게 먼저 알리고 승인받은 뒤 호출한다. 지금의 LLM 포트(`chat-llm-port.ts`)는 글만 받아 그림을 보내지 못하므로, 측정은 저장소 밖 일회용 스크립트로 하고 제품 코드는 단계 9 에서 그림을 받는 포트를 따로 만든다(`MEMENTO_OFFLINE_STRICT` 도 따른다). 나머지 측정은 모두 로컬이다.

## 13. 개인정보 기본값 (주인 결정)

| 기본값 | 지키는 자리 | 시험 |
|---|---|---|
| 얼굴로 사람을 알아내지 않는다 | 얼굴 검출, 얼굴 임베딩, 사람 식별, 화자 분리 모델을 넣지 않는다 | 변환기 등록 표가 `ocr`, `pdf-text` 만(단계 2). `package.json` 의존 금지 목록 시험(얼굴, 화자 모델 패키지). 단계 4 받아쓰기는 화자 분리 끔 시험. 단계 9 그림 설명 프롬프트 스냅숏 |
| 이름을 자동으로 넣지 않는다 | 덩어리 머리에는 종류, 변환기, 호출자 hint 만. 원래 파일 이름을 넣지 않는다. OCR 이 그림 속 글자로 읽은 이름은 그림에 적힌 글자 그대로라 남는다 | 덩어리 머리 형식 시험(파일 이름이 이름처럼 생겨도 본문에 없음) |
| 원본은 소유자만 | 단계 2 는 Memento 가 원본을 갖지 않는다. 단계 3 은 10.4, 10.5 | 단계 3 의 권한 시험(0600, 0700, umask 000), 메타 권한 행렬 |

## 14. 설정

| 키 | 기본값 | 단계 | 뜻 |
|---|---|---|---|
| `MEMENTO_ATTACHMENTS_ENABLED` | `false` | 2 | 첨부 기능 전체. 설명에 「변환 글은 기억 본문이라 관계 추출, 대체 판정, 요약에 쓰는 LLM 제공자로 간다」 |
| `MEMENTO_ATTACHMENT_INBOX_DIR` | stdio `~/.memento/inbox`, docker `/app/inbox` | 2 | 첨부 받는 폴더 |
| `MEMENTO_ATTACHMENT_MAX_BYTES` | `10485760` | 2 | 파일 크기 상한 |
| `MEMENTO_ATTACHMENT_MAX_PER_CALL` | `5` | 2 | 한 호출의 첨부 수 |
| `MEMENTO_ATTACHMENT_TEXT_MAX_CHARS` | `15000` | 2 | 기억 하나의 변환 글 합계 |
| `MEMENTO_ATTACHMENT_STORE_DIR` | DB 옆 `attachments/` | 3 | 원본 보관 폴더 |
| `MEMENTO_STT_COMMAND` | 없음 | 4 | 받아쓰기 명령 |
| `MEMENTO_ATTACHMENT_URL_ENABLED` | `false` | 6 | URL 첨부 |
| `MEMENTO_ATTACHMENT_VISION_ENABLED` | `false` | 9 | 그림 설명(유료). 켜면 원본이 Anthropic 으로 간다 |

새 키는 `env.example`, `docker-compose.base.yml` 의 화이트리스트, 설정 문서에 함께 넣는다. 화이트리스트에 없는 키는 컨테이너에서 기본값으로 조용히 돈다. 단계 2 는 compose 에 받는 폴더 볼륨(`${HOME}/.memento/inbox:/app/inbox:ro`)을 더한다.

## 15. 결정 현황

| 결정 | 상태 |
|---|---|
| 첫 조각 범위(그림 OCR, PDF 글 추출, 받는 폴더 파일) | 결정(2026-12-04, 오르카). 나머지는 단계로 남김(1.1) |
| 원본 보관 | 결정: 글만 먼저, 12.3 기준을 넘을 때 단계 3 |
| 삭제 보장 범위 | 결정: 7절, 10.6 으로 좁혀 문서와 시험에 |
| 변환 글의 클라우드 모델 전송 | 결정: 문서와 설정 설명에 적음(8절). 빼는 선택지는 단계 10 후보 |
| 묶이지 않은 호출자와 묶인 토큰 | 결정: 묶이지 않은 호출자는 운영자, 묶인 토큰은 단계 7 전까지 고정 문구로 거절 |
| 첨부 기억의 `privacy_scope` 강제 | 0단계 초안의 질문은 전제가 틀렸다(묶인 호출자는 owner 로 걸러져 `recall` 로 남의 본문을 못 본다). 남의 `team`, `public` 본문이 나가는 곳은 `/api/v1/agent` 문맥 경로다. 묶인 토큰이 첨부를 만들 수 없는 동안은 필요 없고, 단계 7 에서 이 경로 기준으로 다시 묻는다 |
| 단계 3 메타에 보관 폴더 기준 상대 경로를 실을지 | 대기. 단계 3 을 붙일 때 정한다 |

## 16. 끝 기준과 시험

| 단계 | 끝났다고 보는 기준 |
|---|---|
| 0 | 설계 리뷰 통과, 이슈에 링크 |
| 1 | 12.3 의 값과 단계 3, 5, 9 판정을 이 문서에 기록 |
| 2 | 아래 시험 모두 |
| 3 | 10절 시험 모두 |

단계 2 시험:

- 꺼짐: 플래그가 꺼지면 `attachments_disabled`, 기억 행 없음.
- 묶인 토큰: `boundAgentId` 만, `boundProjectId` 만인 토큰 각각 `attachment_bound_token_unsupported`, 4.4 문구와 글자 그대로 같음, 기억 행 없음.
- Windows: `process.platform` 을 `win32` 로 바꾸면 `attachment_platform_unsupported`.
- 경로 탈출: `..`, 받는 폴더 밖 절대 경로(파일이 있을 때와 없을 때 같은 코드), NUL, 4,097자, 빈 경로, 중간 디렉터리 링크로 밖, 마지막 이름 링크, 하드 링크(`nlink` 2), FIFO(멈추지 않고 곧 거절), 소켓, 검사와 열기 사이 부모 바꿔치기(시험용 훅).
- 기동 검사: 받는 폴더가 DB 폴더, 백업 폴더, `MEMENTO_STATIC_ROOT` 와 겹치면 기동 실패.
- 형식: 확장자와 매직 바이트가 다름, GIF, SVG, 화소 상한, 쪽 상한, 크기 상한(흘려 읽다 멈춤).
- 변환: 글자 없는 그림을 `content`, `hint` 없이 주면 `attachment_conversion_empty`, `hint` 가 있으면 받음. 시간 초과 때 자식이 죽음. 자식 env 에 API 키류 없음. tesseract.js 를 고르면 변환 중 네트워크 요청 없음.
- 전부 아니면 없음: 두 번째 첨부가 실패하면 기억 행 없음, 임시 폴더 빔.
- 본문: 덩어리 형식, sha256 줄, 원래 파일 이름 없음, 합계 상한에서 「(이하 생략)」, `record` 와 함께일 때 순서, `content` 없이 첨부만.
- 갈래: core/vault 와 첨부, `memory_id` 와 첨부는 검증 오류.
- 응답과 로그: 응답에 변환 글 없음, 오류 메시지에 서버 절대 경로 없음, 실패 로그와 Reflexion 에 `path`, `hint` 가 가려짐.
- 삭제 범위: 7절 시험.
- 개인정보: 13절 시험.
- 구조: `memory/attachment/` 의 `fs` 호출이 가드 파일에만.
- 꾸러미: 첨부를 쓰지 않으면 새 필수 의존 없음(`dependencies` 변화 없음), 도구 목록 크기 상한 통과, compose 에 받는 폴더 `:ro` 볼륨과 새 env 키.

단계 3 시험: 마이그레이션과 `schema.sql` 일치, 기억을 지운 뒤 정리 한 번에 파일과 행 없음, 같은 sha256 을 쓰는 살아 있는 기억이 있으면 파일 유지, JSONL 가져오기로 정리 전에 되살아나면 유지되고 정리 뒤면 메타 없음, 보관 블록과 정리 블록이 같은 sha256 에서 번갈아 불려도 행이 있는 파일이 지워지지 않음, `rename` 재시도 멱등, 고아 정리 시간 기준, 파일과 폴더 권한(umask 000 에서도), 메타 권한 행렬(`canReadMemories=false`, 묶이지 않은 호출자, `memory_injection` 과 연관 기억에 없음), 백업에 보관 폴더 포함.

## 17. 외부 사용자 관점

- `attachments` 를 쓰지 않으면 아무것도 바뀌지 않는다. 새 필수 의존이 없다. 기능이 꺼져 있으면(기본) 인자를 주어도 `attachments_disabled` 로 거절하고 기억을 만들지 않는다.
- OCR 바이너리나 선택 의존은 각자 설치한다. 없으면 그 종류만 거절하고 설치 안내를 돌려준다.
- docker 사용자는 받는 폴더 볼륨을 읽기 전용으로 연결하고 파일을 0644 로 둔다(compose 예시와 오류 안내).
- 원격 서버 사용자는 단계 2 에서 파일을 서버 폴더에 올리는 길(동기화, scp)이 필요하다. URL 첨부는 단계 6, 묶인 토큰 첨부는 단계 7, Windows 는 단계 8 이고 각 시작 조건은 1.1 에 있다.
- 훅이 없는 클라이언트는 도구 설명만 본다. 4.1 의 설명 문구가 곧 사용법이다.
- 개인정보 기본값(13절)과 클라우드 전송 사실(8절)은 외부 사용자에게도 같다.

## 18. 아직 모르는 것

- CPU 에서 종류와 크기별 변환 시간, 한국어 글자가 든 그림의 OCR 품질(단계 1).
- 원본 보관이 검색에 주는 값(단계 1, 12.3 기준으로 판정).
- tesseract.js 의 언어 자료 기본 동작(단계 2 에서 확인).
