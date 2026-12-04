# 682: 그림, 소리, 문서를 글로 바꿔 기억하고 원본은 파일로 잇는다 (설계)

- 상태: in-flight (0단계 설계)
- 이슈: [#1937](https://github.com/jee1/memento/issues/1937)
- 결정 기록: [docs/adr/2026-12-04-issue-1937-attachment-text-and-file-store.md](../../docs/adr/2026-12-04-issue-1937-attachment-text-and-file-store.md)
- 근거 연구: 2026-12-03 바이너리 기억 연구(ColPali, MIRIX, M3-Agent, SigLIP 2 전문, mem0, Graphiti, Cognee, Letta 코드). 요지는 이슈 본문에 있다.
- 대상 독자: 이 기능을 구현하는 기여자, 리뷰어, Memento 를 설치해 쓰는 외부 사용자

이 문서는 코드를 바꾸지 않는다. 단계 2 이후의 PR 이 이 문서를 기준으로 구현하고, 바뀐 결정은 이 문서를 고쳐 남긴다.

## 1. 무엇을 하나

지금 `remember` 는 글만 받는다. 화면 캡처나 녹음, PDF 의 내용을 나중에 찾으려면 에이전트가 직접 글로 옮겨 적어야 한다. 이 기능은 `remember` 가 파일을 받아 서버에서 글로 바꾸고, 그 글을 기억 본문에 넣어 지금의 검색(로컬 임베딩과 FTS)에 그대로 태운다. 원본 파일은 DB 밖의 보관 폴더에 해시 이름으로 두고 기억에 연결한다.

원본을 벡터로 바로 검색하지 않는다. 문서 검색 연구에서 글 변환 뒤 검색(nDCG@5 66~67)이 페이지 이미지 단일 벡터(51~59)보다 나았고, 이미지 직접 검색의 이득은 GPU 와 페이지당 약 258KB 가 드는 다중 벡터 방식에서만 나왔다. 화면 캡처 질문에서도 추출 글만 둔 쪽(0.595)이 원본 이미지 검색(0.441)보다 정확했다. 이 선택과 버린 대안은 결정 기록에 있다.

원본을 남기는 까닭은 둘이다. 변환기가 나아지면 원본에서 글을 다시 뽑는다. 사람이 원본을 열어 확인하기도 한다. 원본 보관이 검색 적중을 얼마나 올리는지 비교한 연구는 찾지 못해 단계 1 에서 직접 잰다.

### 하지 않는 것

- 원본 이미지 직접 임베딩과 다중 벡터 검색(ColPali 류). PDF 기억 수요가 실제로 늘 때 따로 본다.
- 얼굴과 목소리로 사람을 구분하는 기능.
- 원본을 DB BLOB 으로 저장하는 것.
- 원본 파일 내용을 `recall` 이나 `memory_injection` 응답에 싣는 것. 원본을 여는 길은 단계 4 이후 따로 설계한다(10절).

## 2. 용어

GLOSSARY.md 에 아래 넷을 더한다. 기존 용어(`Memory`, `Owner`, `Connection method`, `Stored material fence`)는 그대로 쓴다.

| 용어 | 뜻 |
|---|---|
| 첨부(Attachment) | 기억 하나에 연결된 원본 파일 하나. `memory_attachment` 행 하나가 첨부 하나다. |
| 변환기(Attachment converter) | 첨부를 글로 바꾸는 부품. 글자 인식(OCR), PDF 글 추출, 받아쓰기(STT), 그림 설명(vision)이 있다. |
| 원본 보관 폴더(Attachment store) | 서버가 첨부 원본을 sha256 이름으로 두는 폴더. 사용자가 직접 넣거나 지우는 곳이 아니다. |
| 첨부 받는 폴더(Attachment inbox) | 호출자가 첨부할 파일을 넣어 두는 폴더. `remember` 의 경로 인자는 이 폴더 안만 가리킨다. |

## 3. 데이터 모양

### 3.1 `memory_attachment` 표

첨부 하나가 행 하나다. 원본 파일은 표에 넣지 않는다. 마이그레이션 번호는 단계 2 PR 을 낼 때의 다음 번호(지금 기준 076)를 쓴다.

```sql
CREATE TABLE IF NOT EXISTS memory_attachment (
  id                  TEXT PRIMARY KEY,           -- att_<uuid>
  memory_id           TEXT NOT NULL,              -- memory_item.id. 외래키 없음(3.2)
  kind                TEXT NOT NULL CHECK (kind IN ('image', 'audio', 'pdf')),
  mime_type           TEXT NOT NULL,              -- 매직 바이트로 판별한 값
  sha256              TEXT NOT NULL,              -- 원본 바이트의 해시. 보관 파일 이름
  size_bytes          INTEGER NOT NULL,
  storage_key         TEXT NOT NULL,              -- 보관 폴더 기준 상대 경로, 예: ab/ab12…ef.png
  source_kind         TEXT NOT NULL CHECK (source_kind IN ('path', 'url')),
  source_label        TEXT,                       -- 원래 파일 이름이나 URL 의 호스트와 경로. 소유자만 본다
  converter           TEXT NOT NULL,              -- 예: ocr:tesseract-5/kor+eng, pdf-text:pdfjs-4, stt:whisper-cpp/small
  converter_version   TEXT NOT NULL,
  text_chars          INTEGER NOT NULL,           -- 본문에 넣은 변환 글의 글자 수
  text_truncated      INTEGER NOT NULL DEFAULT 0, -- 상한에서 잘렸으면 1
  created_at          TEXT NOT NULL,
  purge_requested_at  TEXT                        -- 기억이 지워지면 채운다(3.2). 정리 작업이 보고 지운다
);
CREATE INDEX IF NOT EXISTS idx_memory_attachment_memory ON memory_attachment(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_attachment_sha ON memory_attachment(sha256);
CREATE INDEX IF NOT EXISTS idx_memory_attachment_purge
  ON memory_attachment(purge_requested_at) WHERE purge_requested_at IS NOT NULL;
```

- 같은 파일을 두 기억에 붙이면 행은 둘, 보관 파일은 하나다(이름이 sha256 이라서). 보관 파일은 그 sha256 을 가리키는 살아 있는 행이 하나도 없을 때 지운다.
- 변환 글은 표에 따로 두지 않는다. 글은 기억 본문에 들어가고(4.3), 표에는 어떤 변환기로 몇 글자를 넣었는지만 남는다. 변환기를 바꿔 다시 뽑을 때는 원본에서 새로 만든다.
- `owner_id`, `project_id`, `privacy_scope` 는 표에 복사하지 않고 `memory_item` 의 값을 쓴다. 범위 검사가 기억과 첨부에서 어긋나지 않게 하려는 선택이다.

### 3.2 삭제 트리거

기억을 지우는 모든 길은 `memory-delete-transitions.ts` 의 `softDeleteMemoryItem` 과 `hardDeleteMemoryItem` 을 거친다(#1752). 소프트 삭제를 되돌리는 길은 지금 코드에 없다(main 6e41214b 의 `memento-core`, `memento-server` 소스에서 지운 행의 `is_deleted` 를 0 으로 바꾸는 코드를 찾지 못했다. JSONL 가져오기는 행을 새로 쓰거나 바꿀 뿐 지운 행을 되살리지 않고, v1 은 첨부를 싣지 않아 다시 들여온 기억은 첨부 없는 기억이 된다). 그래서 소프트 삭제 때 바로 원본 정리를 요청한다. 나중에 되살리는 길이 생기면 정리 시점을 영구 삭제로 옮긴다. 자동 병합 이력(`memory_content_history`)이 소프트 삭제 때 옛 본문을 지우는 원칙(마이그레이션 072)과 같다.

```sql
CREATE TRIGGER IF NOT EXISTS trg_memory_attachment_purge_on_soft_delete
  AFTER UPDATE OF is_deleted ON memory_item
  WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
BEGIN
  UPDATE memory_attachment SET purge_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE memory_id = NEW.id AND purge_requested_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS trg_memory_attachment_purge_on_delete
  AFTER DELETE ON memory_item
BEGIN
  UPDATE memory_attachment SET purge_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE memory_id = OLD.id AND purge_requested_at IS NULL;
END;
```

외래키 `ON DELETE CASCADE` 를 쓰지 않는다. 행이 함께 지워지면 원본 파일을 가리키는 기록이 사라져 파일이 고아로 남는다. 트리거는 행을 남기고 정리 요청만 표시하고, 파일 삭제는 정리 작업(9절)이 한다. 파일 시스템은 DB 트랜잭션 밖이라 트랜잭션 안에서 지우지 못한다.

### 3.3 그 밖의 표 규칙

- `memory-jsonl-portability.ts` 의 `MEMORY_JSONL_TABLE_CLASS` 에 `memory_attachment: 'excluded_user_data'` 를 더한다(11절). 분류하지 않으면 시험이 막는다.
- `memory_item` 을 직접 읽는 SQL 은 동결 규칙(`tests/memory-item-sql-freeze.spec.ts`) 때문에 `repositories/memory-item-repository.ts` 에 둔다. 첨부 표만 읽는 SQL 은 새 저장소 파일(`memory/attachment/attachment-repository.ts`)에 둔다.
- `schema.sql` 과 마이그레이션의 정의가 같아야 한다(기존 표처럼 시험으로 대조).

## 4. `remember` 의 `attachments` 인자

### 4.1 모양

```ts
attachments?: Array<{
  path?: string;   // 첨부 받는 폴더 안의 파일. 상대 경로면 그 폴더 기준
  url?: string;    // 설정으로 켰을 때만(6절)
  hint?: string;   // 선택. 무엇을 찍은 그림인지 같은 한 줄 설명. 본문에 그대로 들어간다(최대 500자)
}>;                // 최대 5개(설정 MEMENTO_ATTACHMENT_MAX_PER_CALL)
```

- 한 항목은 `path` 와 `url` 중 정확히 하나를 가진다. 둘 다 있거나 둘 다 없으면 검증 오류다.
- 종류(그림, 소리, PDF)는 받지 않는다. 서버가 파일 첫 바이트(매직 바이트)로 판별한다(7절). 확장자는 믿지 않는다.
- base64 본문 인자는 두지 않는다. MCP 도구 입력에는 파일 첨부 규격이 없고, 큰 base64 인자는 클라이언트마다 막히기도 한다.

### 4.2 처리 순서

1. 인자 검증, 개수 상한 확인.
2. 각 첨부를 읽는다(경로는 5절, URL 은 6절 규칙). 크기 상한을 넘으면 읽기를 멈추고 거절한다.
3. 매직 바이트로 종류를 판별하고, 지원하지 않는 형식이면 거절한다.
4. 읽은 바이트를 보관 폴더 안의 임시 이름(`tmp/<무작위>`)으로 쓰고 `fsync` 한다. 아직 제자리(sha256 이름)에는 두지 않는다.
5. 변환기로 임시 파일에서 글을 뽑는다(7절). 시간 상한을 넘거나 실패하면 거절하고 그 자리에서 임시 파일을 지운다. 거절된 원본이 보관 폴더에 남지 않는다.
6. 본문을 만든다(4.3). 이후는 지금의 `remember` 흐름(다시 확인됨, 사실 단위 병합 판정, 근접 중복 경고, 임베딩)을 그대로 탄다.
7. 쓰기 트랜잭션(`BEGIN IMMEDIATE`) 안에서 임시 파일을 제자리로 `rename` 하고(같은 이름이 있으면 덮는다. 내용이 같은 sha256 이라 결과가 같다), 기억 행과 `memory_attachment` 행을 쓴다. 새 행이 생기면 그 id 로, 다시 확인되거나 병합되면 그 대상 기억 id 로 첨부 행을 쓴다.

한 호출의 첨부 중 하나라도 실패하면 기억을 만들지 않는다(전부 아니면 없음). 그 호출이 만든 임시 파일을 모두 지운다. 서버가 도중에 죽어 남은 임시 파일과, 7단계에서 `rename` 뒤 트랜잭션이 실패해 행 없이 남은 파일은 고아 정리(9.2)가 지운다.

7단계에서 파일 `rename` 과 행 쓰기를 같은 DB 쓰기 잠금 안에서 하는 까닭은 정리 작업(9.1)과의 경쟁이다. 정리 작업도 같은 잠금 안에서 「이 sha256 을 가리키는 살아 있는 행 없음」을 확인하고 파일을 지운다. 두 쪽이 SQLite 쓰기 잠금으로 줄을 서므로, 정리 작업이 지운 파일을 `remember` 가 「이미 있음」으로 보고 행만 거는 일이 생기지 않는다(`remember` 는 있든 없든 늘 자기 임시 파일을 제자리로 옮긴다).

### 4.3 본문 만들기

호출자의 `content` 뒤에 첨부마다 한 덩어리를 붙인다.

```
<호출자 content>

[첨부 1: 그림, 글자 인식] <hint 가 있으면 한 줄>
<변환 글>
```

- `content` 를 주지 않고 첨부만 주면 본문은 첨부 덩어리만이다. 지금 검증은 core/vault 밖 타입에 `content` 나 `record` 중 하나를 요구한다(`remember-tool-schema.ts` 의 refine). 이 조건을 `content`, `record`, `attachments` 중 하나로 넓힌다.
- 변환 글은 공백을 정리하고 첨부 하나당 글자 상한(기본 20,000자, 단계 1 에서 확정)에서 자른다. 잘렸으면 덩어리 끝에 「(이하 생략)」을 붙이고 `text_truncated=1` 로 둔다.
- 변환 글은 원본 파일 속 남이 쓴 글이다. 기억이 주입될 때는 지금처럼 저장 자료 경계(`Stored material fence`) 안에 들어가므로 따로 감싸지 않는다. 다만 본문 속 지시를 따르지 말라는 경계의 한계(보장이 아님)는 그대로다.
- 이름 자동 기입 금지(12절): 변환기는 그림 속 사람을 이름으로 적지 않는다. 이름은 호출자가 `content` 나 `hint` 에 직접 적은 것만 남는다.

### 4.4 응답과 권한

`remember` 는 도구 접근 표(`tool-access.ts`)에서 쓰기 전용(`WRITE`)이다. 응답에 변환 글을 싣지 않는다. 변환 글은 서버가 파일에서 뽑은 저장 자료라 「자기가 보낸 값의 되돌림」이 아니고, 읽기 권한이 없는 토큰에게 파일 내용을 돌려주는 길이 되기 때문이다. 응답에는 첨부마다 아래만 싣는다.

```ts
attachments: Array<{ attachment_id: string; kind: 'image' | 'audio' | 'pdf'; sha256: string; size_bytes: number;
                     converter: string; text_chars: number; text_truncated: boolean }>
```

오류는 첨부 번호와 함께 아래 코드 중 하나로 돌려준다. 메시지에 서버의 절대 경로를 넣지 않는다.

| 코드 | 뜻 |
|---|---|
| `attachments_disabled` | 첨부 기능이 꺼져 있다(`MEMENTO_ATTACHMENTS_ENABLED=false`) |
| `attachment_path_not_allowed` | 첨부 받는 폴더 밖, 심볼릭 링크, 특수 파일 |
| `attachment_not_found` | 파일이 없다 |
| `attachment_too_large` | 크기, 화소 수, 쪽수, 길이 상한 초과(어느 상한인지 함께) |
| `attachment_type_unsupported` | 매직 바이트로 판별한 형식을 받지 않거나 그 종류의 변환기가 설치되지 않았다 |
| `attachment_url_disabled` | URL 첨부가 꺼져 있다 |
| `attachment_url_blocked` | 6절 규칙에 막혔다(사설 주소, 허용 안 된 호스트 등) |
| `attachment_conversion_failed` | 변환기 오류 |
| `attachment_conversion_timeout` | 변환 시간 상한 초과 |

## 5. 경로 규칙

### 5.1 첨부 받는 폴더

서버는 설정 `MEMENTO_ATTACHMENT_INBOX_DIRS`(쉼표로 여러 개) 안의 파일만 읽는다. 기본값은 접속 방식과 배포 형태에 따라 이렇다.

| 형태 | 기본 첨부 받는 폴더 | 호출자가 파일을 넣는 법 |
|---|---|---|
| stdio(같은 PC 의 `npx`) | `~/.memento/inbox` | 그 폴더에 저장하거나 복사한다 |
| docker(운영) | 컨테이너 `/app/inbox`, 호스트 `${HOME}/.memento/inbox` 를 볼륨으로 연결 | 호스트의 그 폴더에 넣는다 |
| 원격 HTTP 서버 | 서버 쪽 폴더(운영자가 정함) | 동기화 도구나 scp 로 서버 폴더에 넣는다. 또는 URL 첨부(켠 경우) |

같은 PC 의 docker 에서는 호출자가 호스트 경로(`/home/u/.memento/inbox/a.png`)를 보내고 서버는 컨테이너 경로로 봐야 한다. 설정 `MEMENTO_ATTACHMENT_PATH_MAP`(예: `/home/u/.memento/inbox=/app/inbox`)이 앞부분을 바꿔 준다. 바꾼 뒤에도 5.2 검사를 모두 한다.

토큰에 묶인 호출자는 자기 몫의 하위 폴더 안만 읽는다. 여러 에이전트가 한 서버를 쓸 때 남이 넣은 파일을 기억으로 끌어가지 못하게 하려는 규칙이다.

- 쓰는 값은 `ToolContext.boundAgentId`(API 토큰에 묶인 값) 하나다. 기억의 `owner_id` 도 이 값에서 나온다(`tools/caller-scope.ts`). 호출자가 인자나 헤더로 밝힌 agent id 는 쓰지 않는다.
- 폴더 이름은 그 값이 `^[A-Za-z0-9_-]{1,64}$` 에 맞으면 그대로, 아니면 `o-` 와 sha256 앞 32자로 만든다. 점, 슬래시, `..` 는 이름에 들어가지 않는다.
- 5.2 의 접두 비교 기준은 받는 폴더 뿌리가 아니라 이 하위 폴더의 `realpath` 다.

묶이지 않은 호출자(로컬 stdio, 묶이지 않은 토큰)는 첨부 받는 폴더 전체를 읽는다.

첨부 받는 폴더의 파일은 복사만 하고 지우지 않는다. 지우기는 호출자 몫이다(설정 `MEMENTO_ATTACHMENT_INBOX_DELETE_AFTER_IMPORT`, 기본 꺼짐).

### 5.2 경로 탈출과 심볼릭 링크 막기

경로 검사는 문자열 비교로 끝내지 않고, 실제로 연 파일이 폴더 안에 있는지 확인한다.

1. NUL 문자, 빈 문자열, 4,096자 넘는 경로는 거절한다.
2. 상대 경로면 첨부 받는 폴더 기준으로 `path.resolve` 한다. 경로 대응(`PATH_MAP`)은 여기서 적용한다.
3. 파일을 `O_RDONLY | O_NOFOLLOW`(마지막 구성 요소가 심볼릭 링크면 실패)로 연다.
4. `fs.realpath` 로 경로의 실제 위치를 구해, 기준 폴더(묶이지 않은 호출자는 첨부 받는 폴더, 묶인 호출자는 그 owner 하위 폴더)의 `realpath` 에 경로 구분자를 붙인 접두와 맞는지 본다. 중간 디렉터리가 심볼릭 링크로 폴더 밖을 가리키면 여기서 걸린다.
5. 연 파일의 `fstat` 과 실제 위치의 `stat` 이 같은 장치와 inode 인지 본다. 3과 4 사이에 파일이 바뀌는 경쟁(TOCTOU)을 막는다.
6. `fstat` 으로 일반 파일인지(FIFO, 장치, 소켓 거절), 크기가 상한 안인지 본다.
7. 이후 읽기는 3에서 연 파일 기술자로만 한다.

Windows 는 `O_NOFOLLOW` 가 없어 3을 생략하고 4와 5로 막는다(외부 사용자 관점, 15절). 저장소의 경로 탈출 정적 검사(`scripts/check-path-traversal.ts`)가 새 파일 접근 코드를 보므로, 검사 함수는 한 곳(`memory/attachment/attachment-path-guard.ts`)에 두고 모든 경로 입력이 그 함수를 거친다.

## 6. URL 규칙

URL 첨부는 서버가 밖으로 요청을 보내므로 기본으로 꺼 둔다(`MEMENTO_ATTACHMENT_URL_ENABLED=false`). 켰을 때 서버 쪽 요청 위조(SSRF)를 막는 규칙은 이렇다.

1. `https` 만 받는다. `http` 는 설정 `MEMENTO_ATTACHMENT_URL_ALLOW_HTTP=true` 일 때만. URL 안의 사용자 이름과 비밀번호는 거절한다.
2. 호스트 이름을 DNS 로 풀어 나온 주소를 모두 검사한다. 하나라도 아래 범위면 거절한다. 루프백(127.0.0.0/8, ::1), 사설(10/8, 172.16/12, 192.168/16, fc00::/7), 링크 로컬과 클라우드 메타데이터(169.254/16, fe80::/10), 공유 주소(100.64/10), 0.0.0.0/8, 멀티캐스트, 예약 대역, 이 범위를 담은 IPv4 대응 IPv6 주소.
3. 검사한 주소로 직접 연결한다(호스트 헤더와 TLS SNI 는 원래 이름). 검사 뒤 DNS 가 다른 주소를 돌려주는 재바인딩을 막는다.
4. 리다이렉트는 3번까지 따라가고, 매번 1~3을 다시 한다.
5. 연결 5초, 전체 30초 시간 상한. 응답을 흘려 읽으며 크기 상한에서 끊는다. `Content-Length` 는 믿지 않는다.
6. 쿠키와 인증 헤더를 보내지 않는다. User-Agent 는 `memento-attachment-fetch/<버전>` 이고 사용자 정보를 넣지 않는다.
7. 선택 설정 `MEMENTO_ATTACHMENT_URL_ALLOW_HOSTS` 가 있으면 그 호스트만 받는다.
8. 받은 바이트도 경로 입력과 같은 매직 바이트 판별(7절)을 거친다. `Content-Type` 은 참고만 한다.

URL 가져오기 코드는 한 곳(`memory/attachment/attachment-url-fetch.ts`)에 두고, 주소 검사 함수를 따로 시험한다.

## 7. 형식 판별과 변환기

### 7.1 받는 형식

| 종류 | 형식(매직 바이트) | 추가 상한(기본, 단계 1 에서 확정) |
|---|---|---|
| image | PNG, JPEG, WebP | 4,000만 화소(압축 폭탄 막기) |
| pdf | `%PDF-` | 50쪽 |
| audio | WAV, FLAC, MP3, M4A(AAC), OGG | 30분 |

GIF, HEIC, SVG 는 받지 않는다. SVG 는 글 파일이라 스크립트와 외부 참조를 품기도 하고, HEIC 는 해석기 의존이 크다. 수요가 생기면 따로 본다.

### 7.2 변환기 구조

변환기는 종류마다 등록 표에서 고른다. 분기를 흩지 않고 표 하나가 어떤 종류에 어떤 변환기를 어떤 순서로 쓰는지 정한다.

```ts
interface AttachmentConverter {
  id: string;                 // ocr, pdf-text, stt, vision
  kinds: ReadonlyArray<'image' | 'audio' | 'pdf'>;
  local: boolean;             // false 면 외부 API 호출. 기본 꺼짐
  available(): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
  convert(input: { fd: number; mime: string; hint?: string }, signal: AbortSignal): Promise<{ text: string; version: string }>;
}
```

| 종류 | 기본 변환기 | 선택 변환기(기본 꺼짐) |
|---|---|---|
| image | 글자 인식(OCR, 한국어와 영어) | 그림 설명(vision). 켜면 OCR 글 뒤에 설명을 덧붙인다 |
| pdf | 글 추출(글 층). 글 층이 없는 쪽은 그 쪽만 OCR | 없음 |
| audio | 받아쓰기(STT, 로컬) | 없음 |

- 변환기 후보: OCR 은 시스템 tesseract(kor, eng 학습 자료)와 tesseract.js(WASM, 시스템 의존 없음), PDF 는 pdfjs, 받아쓰기는 whisper.cpp 명령. 단계 1 측정(13절)으로 정한다.
- 그림 설명은 이미 있는 Anthropic 어댑터로 Claude 를 부른다. 유료 호출이라 `MEMENTO_ATTACHMENT_VISION_ENABLED=false` 가 기본이다. 프롬프트에 「사람을 알아보거나 이름을 적지 말고 보이는 것만 적는다」를 넣는다(12절).
- 받아쓰기와 OCR 은 npm 패키지에 큰 바이너리를 묶지 않는다. 설치되지 않았으면 `available()` 가 이유를 돌려주고, 그 종류의 첨부는 `attachment_type_unsupported` 와 설치 안내로 거절한다. 첨부를 쓰지 않는 사용자에게는 새 의존이 없다.
- 변환은 서버 본 프로세스가 아니라 자식 프로세스에서 시간 상한(그림 30초, PDF 120초, 소리 길이의 2배와 10분 중 작은 값, 단계 1 에서 확정)과 메모리 상한을 두고 돌린다. 남이 만든 파일을 해석하다 서버가 죽거나 멈추지 않게 하려는 격리다.
- 변환 결과의 `converter` 칸에는 `<id>:<엔진>-<판>/<언어>` 를 남긴다. 변환기를 바꿨을 때 다시 뽑을 첨부를 고르는 기준이다.

### 7.3 동기와 비동기

단계 2(그림, PDF)는 `remember` 안에서 동기로 변환한다. 소리는 길이에 따라 분 단위가 걸려 단계 3 에서 다시 정한다. 후보는 둘이다. 동기로 하되 길이 상한을 작게(예: 5분) 두는 안, 기억을 먼저 만들고 변환을 배치 작업으로 돌린 뒤 본문과 임베딩을 바꾸는 안. 뒤쪽은 「본문이 나중에 바뀌는 기억」을 새로 만들어 검색과 병합 규칙이 늘어나므로, 단계 1 의 CPU 받아쓰기 시간을 보고 정한다.

## 8. 원본 보관 폴더

- 위치: 설정 `MEMENTO_ATTACHMENT_STORE_DIR`, 기본은 DB 파일 옆의 `attachments/`(운영 `~/.memento/data/attachments`, 컨테이너 `/app/data/attachments`). 운영은 이미 `~/.memento/data` 를 볼륨으로 연결하므로 compose 에 새 볼륨이 필요 없다.
- 이름: `<sha256 앞 두 글자>/<sha256>.<확장자>`. 확장자는 판별한 형식에서 정한다. 원래 파일 이름은 쓰지 않는다(이름 속 개인정보가 파일 시스템에 남지 않게).
- 쓰기: 같은 파일 시스템의 `tmp/` 에 쓰고 `fsync` 한 뒤, 변환이 성공했을 때만 쓰기 트랜잭션 안에서 제자리로 `rename` 한다(4.2). 도중에 죽어도 반쯤 쓴 파일이 sha256 이름으로 남지 않는다.
- 권한: 파일 0600, 폴더 0700. 서버의 정적 파일 경로(대시보드)로 내보내지 않는다.
- 원본은 바꾸지 않고 그대로 둔다(EXIF 를 지우지 않는다). 원본은 소유자만 열고(12절), 변환 글에는 EXIF 의 위치 정보를 넣지 않는다.

## 9. 삭제와 망각, 정리 작업

### 9.1 정리 작업 `attachment_purge`

배치 스케줄러에 작업 하나를 더한다(기본 1시간 간격). 한 번에 할 일은 이렇다.

1. `purge_requested_at` 이 있는 행을 고른다.
2. sha256 마다 쓰기 트랜잭션(`BEGIN IMMEDIATE`)을 열고, 그 sha256 을 가리키는 행 중 `purge_requested_at` 이 없는 행이 하나도 없으면 보관 파일을 지운다. 파일이 이미 없으면 넘어간다. 이어서 그 sha256 의 정리 요청 행을 지우고 커밋한다. 잠금 안에서 확인과 삭제를 하므로 같은 파일을 새로 거는 `remember`(4.2 의 7단계)와 겹치지 않는다.

같은 작업을 몇 번 돌려도 결과가 같다(파일이 없거나 행이 없어도 실패하지 않는다). 기억을 지운 뒤 원본이 남는 시간은 최대 한 간격이다.

### 9.2 고아 정리

거절된 첨부의 임시 파일은 그 자리에서 지운다(4.2). 그래도 남는 것은 둘이다. 서버가 도중에 죽어 남은 `tmp/` 파일, 7단계에서 `rename` 뒤 트랜잭션이 실패해 행 없이 남은 제자리 파일. 같은 작업이 `tmp/` 에서 1시간 지난 파일과, 어떤 행도 가리키지 않고 24시간 지난 제자리 파일을 지운다. 여유 시간은 진행 중인 `remember` 의 파일을 지우지 않으려는 것이다. 제자리 파일 삭제도 9.1 과 같은 잠금 안에서 행이 없음을 다시 확인한 뒤에 한다.

### 9.3 다른 흐름과의 관계

| 흐름 | 첨부 |
|---|---|
| 소프트 삭제(망각 정리, forget, 프로젝트 정리) | 트리거가 정리 요청, 작업이 원본 삭제 |
| 영구 삭제, wipe | 같은 트리거(삭제 시점) |
| 대체(`superseded_by`) | 옛 기억은 지워지지 않았으니 첨부도 남는다 |
| 자동 병합(제자리 갱신) | 4.2 의 7단계에서 대상 기억 id 로 붙는다. 옛 본문은 이력 표에 남고 원본은 같은 기억에 계속 연결된다 |
| 다시 확인됨 | 같은 본문이면 새 행이 없다. 같은 파일이면 첨부 행도 새로 만들지 않는다(같은 memory_id, sha256 이 있으면 건너뜀) |
| 수면 통합 요약 | 요약 기억에는 첨부를 옮기지 않는다 |

## 10. 조회와 권한

### 10.1 `recall` 의 첨부 메타

`recall` 결과 항목에 첨부 메타를 싣는다. 원본 내용과 서버의 절대 경로는 싣지 않는다. 보관 폴더 기준 상대 경로(`storage_key`)는 싣는다. 같은 기계의 소유자는 설정한 보관 폴더와 이어 붙여 원본을 연다. 원격 호출자에게는 쓸모가 없지만 서버의 폴더 구조를 드러내지 않는다.

```ts
attachments?: Array<{ attachment_id: string; kind: 'image' | 'audio' | 'pdf'; mime_type: string; sha256: string;
                      size_bytes: number; storage_key: string; converter: string; text_truncated: boolean;
                      source_label?: string; created_at: string }>;
```

### 10.2 누가 보나

주인 결정: 원본 파일과 첨부 메타는 기억 소유자만 본다. 아래를 모두 만족할 때만 `attachments` 를 싣고, 아니면 키 자체를 싣지 않는다.

1. 호출자 스코프에 기억 본문 읽기 권한이 있다(`ToolContext.canReadMemories !== false`, #1920). 읽기 권한이 없는 토큰에게는 메타도 주지 않는다.
2. 호출자가 그 기억의 소유자다. 묶인 호출자는 `memory_item.owner_id` 가 자기 `boundAgentId` 와 같을 때, 묶이지 않은 호출자(로컬 stdio, 묶이지 않은 토큰)는 `owner_id` 가 비어 있는(NULL) 기억일 때만 소유자로 본다. 묶이지 않은 호출자가 남의 owner 기억 본문을 보는 지금의 넓은 범위(운영자 시야)는 그대로 두되, 첨부 메타는 소유자 규칙으로 좁힌다. 운영 기억은 모두 `owner_id` 가 비어 있어 지금 운영의 묶이지 않은 토큰은 그대로 메타를 본다.

`privacy_scope` 가 `team` 이나 `public` 이라 남의 기억 본문이 결과에 보이는 경우에도 2번 때문에 첨부 메타는 없다. 본문에 들어간 변환 글은 지금처럼 기억 본문의 공개 규칙을 따른다. 변환 글까지 소유자만 보게 하려면 첨부가 있는 기억의 `privacy_scope` 를 `private` 으로 강제하는 안이 있다. 이 안은 주인이 정할 일로 남긴다(16절).

`memory_injection` 과 연관 기억(`related_memories`)에는 첨부 메타를 싣지 않는다. 주입 예산을 쓰지 않으려는 선택이고, 필요하면 `recall` 로 본다.

도구 접근 표(`tool-access.ts`)는 바꾸지 않는다. `recall` 은 이미 읽기다.

### 10.3 원본 열기(단계 4 이후)

원본을 내려받는 길은 이 설계에 넣지 않는다. 후보는 MCP 리소스 `memory://<memory_id>/attachments/<attachment_id>`(규격의 `resource` 와 `blob`) 이고, 10.2 의 소유자 규칙을 그대로 쓴다. 필요가 생기면 따로 이슈로 연다.

## 11. 내보내기와 이관

- JSONL 내보내기 v1 에는 첨부를 담지 않는다. `memory_attachment` 를 `excluded_user_data` 로 분류해 결과에 표 이름과 행 수만 적는다. 첨부 메타를 옮기는 형식은 v2(#1871)에서 함께 정한다.
- 온전한 이관은 DB 백업과 보관 폴더 복사로 한다. 단계 3 에서 `npm run db:backup` 이 `attachments/` 를 같은 백업 폴더에 함께 복사하게 하고, 운영 문서(`docs/operations/ko/memory-export-import.md`)에 순서를 적는다. 보관 파일 이름이 sha256 이라 다른 기계로 옮겨도 행과 그대로 맞는다.

## 12. 개인정보 기본값 (주인 결정)

| 기본값 | 지키는 자리 |
|---|---|
| 얼굴로 사람을 알아내지 않는다 | 얼굴 검출, 얼굴 임베딩, 사람 식별 모델을 넣지 않는다. 그림 설명 프롬프트에 사람을 알아보지 말라고 적는다 |
| 이름을 자동으로 넣지 않는다 | 변환기는 이름을 추론해 적지 않는다. 이름은 호출자가 `content`, `hint` 에 직접 적은 것만 남는다. OCR 이 그림 속 글자로 읽은 이름은 그림에 적힌 글자 그대로라 남는다 |
| 원본은 소유자만 | 10.2 의 규칙. 보관 파일 권한 0600, 정적 경로로 내보내지 않음 |

그 밖에 외부 API 변환기(그림 설명)는 기본으로 꺼져 있어, 켜기 전에는 원본이 이 기계 밖으로 나가지 않는다. URL 첨부도 기본 꺼짐이다.

## 13. 단계 1 측정 계획

목적은 변환기 기본값과 상한을 정하는 것이다. 개인 자료를 쓰지 않고 지어낸 표본만 쓴다. 측정 결과는 이 문서의 상한과 기본값을 고치는 PR 로 남긴다.

### 13.1 표본(모두 지어낸 것)

| 묶음 | 만드는 법 | 수 |
|---|---|---|
| 화면 캡처 | 알려진 문장(한국어, 영어, 숫자와 식별자 섞음)을 HTML 로 그려 헤드리스 브라우저로 캡처 | 40 |
| 사진 속 글자 | 같은 문장을 기울이고 흐리게 하고 잡음을 넣은 변형 | 20 |
| 도표 | 알려진 숫자로 막대와 선 그래프를 그려 저장 | 15 |
| PDF(글 층 있음) | 알려진 마크다운을 PDF 로 | 15 |
| PDF(스캔형) | 같은 PDF 를 이미지로 바꿔 다시 PDF 로 | 10 |
| 소리 | 알려진 대본을 로컬 TTS(espeak-ng 또는 piper)로 합성, 한국어와 영어 | 20 |

표본마다 정답 사실 2~3개와 그 사실을 묻는 질문을 만든다.

### 13.2 재는 것

- 변환 품질: 정답 글 대비 글자 오류율(CER), 정답 사실 중 변환 글에 든 비율.
- 검색 적중: 변환 글을 본문으로 넣은 시험 DB 에서 질문으로 `recall` 했을 때 그 기억이 5위 안에 드는 비율. 정답 글을 본문으로 넣은 경우를 위 한계로 함께 잰다.
- 원본 보관의 값: 기본 변환기가 놓친 사실 중 다른 변환기(다른 OCR 엔진, 켰을 때의 그림 설명)가 원본에서 다시 찾는 비율. 이 비율이 원본을 남기는 근거의 크기다.
- 비용: 이 PC(CPU) 에서 종류와 크기별 변환 시간과 최대 메모리, 표본 크기 분포.
- 경로 동작: stdio, 같은 PC docker, 원격 HTTP 에서 첨부 받는 폴더와 경로 대응이 되는지 손으로 확인한 표.

### 13.3 정할 것과 판단 기준

| 정할 것 | 기준 |
|---|---|
| OCR 엔진 | 한국어 화면 캡처 정답 사실 비율이 높고, 그림당 CPU 시간이 30초 안 |
| 파일당 크기 상한 | 표본과 운영 쓰임(볼트 이미지, PDF 크기 분포)의 95% 를 받는 값. 기본 10MB 에서 출발 |
| 첨부당 글자 상한 | PDF 50쪽의 변환 글 길이와 임베딩 창 수를 보고 정함 |
| 소리 동기, 비동기 | 5분 소리의 CPU 받아쓰기 시간이 60초 안이면 동기(상한 5분), 아니면 비동기 |
| 그림 설명 기본값 | 꺼짐 유지. 켠 쪽이 도표 묶음의 적중을 크게 올리면 「켤 때 쓰는 법」을 문서로 |

### 13.4 유료 호출

그림 설명(Claude) 측정만 유료다. 예상 규모는 그림 75장(화면 캡처, 사진, 도표), 장당 입력 약 1,000~1,600 토큰과 출력 약 200 토큰, 합계 입력 약 12만, 출력 약 1.5만 토큰이다. Haiku 5.5 단가를 입력 100만 토큰당 0.10달러, 출력 0.50달러로 잡으면 약 0.02달러다(내부 측정 보고의 값이고 가격표로 확인하기 전이다). 측정 전에 이 건수와 비용을 운영자에게 먼저 알리고 승인받은 뒤 호출한다. 나머지 측정은 모두 로컬이다.

## 14. 설정

| 키 | 기본값 | 뜻 |
|---|---|---|
| `MEMENTO_ATTACHMENTS_ENABLED` | `false`(단계 2), 단계 3 뒤 다시 정함 | 첨부 기능 전체 |
| `MEMENTO_ATTACHMENT_INBOX_DIRS` | stdio `~/.memento/inbox`, docker `/app/inbox` | 경로 첨부가 읽는 폴더 |
| `MEMENTO_ATTACHMENT_PATH_MAP` | 없음 | 호스트 경로를 컨테이너 경로로 바꾸는 대응 |
| `MEMENTO_ATTACHMENT_INBOX_DELETE_AFTER_IMPORT` | `false` | 가져온 뒤 받는 폴더의 파일 삭제 |
| `MEMENTO_ATTACHMENT_STORE_DIR` | DB 옆 `attachments/` | 원본 보관 폴더 |
| `MEMENTO_ATTACHMENT_MAX_BYTES` | `10485760`(단계 1 에서 확정) | 파일당 크기 상한 |
| `MEMENTO_ATTACHMENT_MAX_PER_CALL` | `5` | 한 호출의 첨부 수 |
| `MEMENTO_ATTACHMENT_TEXT_MAX_CHARS` | `20000`(단계 1 에서 확정) | 첨부당 본문에 넣는 글자 수 |
| `MEMENTO_ATTACHMENT_URL_ENABLED` | `false` | URL 첨부 |
| `MEMENTO_ATTACHMENT_URL_ALLOW_HTTP` | `false` | `http` URL 허용 |
| `MEMENTO_ATTACHMENT_URL_ALLOW_HOSTS` | 없음 | 있으면 이 호스트만 |
| `MEMENTO_ATTACHMENT_VISION_ENABLED` | `false` | 그림 설명 변환기(유료) |
| `MEMENTO_STT_COMMAND` | 없음 | 받아쓰기 명령 경로. 없으면 소리 첨부 거절 |

새 키는 저장소 규칙대로 `env.example`, `docker-compose.base.yml` 의 화이트리스트, 설정 문서에 함께 넣는다. 화이트리스트에 넣지 않은 키는 컨테이너에서 기본값으로 조용히 돈다.

## 15. 외부 사용자 관점

Memento 는 npm 으로 공개된 패키지이고, 우리 운영 말고도 설치해 쓰는 사람이 있다. 이 기능이 그들에게 바꾸는 점과 그대로 두는 점은 이렇다.

- `attachments` 를 쓰지 않으면 아무것도 바뀌지 않는다. 새 필수 의존이 없다. 기능이 꺼져 있으면(단계 2 기본) 인자를 주어도 `attachments_disabled` 로 거절하고 기억을 만들지 않는다.
- 변환기 바이너리(tesseract, whisper.cpp)는 각자 설치한다. 없으면 그 종류만 거절하고 설치 안내를 돌려준다. 패키지 크기를 키우지 않으려는 선택이다.
- docker 사용자는 첨부 받는 폴더 볼륨을 하나 더 연결해야 한다(compose 예시에 넣는다). 원격 서버 사용자는 파일을 서버 폴더에 올리는 길(동기화, scp)이나 URL 첨부가 필요하다. URL 첨부는 SSRF 위험 때문에 기본 꺼짐이라 켜는 법과 위험을 문서에 적는다.
- Windows 는 심볼릭 링크 검사 방식이 다르다(5.2). 경로 구분자와 드라이브 문자를 시험에 넣는다.
- 훅이 없는 클라이언트는 도구 설명과 인자 설명만 본다. `attachments` 의 설명 문구가 곧 사용법이므로 「첨부 받는 폴더 안의 파일 경로, 서버가 글로 바꿔 본문에 넣는다, 원본은 응답에 없다」를 짧게 적는다. `remember` 는 기본 노출 도구(core 4개)라 도구 목록 크기 상한(`toolset.spec.ts`)을 넘지 않는지 단계 2 에서 확인한다.
- 개인정보 기본값(12절)은 외부 사용자에게도 같다. 그림 설명을 켜면 원본이 Anthropic 으로 간다고 설정 설명에 적는다.

## 16. 주인이 정할 것

| 결정 | 추천 |
|---|---|
| 첨부가 있는 기억의 변환 글 공개 범위 | `privacy_scope` 를 `private` 으로 강제한다. 원본은 소유자만인데 그 내용을 옮긴 글이 `team`, `public` 으로 보이면 기본값의 뜻이 약해진다 |
| 토큰에 묶인 호출자의 받는 폴더 | owner 별 하위 폴더(5.1). 여러 에이전트가 한 서버를 쓸 때 남의 파일을 끌어가지 못하게 |
| 첨부 메타의 경로 | 이슈 본문은 「경로」를 싣는다고 했다. 이 설계는 서버 절대 경로 대신 보관 폴더 기준 상대 경로(`storage_key`)를 소유자에게만 싣는다(10.1). 원격 호출자에게 서버 폴더 구조를 드러내지 않으면서 같은 기계의 소유자는 원본을 연다 |
| 묶이지 않은 토큰의 소유자 범위 | `owner_id` 가 비어 있는 기억만 소유자로 본다(10.2). 원격 서버에서 묶이지 않은 토큰을 쥔 누구나 모든 첨부 메타를 보는 일을 막는다. 지금 운영 기억은 모두 `owner_id` 가 비어 있어 운영에는 바뀌는 것이 없다 |

## 17. 단계

| 단계 | 내용 | 끝났다고 보는 기준 |
|---|---|---|
| 0 | 이 설계 문서, 결정 기록, 용어 | 리뷰 통과, 이슈에 링크 |
| 1 | 13절 측정 | 변환기 기본값과 상한 확정, 이 문서 갱신 |
| 2 | `memory_attachment` 표와 마이그레이션, 트리거, `remember` 의 `attachments`(경로만, 그림 OCR, PDF 글 추출), 경로 검사, 보관 폴더, `recall` 메타와 권한 | 인자가 없으면 이전과 같음, 경로 탈출과 심볼릭 링크 시험, 권한 시험 |
| 3 | 받아쓰기, 정리 작업과 고아 정리, 백업에 보관 폴더 포함, URL 첨부(기본 꺼짐) | 기억을 지우면 원본이 남지 않음을 시험으로 확인, SSRF 주소 검사 시험 |
| 4 | 그림 설명 변환기(기본 꺼짐), 원본 열기 길 검토 | 켠 쪽과 끈 쪽의 검색 적중 비교 |

## 18. 아직 모르는 것

- CPU 에서 종류와 크기별 변환 시간(단계 1).
- 한국어 글자가 든 그림의 OCR 품질(단계 1).
- 경로 입력이 클라이언트와 배포 형태별로 실제로 어떻게 동작하는지(단계 1 의 손 확인 표).
- 소리 변환을 동기로 할지 비동기로 할지(7.3, 단계 1 숫자로 정함).
