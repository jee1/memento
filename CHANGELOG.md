# Changelog

이 파일은 Memento MCP Server 프로젝트의 모든 중요한 변경사항을 기록합니다.

형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.0.0/)를 따르며,
이 프로젝트는 [Semantic Versioning](https://semver.org/lang/ko/)을 준수합니다.

## [Unreleased]

<!-- 다음 릴리스에 나갈 항목만 둡니다. 릴리스 직후 아래 형식으로 버전 절을 만들고 이 절을 비웁니다. -->

## [2.3.20] - 2026-12-28

### Changed

- MCP SSE 연결 번호를 Streamable HTTP 세션과 같은 UUID 로 만든다 (#2179)
- SSE 연결의 메시지는 그 연결을 연 API 토큰으로만 받는다. 다른 토큰이 보내면 없는 연결과 같은 404 로 답한다 (#2182)
- 로컬 임베딩이 본문을 토큰으로 나누기 전에 앞의 65,280자까지만 남긴다. 모델에 넣는 창 16개의 상한은 그대로다 (#2187)

### Fixed

- HTTP 서버는 요청을 받기 전에 로컬 임베딩 모델을 올려, 재기동 직후 첫 `recall` 이 벡터 결과 없이
  답하지 않게 한다. 대기는 보통 10초까지이고, 모델 파일을 읽는 동안은 더 걸리기도 한다. 그만큼 기동이
  늦어진다. 기동 직후 메모리가 약 450MiB 늘며 `EMBEDDING_PROVIDER` 가 tfidf, openai, gemini 여도 같다.
  메모리 상한이 작은 컨테이너는 전에는 첫 임베딩 때, 이제는 기동 때 부족해진다.
  `MEMENTO_EMBEDDING_WARMUP_ENABLED=false` 로 끈다. 모델 올리기에 실패하면 다음 호출이 다시 시도한다 (#2177)

## [2.3.19] - 2026-12-26

### Added

- 첨부 복사본 보관의 바탕을 넣는다: 표 `memory_attachment` 와 `attachment_store_id`(마이그레이션 082), 보관 폴더와 그 아래 DB 마다의 하위 폴더, 하위 폴더의 주인 표지, 기억이 지워지면 복사본을 지우는 정리(기동 때, 10분마다, `wipe_memory` 직후). 기본은 꺼짐이고 `MEMENTO_ATTACHMENT_STORE_MAX_BYTES` 와 `MEMENTO_ATTACHMENT_STORE_DIR` 로 정한다. 켜도 아직 `remember` 가 복사본을 만들지 않는다. 받는 폴더의 원본은 지우거나 옮기지 않는다 (#1937)
- 그림 설명 작업 표(마이그레이션 081)와 기억 삭제 트리거, 그림 설명 예시 명령 `scripts/describe-image-client.mjs` 를 더한다. 기능은 아직 이어지지 않았고, 기존 DB 에는 빈 표 하나만 생긴다 (#1937)
- `remember` 에 설명 없이 붙인 그림을 운영자가 정한 명령(`MEMENTO_IMAGE_DESCRIBE_COMMAND`)이 보고 쓴 글을 기억 본문에 나중에 채운다. 글자가 없는 사진도 저장하고 말로 찾는다. 기본은 꺼짐이고, 그림은 그 명령에만 넘긴다. 상태는 `recall` 의 `attachments[].described` 에 보인다. 켜는 법은 `docs/examples/describe/README.md` (#1937)
- `remember` 가 스캔형 PDF 의 글 층 없는 쪽을 글자 인식으로 읽어 본문에 쪽 순서대로 넣는다. 기본은 꺼짐이고 `MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES`(0~12)로 켠다. 읽은 쪽과 빠진 쪽 수를 본문 끝 줄과 응답의 `ocr_pages` 로 알린다. docker 는 `mem_limit` 1.75g 이상을 권한다 (#1937)
- `memory_injection` 결과의 기억마다 저장 시각(UTC)을 붙이고, `remember` 가 그 행을 나중에 덮어쓴
  기억에는 갱신 시각도 붙인다. 예산이 빠듯해 시각 때문에 기억이 덜 실리게 되는 응답에서는 시각을 뺀다. 항목 제목 줄, 연관 기억 줄의 괄호 안,
  프로젝트 브리프 이름표의 글 모양이 바뀌므로 이 줄을 끝까지 맞춰 읽는 코드는 고쳐야 한다 (#2159)
- `MEMENTO_MEMORY_LINK=record` 를 켜면 같은 번호의 앞 기록이 있는 새 episodic 저장의 응답이 두 기록을 이을지 묻고,
  `link_memory` 로 받은 답을 텔레메트리에 번호와 판정만 남긴다. 기본값은 `off` 이고 이때 응답과 도구 목록은 그대로다 (#2176)

### Changed

- `CONSOLIDATION_MODE` 를 정하지 않았을 때의 기본값을 `summarize` 에서 `link` 로 바꾼다. 수면 정리가 비슷한 일화 기억을 요약하지 않고 `REFERENCES` 관계로 잇기만 한다. 이 값을 정하지 않은 기존 설치도 새 버전으로 올리면 바뀐다. 이미 만든 요약은 그대로 남는다. 요약을 계속 만들려면 새 버전으로 올리기 전에 `CONSOLIDATION_MODE=summarize` 로 정한다. 나중에 정해도 요약을 다시 만들지만, 그 사이 `link` 가 이은 일화 기억은 요약하지 않는다 (#1627)
- `CONSOLIDATION_MODE` 에 잘못된 값을 적으면 `summarize` 대신 `link` 로 동작한다. 경고는 전처럼 한 번 남긴다 (#1627)
- 첨부 변환 자식이 결과를 낸 뒤 끝나지 않아도 결과를 바로 돌려준다. 전에는 시간 상한까지 기다리다 실패했다 (#1937)
- 첨부 변환 패키지 설치 명령과 docker 첨부 빌드 인자가 `@hyzyla/pdfium` 3.0.1 을 함께 설치한다(약 13MB). 스캔형 PDF 의 쪽 글자 읽기가 쓴다 (#1937)
- 32KB 를 넘는 글로 된 도구 결과를 통째로 버리지 않고, 내용만 비운 기록으로 남긴다 (#1937)
- 쪽 글자 읽기를 켠 설치에서 글 층이 짧고(50자 이하) 그림이 쪽의 5% 이상인 PDF 쪽도 읽는다. 화면 인쇄본과 슬라이드처럼 제목만 글 층이고 본문이 그림인 쪽의 글이 들어간다. 읽은 글은 그 쪽 글 층 뒤에 붙고, 사진에서 나온 기호 줄과 글 층과 겹치는 줄은 버린다. 본문 끝 줄은 「(글 층이 없거나 짧은 쪽 N개 …)」 로 바뀌고 `ocr_pages` 는 그 쪽 수를 센다. 글 층이 충분한 PDF 와 기능을 끈 설치는 그대로다 (#2130)
- 쪽 글자 읽기에서 「5월 3일」, 「3만 원」 같은 숫자와 단위, 날짜 줄을 버리지 않는다. 글 층이 짧은 쪽은 배지 글자나 깨진 조각 때문에 줄 신뢰도가 내려간 문단 줄도 맞는 낱말이 셋 이상이면 남기고 깨진 조각만 뺀다. `remember` 응답의 PDF 항목에 글자 인식이 버린 줄 수 `ocr_dropped_lines` 를 더한다 (#2130)
- CLI `recall`, `remember`, `forget`, `memory_injection` 은 모르는 옵션, 옵션 이름 없는 값, 중복 옵션, `--name=값` 꼴, 종류가 맞지 않는 값을 버리지 않고 종료 코드 1로 끝낸다. 이런 값을 넘기던 스크립트는 고쳐야 한다 (#2150)
- 도구 옵션을 명령 이름 앞에 두면 버리지 않고 종료 코드 1로 끝낸다 (#2150)
- `--content-file` 에 빈 값을 주면 조용히 버리던 것을 종료 코드 1로 끝낸다 (#2150)
- `--content` 와 `--content-file` 을 함께 주면 `--content` 만 쓰던 것을 종료 코드 1로 끝낸다 (#2150)
- 도구가 `success:false` 를 돌려주면(첨부 저장 실패, 유사 기억 거절 등) CLI 는 결과를 출력하고 종료 코드 1로 끝낸다 (#2150)
- 성능 알림 검사(메모리, DB 크기, 조회 시간, CPU) 4벌을 규칙 표 하나로 합친다. 알림이 나고 풀리는 동작은 같다
  (#2163)
- 저장소 첫 화면과 npm 소개의 `README.md` 를 영어판으로 바꾸고 한국어판은 `README.ko.md` 로 옮긴다. `README.en.md` 는 `README.md` 를 가리키는 짧은 안내로 다음 npm 판까지 남고, `package.json` 의 `files` 에는 넣지 않지만 npm 이 `README` 로 시작하는 파일을 늘 담는다. `package.json` 의 `description` 도 영어로 바꾼다 (#2166)
- 본문이 같은 도우미 함수 복사본(수집 플래그, git scope, 글로벌 CLI 옵션 제거, 관리 라우트 쿼리, 임베딩 재시도 판정,
  진단 이벤트 쓰기)을 함수마다 한 곳으로 합친다. 동작은 같다 (#2169)
- Docker 실행 이미지에 컴파일 도구(python3, make, g++, cmake, build-essential, libsqlite3-dev)와 wget 을 넣지 않는다. 의존성은 별도 단계에서 설치해 결과만 옮긴다. `sqlite3` CLI 와 `git` 은 남는다
- `MEMENTO_STT_COMMAND`, `MEMENTO_IMAGE_DESCRIBE_COMMAND` 등이 컨테이너 안의 `python3` 나 `wget` 을 쓰던 설치는 그 명령이 실패한다. node 클라이언트나 옆 컨테이너로 바꾼다 (#2172)
- `memory_injection` 은 수면 정리가 만든 요약을 후보에서 빼고 다음 기억으로 채운다. `recall` 과 검색 결과는 그대로다. 요약의 내용 섞임을 고칠 때까지의 임시 조치다 (#2173)
- 글을 유니코드 꼴로 맞추는 규칙을 한 파일에 모으고, 한 글자에 붙는 결합 문자는 30개까지 맞춘다. 실제 언어의 글은 결과가 같고 저장된 글은 바뀌지 않는다 (#2178)

### Fixed

- 수면 정리 `link` 모드가 심사하지 않은 기억끼리 잇던 문제를 고친다. 판정기는 묶음의 기준 기억과 구성원을 견주는데 관계는 중요도가 가장 높은 구성원에 걸었다. 이제 관계도 기준 기억에 건다. 판정기를 끈 때에도 유사도를 견준 짝만 이어진다. 이미 이어진 관계는 바꾸지 않는다 (#1627)
- 첨부 변환이 30초를 넘으면 `remember` 가 오류로 끊기던 문제를 고친다. 도구 공통 상한 30초가 첨부 호출의 상한 300초보다 먼저 걸렸다. 첨부가 든 호출만 330초로 늘리고 다른 호출은 그대로다 (#1937)
- 첨부를 켠 설치에서 받는 폴더가 느리거나 멈추면 `recall`, `memory_injection`, 이웃, 연관 기억, 자원 읽기의 응답과 `remember` 응답의 연관 기억 위치 찾기가 함께 멈추던 문제를 고친다. 위치를 찾는 데 0.5초를 넘으면 첨부 칸만 빼고 돌려주고, 멈춘 동안 폴더를 확인하는 작업은 하나만 남긴다 (#1937)
- 그림 설명 예시 명령이 `--lang en` 일 때도 문장 가운데서 끊긴 글을 마지막 온전한 문장에서 맺고, 한자처럼 라틴 문자가 아닌 글자가 섞인 글을 끝 코드 65 로 버린다 (#1937)
- 플러그인 `.mcp.json` 과 `plugin.json` 이 릴리스 사이 기간에도 npm 에 발행된 서버 버전을 가리키게 하고, `check:version-sync` 가 플러그인 버전이 발행된 태그 목록에 있는지 검사한다(태그를 못 읽은 얕은 체크아웃은 루트와만 비교) (#2124)
- 받는 폴더가 응답하지 않으면 첨부를 붙인 `remember` 가 끝나지 않던 문제를 고친다. 파일을 열거나 읽는 일 하나가 10초 동안 돌아오지 않으면 `attachment_inbox_not_responding` 오류로 끝나고 기억은 저장되지 않는다. 다시 보내면 된다. 느려도 계속 읽히는 파일은 전처럼 저장된다. 파일을 열고 읽는 시간도 호출 전체 상한 300초를 지킨다 (#2149)
- CLI `memento remember` 가 `--attachments` 를 `remember` 도구로 넘긴다. `memory_id`, `update_mode`, `record`, `project_id` 처럼 도구 입력에 있는데 CLI 가 버리던 옵션도 넘긴다 (#2150)
- CLI 의 여러 값 옵션에 값 하나만 주어도(`--tags docker`) 적용하고, 쉼표나 숫자만 든 `--content`, `--query` 를 글 그대로 보낸다 (#2150)
- CLI 가 `--` 로 시작해도 옵션 이름 꼴이 아닌 값(`--- 제목`, `-- 메모`)을 값으로 받는다 (#2150)
- `--record`, `--attachments`, `--type core --key --value` 만 준 `remember` 와 `--query` 없는 core, vault `recall` 을 CLI 가 받는다. 첨부가 있는 호출은 30초에 끊지 않고 340초까지 기다린다 (#2150)
- `--attachments` 로 첨부를 넣은 명령줄도 세션 요약의 `from_attachment` 표시 대상으로 본다 (#2150)
- 받는 폴더가 응답하지 않으면 서버 기동, 복사본 정리, 종료, `wipe_memory` 가 끝나지 않던 문제를 고친다. 기동은 10초 뒤 경고를 남기고 뜨고, 첨부는 폴더가 돌아와 확인된 뒤부터 받는다. 종료는 폴더를 기다리지 않고 DB 를 닫고 포트를 놓는다. `wipe_memory` 는 기억을 지웠다고 답하고 남은 복사본 수를 `attachment_copies_left` 로 알린다 (#2153)
- 받는 폴더나 보관 폴더가 오류(권한 없음, 연결 끊김 등)를 내서 둘이 겹치는지 확인하지 못하면 복사본을 지우지 않고 다음 정리로 미룬다 (#2153)
- Anthropic 응답은 `stop_reason` 이 `end_turn` 일 때만 성공으로 센다. 다른 값은 그 값을 `failureReason` 에
  남기고 오류로 끝낸다 (#2155)
- 자동 망각이 살아 있는 요약의 원본 일화를 지우지 않는다. 살아 있는 semantic 기억이 `extracted_from` 으로 가리키는 episodic 은 소프트 삭제 후보에서 빠지고, 망각 통계의 후보 수도 같이 준다. 요약이 삭제되면 원본은 다시 후보가 된다. 이미 소프트 삭제된 기억과 `forget` 은 그대로다 (#2162)
- 검색어에서 영문, 숫자, 한글 밖의 글자가 지워지던 문제를 고친다. 일본어, 중국어, 키릴, 데바나가리 검색어와 `über`, `Köln` 같은 낱말이 낱말 검색에 그대로 들어간다. 띄어 쓰지 않는 글(일본어, 중국어 등)은 낱말 덩어리의 첫머리만 맞는다 (#2165)
- `@jee1/memento-client` 의 `normalizeQuery` 도 모든 언어의 글자를 남긴다 (#2165)
- 일본어, 중국어, 태국어 글자와 붙여 쓴 영문 낱말(`Dockerの再起動方法` 의 `Docker`)도 낱말 검색에서 찾는다. `getRankingVersion()` 값이 바뀐다 (#2165)
- `@jee1/memento-client` 의 `extractTagsFromContent` 가 모든 언어의 태그를 뽑는다 (#2165)
- 거부 게이트가 구간을 고를 때 쓰는 낱말 길이에 상한을 둔다 (#2165)
- 검색어 상한 순서를 낱말마다 한 번만 계산하고, 검색어 하나에 더하는 토막 수에 상한을 둔다. 상한에 걸리면 라틴/한글/숫자 낱말을 먼저 남긴다 (#2165)
- 낱말 하나가 만드는 색인 조각 수에 상한을 둔다. 결합 문자처럼 색인이 끊는 글자가 든 낱말은 앞 16자로 찾는다 (#2165)
- 관리자 이벤트 조회(`/admin/telemetry/events`)가 `event_type` 이 `agent.*` 나 `memory.injection.item_filtered` 일 때
  거르지 않고 전부 돌려주던 문제를 고친다 (#2176)

### Removed

- 부르는 곳 없는 `scripts/` 파일 5개를 지운다. Docker 이미지에 함께 실리던 `scripts/mcp-http-client.js`
  도 빠진다. npm 패키지에는 1.19.3 부터 1.30.0 까지 실렸고 1.30.1 에서 이미 빠졌다 (#2161)
- 시험만 부르던 `SearchCacheService`, `EmbeddingCacheService` 클래스를 지운다. `CacheService` 는 그대로다 (#2170)
- 부르는 곳이 없던 임베딩 벡터 재투영 서비스와 도우미 2개를 지운다. 모델을 바꿀 때 쓰는 재색인은 그대로다 (#2171)

### Security

- 개인 지식 Agent(`memento agent ask`, `/api/v1/agent` 의 run)의 답 재료에서 첨부가 붙은 기억을 뺀다. 검색 게이트, 관계 추출과 같은 규칙이라 로컬 모델에서도 빠지고, 빠진 자리는 검색 상위 100건 안의 보통 기억이 채운다. 쓰려면 `MEMENTO_ATTACHMENT_TEXT_EGRESS=true` 로 켠다. 그때도 첨부에서 읽은 글은 보내지 않는다. 지침 훅의 첨부 위치 줄은 「기억 <memory_id> 첨부 N (있음): "<경로>"」 모양으로 바뀐다 (#1937)
- 첨부가 붙은 기억(그림 설명, 받아쓰기, 글자 인식, PDF 글)의 본문을 검색 게이트, 관계 추출, 군집 판정과 요약, 대체 판정, 절차 추출의 모델로 보내지 않는다. 다른 기억을 판정할 때 옛 기억으로 함께 실리던 경우와, 첨부 기억을 근거로 이미 만들어 둔 요약, 첨부를 넣거나 첨부 기억을 읽은 에이전트 세션의 요약과 거기서 승격한 기억, 첨부 기억을 고쳐 쓰거나 되돌려 글이 옮겨진 기억도 막는다. 그래서 첨부 기억은 관계 연결, 묶기, 대체 후보에서 빠지고, 게이트를 켠 설치에서는 로컬 검색 점수로 남긴다. 예전처럼 보내려면 `MEMENTO_ATTACHMENT_TEXT_EGRESS=true`. 원격 임베딩은 아직 본문을 그 제공자로 보낸다 (#1937)
- 자동으로 붙는 기억에서 첨부에서 읽은 글(그림 설명, 받아쓰기, 글자 인식, PDF 글, 호출자 설명)을 뺀다. `memory_injection`, 훅의 자동 `recall`, 연관 기억, 이웃, 세션 시작 주입, MCP resources 가 그렇다. 첨부 종류와 함께 적은 본문은 남고(고쳐 쓴 첨부 기억은 종류만 남는다), `recall` 로 직접 찾으면 글이 그대로 나온다. 그 자리에는 읽을 수 있고 소유한 기억에 한해 원본 파일의 위치를 준다(개인 지식 Agent 의 문맥은 빼고). 클라이언트 SDK 의 자동 주입과 `memento-assistant` 는 새 판이 자동 검색임을 서버에 알리고 위치를 그린다. 받는 폴더의 사진, PDF, 녹음 파일을 도구로 연 에이전트 세션의 요약은 밖의 모델에 보내지 않는다. 브라우저 앱에서 SDK 를 쓰면 서버를 먼저 올린다 (#1937)
- 저장소 lockfile 의 `hono` 를 4.13.18 에서 4.13.28 로 올린다 (GHSA-mw99-gmf7-9h45, GHSA-fchq-xxfc-3c5m,
  GHSA-c3fr-c59r-vjqg, GHSA-j3r2-rrfw-mq2r, GHSA-w7f3-43qv-6mx9, GHSA-35wx-x9pq-979x, GHSA-wc4m-2pcm-27j4,
  GHSA-4g8q-x826-x59j, GHSA-mhwf-w6q6-q58w, GHSA-656w-x92q-369m, GHSA-586x-c76g-h528)
- 첨부 글 보내기를 끈 설치(기본)는 검색 질의에 첨부 덩어리 줄이 있으면 검색 게이트에 묻지 않고 로컬 검색
  점수로 결과를 정한다. 머리 줄 없이 옮겨 적은 글은 알아보지 못한다 (#2157)
- `@jee1/memento-client` 의 `axios` 범위 하한을 1.21.0 으로 올리고 저장소 lockfile 을 1.22.0 으로 올린다 (GHSA-6746-99mh-37fc)

## [2.3.18] - 2026-12-21

### Added

- 저장소 코드 1.19.3 ~ 1.22.0 으로 만든 DB 가 업그레이드 때 마이그레이션 004 (`anchor table already exists`) 에서 멈추던 것을 푸는 `npm run db:record-old-schema-baseline` 을 더한다. 기본은 확인만 하고 `--apply` 일 때 백업 뒤 그 판의 schema.sql 에 이미 든 마이그레이션의 기록만 적는다. 표나 칸이 일부만 있거나 다른 판의 DB 에는 아무것도 쓰지 않는다 (#2089)
- 대시보드 검토 대기열에서 소프트 삭제된 기억을 보고 한 건씩 되살린다 (#2007)
- 첨부 실패를 실패 코드와 종류(그림, PDF, 소리)만으로 남기고 운영 요약에 「첨부 실패」 수와 코드별 내역을 보인다. 경로, 파일 이름, 본문은 남기지 않는다 (#2110).

### Changed

- `MEMENTO_API_KEY` 가 없을 때 CLI 와 훅이 `ADMIN_API_KEY` 를 대신 보내는 방식은 3.0 에서 없어진다. 지금은 그대로 동작하고 stderr 에 한 줄로
  알린다. v2.0.0 업그레이드 1단계대로 같은 값을 토큰 secret 으로 쓰는 설치는 그 값을 `MEMENTO_API_KEY` 에도 넣고 `memento doctor` 로 확인한다 (#1901)
- 오래 이벤트가 없던 에이전트 세션의 정리(`ABANDONED` 로 닫고 세션 요약 기억 만들기)를 세션 요청 때가 아니라 HTTP 서버의 예약 실행 `agent_session_sweep` 이 기동 때와 15분마다 한다. 세션 16개씩 묶어 처리하고 묶음 사이에 다른 요청에 답한다. 배치 작업을 끈 설치에서도 돈다
- 에이전트 세션의 주입 기록과 내보내기가 그 세션의 기록만 싣도록 정리했다
- HTTP 본문(`/mcp`, `/messages`, `/tools`, `/api/v1/agent` 등), WebSocket 메시지, JSON 을 글로 받는 도구 인자(`steps`, `trigger_conditions`, `reflection_notes`, stdio 포함)의 JSON 은 64겹까지 중첩할 수 있다. 넘으면 HTTP `400`(에이전트 API 는 `INVALID_PAYLOAD`), WebSocket JSON-RPC `-32600`, 도구 호출 `-32602` 로 답하고 처리하지 않는다. `observations:ingest` 묶음은 이벤트마다 보고 넘는 이벤트만 `INVALID` 로 답한다. transcript 가져오기는 줄마다 같은 상한을 본다 (#2066)
- WebSocket 메시지는 HTTP 본문과 같이 1MB 까지 받는다 (#2066)
- agent 와 project 를 함께 묶은 API 토큰은 자동 세션 주입(세션 시작, pre-compact)에서 자기 agent 의 기억만 받는다. 같은 project 의 다른 agent 가 남긴 `team`, `public` 기억과 owner 가 없는 기억(project 에만 묶인 토큰이 쓴 기억 등)은 더 이상 자동으로 주입되지 않는다. 저장된 기억은 지우지 않고, `recall` 과 `memory_injection` 결과는 그대로다. project 에만 묶인 토큰과 묶이지 않은 토큰은 바뀌지 않는다 (#2074)
- 기억이 없는 DB 에서 검색할 때마다 남던 FTS5 「데이터가 없음」 경고가 사라진다. 검색 결과는 같다 (#2104)
- Docker 이미지 빌드가 코드만 바뀐 경우 의존성 설치 층과 소유권 변경 층을 다시 만들지 않는다. 이미지 안 파일의 주인과 권한은 그대로다 (#2120).
- semver 를 7.8.6 으로 올린다. sharp 와 설치 도구가 끌어오는 의존이며 CVE-2026-137201 대응

### Fixed

- ground truth 생성(`quality:ground-truth:generate`)과 검색 후보 생성(`quality -- benchmark candidates`)이 대상 DB 를 읽기 전용으로 연다.
  마이그레이션을 돌리지 않고, DB 가 없거나 대기 중인 마이그레이션이 있으면 안내하고 끝난다 (#1878)
- 새로 만든 DB 의 `relation_type_registry` 기본 행이 마이그레이션 038 이 쓰는 9행과 같아진다(`VERSION_OF` 가 생기고 설명, 적용 타입, 가중치가 038 과 같다). 1.29.0 부터 이 수정 전까지의 판으로 새로 만든 DB 는 옛 8행이 남는다. 실행 코드는 이 표를 읽지 않아 동작은 바뀌지 않는다. 스키마 비교(`scripts/compare-db-schema.ts`, 업그레이드 시험)가 CHECK, UNIQUE, FK 제약, 트리거 본문, 가상 표 정의까지 보고, 업그레이드 시험은 기본 행도 본다 (#1882)
- 마이그레이션이 실패하는 기동을 되풀이해도 내용이 같은 DB 백업이 쌓이지 않는다. 손상 DB 복구 스크립트는
  embedding 이 NULL 인 행도 건너뛴 수에 넣는다 (#1888)
- `reindex-embeddings` 가 벡터 표의 주인 없는 행을 지우고 결과의 `orphanVecRowCount` 에 건수를 낸다. `--dry-run` 은 세기만 한다.
  서버의 maintenance 재색인도 같다. 옛 임베딩 명령을 돌렸던 DB 에서 손으로 SQL 을 칠 필요가 없다. `--only-truncated` 는 지우지 않는다 (#1893)
- `db:residue -- cleanup-embeddings --apply` 가 vec0 오류 없이 지운다.
- `db:fix-trigger` 는 없는 트리거를 만들고 vec 표를 `memory_embedding` 기준으로 다시 채운다 (#1894).
  넣을 수 없는 행은 건너뛰고 id 를 알린 뒤 exit 1 이다. `db:residue` 의 조회 모드는 DB 를 고치지 않고, `--apply` 는 대기 중인
  마이그레이션을 먼저 적용한다.
- CLI 의 인증 실패 안내를 「키 없음」, 「키가 `MEMENTO_API_TOKENS` 에 없음」, 「토큰 권한 부족(scopes, agent_id, project_id 바인딩)」으로
  나눈다. agent 에 묶은 토큰의 `memento status`, `demo` 가 키가 틀렸다고 안내하던 문제를 고친다. 훅도 401 을 받으면 stderr 에 원인을 적고,
  서버가 준 글은 출력 전에 정리한다 (#1901)
- HTTP sidecar 에서 `MCP_SERVER_PORT=0`(빈 포트 자동 선택)이 `PORT_INVALID` 로 기동에 실패하던 문제를 고친다 (#1901)
- 관리 API 가 `mem_<UUID>` 꼴 id 의 기억을 400 으로 거절하지 않는다 (#2007)
- 타이머에 쓰는 ms 설정이 하한보다 작으면 경고하고 기본값으로 되돌린다. 하한은 `WAL_CHECKPOINT_RETRY_BACKOFF_MS` 만 0(즉시 재시도는 그대로), `DIAGNOSTICS_INTERVAL_MS`, `SEARCH_REJECTION_GATE_TIMEOUT_MS`, `PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS` 는 1 이다. `ops-report` 의 `--timeout-ms` 는 타이머 상한(2147483647)을 넘으면 거부한다 (#2046)
  - 업데이트 주의: `SEARCH_REJECTION_GATE_TIMEOUT_MS=0` 이나 `PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS=0` 으로 두었던 설치는 이전에 호출이 즉시 끊겨 사실상 꺼져 있었다. 이제 기본값(1500, 10000)으로 실제 호출이 나가 비용이 생긴다. 영향은 게이트를 켰거나 절차 추출이 `llm_first` 인 설치에만 있다. 끄려면 `SEARCH_REJECTION_GATE=off`, `PROCEDURAL_EXTRACTION_STRATEGY=rule_only` 를 쓰고, 대시보드에 같은 설정이 있으면 env 보다 우선하므로 대시보드에서 바꾼다.
- 관리, 품질, 앵커 지도 API 와 유지보수 작업의 실패 응답 문구를 정리한다
- 관리 API 의 잘못된 입력은 400, 없는 기억의 wipe 는 404 로 답한다. 임베딩 마이그레이션과 introspection heal 의 입력 오류도 200 이 아니라 400 이다
- 서버 내부 실패 응답은 원인 문구와 stack 대신 고정 문구를 준다. 원인은 서버 로그에서 본다
- 감사 기록의 도구 이름과 action, 주입 기록을 되읽을 때의 token_used, 도구 요청의 owner 적용 판정이 더 정확해진다
- 좁은 화면의 검토 대기열에서 미리보기 상자가 필터를 가리던 문제를 고친다. 고른 행이 없으면 미리보기 상자를 보이지 않는다 (#2065)
- `forget`, `pin`, `unpin`, `feedback` 도구의 입력 스키마와 `memento://memory/<id>` 출처가 `mem_<UUID>` 꼴 기억 id 를 받는다 (#2067)
- 세션 주입(세션 시작, pre-compact)이 owner 없이 시작한 세션에서 owner 없는 private 기억을 빼던 문제를 고친다. `project_id` 에만 묶인 토큰은 자기가 저장한 기억을 묶인 project 안에서 받는다. owner 를 주지 않은 묶이지 않은 세션도 같은 세션, process, project 의 owner 없는 기억을 받는다. owner 없는 세션의 주입 검색에서 private 기억과 project 밖 public 기억은 owner 없는 것만 대상으로 한다. project 안 team, public 공유는 그대로다. 그래서 묶이지 않은 owner 없는 세션은 project 밖에 있는 다른 owner 의 public 기억을 더 이상 받지 않는다. `owner_id` 를 빈 문자열로 저장한 기억도 owner 없는 기억으로 보므로, 그중 project 없는 기억은 owner 없는 세션의 주입에서 빠진다(같은 session, process, project 의 행과 `recall` 결과는 그대로다) (#2071)
- 묶인 토큰의 도구 호출은 처리기가 받는 꼴(펼치고 NFC 로 맞춘 인자)의 owner, project 값을 묶인 범위와 대조한다. 묶인 project 와 다른 project 값은 400 이고, 묶인 project 는 NFC, NFD 어느 꼴로 줘도 같다. owner scope 가 `strict`, `warn` 일 때 `/tools` 의 owner scope 도구는 최상위에 채운 토큰의 agent 를 쓴다 (#2071)
- 묶인 토큰 호출의 감사 기록은 토큰의 바인딩만 적는다. 인증 단계에서 거절된 요청도 같고, `target_uri` 의 owner 칸은 그 행의 `owner_id` 와 같은 값(owner 가 없으면 `default`)이다. wipe 의 감사 actor 도 묶인 범위를 따른다. 토큰을 확인한 뒤 거절한 요청의 감사 actor 는 토큰 id 다. 묶이지 않은 호출의 도구 감사 행은 펼친 인자의 owner 를 적는다 (#2071)
- 도구 실패 응답과 배치, 관계 도구 결과의 문구를 정리한다
- 호출자가 고칠 입력 오류는 400(JSON-RPC -32602), 없는 기억은 -32602 (REST 는 404), 설정으로 꺼 둔 wipe 는 403 으로 답한다. 전에는 500(-32603)이었다
- WebSocket 에 JSON 이 아닌 메시지를 보내면 `Parse error`(-32700)로 답한다 (#2072 후속)
- 검토 대기열의 단건 실패 알림을 화면 읽기 프로그램이 한 번만 읽는다
- 좁은 화면에서 키보드로 행을 고르면 초점이 미리보기로 옮겨 가고, 목록으로 돌아가는 단추가 생긴다
- 검토 대기열의 체크박스 칸은 어디를 눌러도 선택이 바뀐다
- 접두 없는 UUID 기억을 forget, pin, unpin, feedback 의 입력 스키마와 memento://memory 출처 검사가 받는다 (#2079)
- 도구 정의 글자 상한을 지키려고 feedback 의 `helpful` 칸 설명을 뺐다 (#2079)
- 세션 주입(세션 시작, pre-compact)이 같은 owner 의 다른 project 기억이 많을 때 project 없는 자기 기억을 빼던 문제를 고친다. 주입 검색은 project 없는 기억을 따로 찾는다. 빈 문자열 project 도 project 없음으로 본다. 고를 수 없는 다른 project 의 private 기억은 검색하지 않으므로 주입 제외 목록에도 더는 나오지 않는다. 검색 기각 게이트를 켠 설치에서는 project 없는 기억과 세션 project 기억을 따로 판정하므로, 전에 다른 기억과 한 묶음으로 통과하던 기억이 빠지기도 하고 게이트 호출이 주입 한 번에 최대 5회에서 6회로 는다. 게이트를 끈 설치는 이 판정이 바뀌지 않는다 (#2080)
- 깨진 JSON 본문에 MCP HTTP 경로는 JSON-RPC Parse error 로, 나머지 REST 경로는 정해진 문구로 답한다. 파서 문구와 보낸 글은 응답과 로그에 싣지 않는다
- WebSocket 응답의 id 는 문자열, 숫자, null 만 쓴다
- `X-Memento-Agent-Id`, `X-Agent-Id` 헤더의 비 ASCII agent id 를 percent-encoding 으로 받는다. 서버는 `X-Memento-Project-Id` 와 같은 규칙으로 풀되, agent id 는 `owner_id`, `agent_id` 인자처럼 Unicode 꼴을 바꾸지 않는다. 토큰에 묶인 agent 와의 비교, 기억의 owner, 감사 기록이 모두 풀린 값을 쓴다. 이미 비 ASCII 바이트가 든 값과 풀어도 ASCII 인 값은 전과 같다. 업그레이드 안내: UTF-8 로 풀리는 percent-encoding 문자열을 그대로 agent 이름으로 쓰던 클라이언트는 이제 풀린 이름으로 기록되고, 옛 이름으로 저장된 기억은 `owner_id` 인자에 옛 문자열을 줘야 닿는다. 토큰의 `agent_id` 를 그런 문자열로 묶었다면 두 길이 있다. 옛 기억을 그대로 쓰려면 토큰은 두고 agent 헤더를 보내지 않는다(묶인 토큰은 헤더 없이도 토큰의 agent 로 기록된다). 풀린 이름으로 바꾸면 옛 이름의 기억은 그 토큰에서 보이지 않는다. `npm run deploy:docker` 의 배포 점검은 agent 에 묶인 토큰이면 agent 헤더를 보내지 않는다 (#2083)
- agent 와 project 가 함께 묶인 토큰으로 세션의 주입 기록을 되읽을 때, 주입한 project 없는 자기 기억이 고른 항목과 제외 항목에 빠지지 않고 나온다. 되읽기와 제외 목록 기록이 세션 주입과 같은 범위 판정을 쓴다 (#2086)
- FTS 검색이 실패하거나 FTS 표를 못 써 LIKE 로 찾을 때, 마이그레이션 006 이 끝난 DB 도 reflection_notes 를 함께 찾는다. 예전에는 006 상태가 completed 이면 LIKE 길에서 reflection_notes 를 빼 그 칸에만 있는 낱말을 놓쳤다. 006 이 돌지 않은 새 DB 에서 검색마다 남던 reflection_notes 폴백 경고도 없앴다. FTS 가 정상일 때의 검색 결과와 순위는 그대로다. 환경 변수 `MEMENTO_FTS5_FALLBACK_ENABLED` 는 더 쓰이지 않는다. 남아 있어도 해가 없다 (#2090)
- `db:residue`, `quality:agent-integration:release-gate`, `db:pre-docker-deploy` 의 호스트 백업 판정도 다른 명령처럼 현재 폴더의 `.env` 에 있는 `DB_PATH` 를 읽는다. 환경 변수가 있으면 환경 변수를 쓴다.
  `.env` 의 `DB_PATH` 가 기본값과 다르면 여는 DB 가 전과 달라진다. `scripts/` 의 쓰기 명령은 여는 DB 경로를 stderr 에 낸다 (#2093)
- DB 를 쓰기 전에 만드는 백업과 손상 DB 격리 사본, 새로 만드는 그 폴더가 원본 DB 와 그 부모 폴더(기본은 DB 폴더)의 접근 범위를 넘지 않는다. 백업을 되돌려도 DB 파일의 접근 범위가 그대로다. 파일 시스템이 접근 범위를 바꾸지 못해도 백업과 복원은 실패하지 않는다 (#2100)
- Claude Code, Codex 훅이 권한 부족(403)을 `SERVER_UNAVAILABLE` 로 적던 문제를 고친다. 401, 403 은 `AUTH_FAILED` 로 적고 stderr 에 원인을 안내한다.
  지침 recall 이 403 을 받아도 같은 안내를 낸다(Cursor 포함) (#2103)
- Memento 형식이 아닌 401, 403(다른 프로그램, 프록시)은 토큰 안내 대신 서버와 port 를 확인하라고 안내한다. 훅과 `memento status`, `demo`, `doctor` 는 이 경우를 `SERVER_UNAVAILABLE` 로 적는다 (#2103)
- Docker 이미지 안에서 `npm run db:check-migration`, `reindex-embeddings`, `telemetry`, `ops-report` 가 돈다. 네 명령은 빌드된 진입점을 부르고, 빌드하지 않은 저장소에서는 먼저 빌드하라고 알린다. `db:check-migration` 과 `reindex-embeddings` 에 `--help` 를 더했다 (#2091, #2105)
- ground truth 생성과 검색 후보 생성이 잘못된 옵션(모르는 옵션, 빈 값, 숫자 아닌 값, 질의 없는 `--strategy search`)과 텍스트 검색 실패에 exit 1 로 끝나고 파일을 쓰지 않는다. 벡터 검색 실패는 전처럼 텍스트 결과만으로 파일을 쓴다.
- ground truth 생성이 삭제되거나 대체된 기억을 정답 후보와 자동 질의에서 뺀다.
- 검색 후보 생성은 `corpus.jsonl` 이 없거나 검색 결과가 corpus 와 하나도 맞지 않으면 실패한다 (#2107)
- Docker 컨테이너를 다시 띄운 뒤 그림, PDF, 소리 첨부가 `attachment_conversion_failed` 로 실패하던 문제를 고쳤다. 시작 스크립트가 데이터 폴더 안의 권한을 바꾸지 않고(서버 사용자 것인 DB 파일에 빠진 주인 쓰기 비트만 되돌린다), 이미 넓어진 첨부 임시 폴더는 서버가 0700 으로 되돌린다 (#2109, #2111).
- Docker 시작 스크립트가 데이터 폴더의 주인을 기동마다 컨테이너 사용자로 바꾸지 않는다. root 로 띄우면 서버가 만든 파일이 root 소유로 남는다. 데이터 폴더에 쓸 수 없거나 DB, `-wal`, `-shm`, 서버가 쓰는 폴더(`tmp`, `backups`, `quarantine`)의 주인이 다르면 그 파일과 고치는 명령을 기동 로그에 적는다. 서버를 띄우는 사용자를 바꾸는 설치(예: root 에서 기본 uid 1001 로)는 서버를 멈춘 뒤 데이터 폴더 전체의 주인을 새 사용자로 한 번 맞춘다: `docker compose run --rm --no-deps --user 0 --entrypoint chown memento-mcp-server -R 1001:1001 /app/data` (#2109, #2111).
- Docker 서버를 root 로 띄워 쓰던 설치는 올린 뒤 서버를 멈추고 데이터 폴더 전체의 주인을 한 번 맞춰야 첨부가 된다.
  예전 시작 스크립트가 기동마다 데이터 폴더의 주인을 uid 1001 로 바꿔 놓았기 때문이다:
  `docker compose run --rm --no-deps --user 0 --entrypoint chown memento-mcp-server -R 0:0 /app/data` (#2109, #2111).
- Docker 설치에서 DB, `-wal`, `-shm` 을 링크로 둔 경우 시작 스크립트는 빠진 쓰기 비트를 자동으로 되돌리지 않는다. 쓸 수 없으면 기동 로그에 링크 대상을 적는다 (#2115).
- `db:check-trigger`, `db:fix-trigger`, `db:residue`, `db:vacuum`, `db:record-old-schema-baseline` 이 빌드된 진입점을 불러 Docker 이미지 안에서도 돈다. 저장소에서는 먼저 `npm run build` 가 필요하다. `db:check-trigger`, `db:vacuum` 에 `--help` 를 더했다. 전에는 `db:vacuum -- --help` 도 VACUUM 을 돌렸고, `db:fix-trigger -- --help` 는 vec 표를 다시 채웠고, `db:check-trigger -- --help` 는 검사를 돌렸다. 이제 세 명령 모두 도움말만 낸다. `db:vacuum` 은 전에 없는 DB 경로를 받으면 빈 DB 를 만들고 성공으로 끝났다. 이제 `DB 파일이 없습니다` 와 함께 1 로 멈춘다 (#2091, #2114).
- npm 패키지를 npx 나 프로젝트 의존성으로 설치할 때 postinstall 이 패키지 폴더 안에서 `npm install` 을 다시 돌려 devDependencies 까지 약 395개, 1.3G 를 더 깔던 문제를 고쳤다. 설치본의 postinstall 은 Node 버전 확인, 네이티브 모듈(`better-sqlite3`, `sqlite-vec`) 확인과 재빌드, DB 초기화만 한다. 패키지 폴더 안에 `data/`, `start-*.sh` 를 만들지 않고, 쓰지 않던 `.env` 단계와 저장소용 안내(`npm run dev` 등)를 뺐다. 저장소 체크아웃의 `npm install`, `npm run setup` 은 그대로다 (#2119).
- 네이티브 모듈은 npm 이 끌어올린 자리에서 재빌드한다. 재빌드 뒤에도 `better-sqlite3` 가 로드되지 않으면 `cd <프로젝트> && npm rebuild better-sqlite3` 처럼 고칠 명령을 알리고 DB 초기화 전에 설치가 실패한다. `better-sqlite3` 를 아예 찾지 못하면 `npm install memento-mcp-server` 로 다시 설치하라고 알리고 설치가 실패한다(전에는 패키지 폴더 안에서 의존성을 다시 깔았다) (#2119).
- 이전 버전이 만든 중첩 `node_modules` 는 새 버전으로 올릴 때 npm 이 패키지 폴더를 바꾸면서 지운다. npx 캐시에 남은 이전 버전은 `npm cache clean --force` 나 npx 캐시 폴더(`~/.npm/_npx`)를 지워 정리한다 (#2119).

## [2.3.17] - 2026-12-16

### Added

- 운영자가 `POST /api/v1/maintenance/rejection-gate-baseline` 로 임계값을 바꾸지 않고 기각률 드리프트 기준을 다시 잡는다. 판정기 입력이나 모델이 바뀐 뒤 옛 참조가 맞지 않을 때 쓴다. 참조는 7일 창 뒤 채워지고 그 전 판정은 `reference_pending` 이다. 규모 알림 기준은 바뀌지 않는다 (#2054)

### Changed

- 라이브러리 내부 정리(배포 서버의 동작은 같다): 메타 메모리 통계 조회는 묶인 호출의 범위를 limit 과
  `total_count` 앞에 걸고, 호출처가 없던 knowledge vault 의 활성 항목 전체 조회는 지운다 (#2038)
- `package.json` 의 bin 경로에서 `./` 를 떼어 `npm publish` 의 bin 경고를 없앤다
- `MEMENTO_PROJECT_SCOPE_ENABLED` 를 켠 설치에서 project 에만 묶인 API 토큰은 업그레이드 전에 owner 를 주고 시작한 세션에 더 쓰지 못하고 409 를 받는다.
  그 세션은 DELETE 로 닫고 새로 시작한다. 읽기와 DELETE 는 그대로다 (#2053)

### Fixed

- `recall` 응답의 introspection 힌트를 호출 범위에 맞춘다. 묶이지 않은 호출의 응답은 그대로다
- 도구 응답의 통계와 갱신 오류를 호출 범위에 맞춘다. 묶이지 않은 호출의 응답은 그대로다
- 묶인 토큰의 쓰기를 호출 범위에 맞춘다. project 에만 묶인 토큰은 쓰는 도구에서 `owner_id`, `agent_id` 를 받지 않는다(400). `/api/v1/agent` 쓰기는 403 이다. 이 토큰이 만든 기억과 기록에는 owner 가 없다. 묶이지 않은 호출과 project 범위를 끈 설치는 그대로다
- 기각 게이트가 `limit` 이 10 보다 작은 호출에서 후보 2~3개만 보고, 긴 기억은 앞 300자만 보고 결과를 모두 비우던 것을 고친다. 판정은 융합 상위 10건으로 하고 통과한 뒤 `limit` 으로 자른다. 긴 본문은 같은 글자 수 상한 안에서, 뒤에 질의 낱말이 겹치는 곳이 있으면 앞 절반과 그 구간을 함께 판정기에 넘긴다. 게이트를 켠 설치에서 `limit` 10 미만 호출은 판정기 입력이 늘고 결과 순서가 `limit: 10` 호출의 앞부분과 같아진다 (#2003)
- 주기나 타임아웃 ms 설정이 2147483647(약 24.8일)을 넘으면 타이머가 1ms 마다 돌던 문제를 고쳐, 경고하고 상한으로 맞춘다 (#2005)
- `scripts/forgetting-dry-run.ts` 는 삭제 상한 값이 1~999999 정수가 아니면 기본값으로 돌지 않고 멈춘다 (#2005)
- `memento connect project` 가 한글 같은 비 ASCII 폴더 이름을 깨진 `project_id` 로 보내던 문제를 고칩니다. 서버를 먼저
  업그레이드해 재시작한 다음 저장소에서 `memento connect project` 를 다시 실행하세요. 그때부터 새 `project_id` 를 쓰고,
  옛 값으로 저장된 기억은 그대로 남습니다. 헤더에 percent-encoding 한 비 ASCII 값을 직접 적어 쓰던 설정은 이제 풀린
  이름으로 읽힙니다. 토큰의 `project_id` 를 인코딩 문자열로 묶었다면 풀린 이름으로 바꾸세요 (#2037)
- HTTP 감사 기록이 잘못된 percent 인코딩 경로의 도구 이름을 받은 그대로 적는다. 응답 뒤 감사 기록이 실패해도 기록 실패로만 남긴다
- `/mcp`, `/messages`, WebSocket 이 형식이 어긋난 요청을 처리하다 실패하면 응답 전이면 500 으로 답하고, 아니면 기록만 남긴다

### Security

- 묶인 API 토큰이 `/api/v1/agent` 세션을 다룰 때 범위 검사를 강화했다 (#2053)
- 묶인 API 토큰의 범위 인자 처리와 세션 주입 응답의 범위 검사를 정리했다
- 묶인 API 토큰의 세션 주입은 토큰 범위 안에서 고른다. agent 에만 묶인 토큰은 자기 기억을, project 에 묶인 토큰은 그 project 의 기억과 project 없는 자기 기억을 받는다(project 에만 묶인 토큰은 project 없는 기억을 받지 않는다). 주입 건수가 전보다 줄기도 한다

## [2.3.16] - 2026-12-14

### Added

- `remember` 가 소리 첨부(WAV, FLAC, OGG, MP3, M4A)를 받아 기억을 바로 만들고 받아쓰기 작업을 대기열에 넣는다. 크기와 길이 상한(`MEMENTO_STT_MAX_BYTES`, `MEMENTO_STT_MAX_SECONDS`), 같은 소리 다시 보내기 막기, `recall` 첨부 칸과 주입 줄의 받아쓰기 상태를 더한다. 받아쓰기 명령(`MEMENTO_STT_COMMAND`)을 두지 않은 기본 설치는 소리를 받지 않고, 첨부가 꺼진 설치의 동작은 그대로다 (#1937)
- docker 설치에서도 소리 첨부를 받아쓴다. 받아쓰기 사이드카 예시(`docs/examples/stt/` 의 `stt_sidecar.py`, `Dockerfile`)와 따로 켜는 compose 예시 `docker-compose.stt.example.yml` 을 더하고, `MEMENTO_STT_COMMAND` 로 쓰는 클라이언트 `scripts/stt-http-client.mjs` 를 꾸러미에 넣는다(새 의존 없음). 사이드카는 호스트 포트 없이 internal 망에만 붙고 `mem_limit` 7g 다. 기본 compose, Dockerfile, 받아쓰기를 켜지 않은 설치의 동작은 그대로다 (#1937)
- 소리 첨부 받아쓰기의 작업 표와 소리 sha256 표(마이그레이션 079), 기억 삭제 트리거를 더한다. 기능은 아직 꺼졌고, 기존 DB 에는 빈 표 둘만 생긴다 (#1937)
- 소리 첨부 받아쓰기를 실제로 돌린다. `MEMENTO_STT_COMMAND` 명령을 셸 없이 띄우고(허용한 env 만 넘김, 낮은 우선순위, 시간 상한 `MEMENTO_STT_TIME_FACTOR`), 받아쓴 글을 기억 본문의 「받아쓰는 중」 줄 자리에 넣고 임베딩과 관계 추출을 다시 돈다. 실패하면 본문에 실패 코드 줄이 들어가고 `job_run` 에 `attachment_transcription` 한 줄이 남는다. 명령 예시와 설치 문서는 `docs/examples/stt/` 다. 명령을 두지 않은 설치의 동작은 그대로다 (#1937)
- 관리자 API 로 유예 중인 소프트 삭제 기억을 보고(`GET /admin/forgetting/soft-deleted`) 한 건씩 되살린다(`POST /admin/forgetting/soft-deleted/{id}/undelete`). 되살릴 때 지금 임베딩 제공자로 다시 임베딩하고 되살린 시각을 쓰임으로 남겨 다음 망각 정리가 곧바로 다시 지우지 않는다. 영구 삭제된 기억은 410 `purged` 로 답한다 (#2004)

### Changed

- Docker Node 기반 이미지를 24.24.0 으로 올린다. Node 보안판 반영 (#1444)
- 받아쓰기 기본 예시(`docs/examples/stt/stt.py`)가 받아쓴 segment 를 내보내기 전에 끝에 지어낸 줄(「한글자막 by …」, 「감사합니다」 한마디 등)을 거른다. 기본과 `--light` 가 같은 함수(`drop_tail_hallucinations`)를 쓰고 `--no-tail-filter` 로 끈다. 공개 자료 대상 측정에서 기본 예시는 599개 중 16개(2.7%)에 끝 줄이 붙었고 거르기로 새 표본 149개 중 5개가 0개가 됐다. 서버 코드, 받아쓰기 옵션, 명령 계약은 그대로다 (#1937)
- 망각 정리(`cleanup` 잡)는 서버 재기동 직후 바로 돌지 않는다. 마지막 성공 실행 + 정리 주기(기본 24시간) 시각에 첫 실행을 하므로 하루 여러 번 배포해도 실행당 소프트 삭제 상한이 배포 횟수만큼 곱해지지 않는다. 성공 기록이 없거나 주기가 지났으면 기동 직후 돈다. 수동 정리(`cleanup_memory`, `POST /admin/memory/cleanup`)와 다른 잡은 그대로다 (#2000)
- 소프트 삭제 상한은 망각 점수가 같으면 `memory_id` 순으로 정한다. `scripts/forgetting-dry-run.ts` 는 환경 변수가 빈 문자열이어도 상한을 해제한다 (#2000)
- 망각 정리는 한 번에 `FORGETTING_MAX_SOFT_DELETES_PER_RUN`(기본 100)건까지만 망각 점수가 높은 순으로 소프트 삭제한다.
  working TTL 삭제는 세지 않는다. 남은 후보 수는 `summary.remainingCandidates` 와 `job_run` 상세에 남고 다음 정리가 이어서 지운다.
  `POST /admin/memory/cleanup` 응답에 `remaining_candidates` 가 붙는다 (#2000)
- 의존성 보안판 반영(protobufjs)
- 실패에서 배운 절차 기억(reflexion)의 조회에 owner, project 범위를 건다. reflexion 이 만든 절차 기억은 호출한 owner, project 로 저장하고, 자동 병합은 같은 범위에서 reflexion 이 만든 절차 기억에만 한다. remember 로 저장한 절차 기억은 자동 병합하지 않는다. 이 변경 전에 reflexion 이 만든 절차 기억은 표시가 없어 자동 병합 대상에서 빠지고, 같은 작업의 다음 실패는 새 절차 기억으로 시작한다
- project 에 묶인 API 토큰은 project 가 비어 있는 기억을 다루지 않는다. 그런 기억은 묶이지 않은 토큰으로 다룬다
- project 에만 묶인 API 토큰은 앵커와 core, vault 기억을 다루지 않는다. 이 기억은 agent 기준이라 project 칸이 없다
- agent 에 묶인 API 토큰의 memory_injection 자동 앵커는 그 agent 의 슬롯을 쓴다. 앵커 조회는 토큰 범위 안 기억을 가리키는 슬롯만 보인다
- agent 에 묶인 API 토큰의 core, vault 기억은 그 agent 칸에 저장하고 거기서 읽는다. 묶이지 않은 토큰과 stdio 는 지금처럼 운영자 기본 칸 `default` 를 쓴다
- 토큰 범위 밖이라 거절하는 앵커 설정과 core, vault 저장은 -32003(REST 403)으로 답한다. 토큰 범위 거절 문구 앞에 붙던 `MCP error -32003:` 은 뗀다
- vite 를 8.3.8 로 올린다. vitest 가 끌어오는 개발 도구이며 CVE-2026-140097 대응

### Fixed

- 빈 DB 를 두 프로세스가 거의 동시에 처음 초기화할 때 한쪽이 `duplicate column name: origin_source` 로 기동에 실패하던 문제를 고친다. 새 DB 의 `schema.sql` 적용과 마이그레이션 기준선 기록을 한 쓰기 잠금 안에서 한다 (#1976)
- 옛 프롬프트 판이 낸 미적용 확정 대체 후보를 자동 적용하지 않고, 자동 적용이 켜진 동안 스캔이 남는 예산 안에서 지금 판으로 다시 판정한다 (#1982)
- 대체 후보 검토 목록에서 부분 대체(`partial`)로 잘못 내려간 쌍을 사람이 확인하고 통째 대체로 승인할 수 있다. 자동 적용은 그대로 `partial` 을 적용하지 않는다 (#1983)
- 대체 판정 프롬프트가 v5 가 된다. 새 기억이 옛 사실을 다른 문장으로 다시 적은 쌍을 부분 대체로 내리던 것을 줄인다. 이전 판(v4)의 미기각 부분 대체 판정은 스캔이 남는 예산으로 다시 판정한다 (#1983)
- 2.3.15 이하가 처음 DB 를 만들다 표만 남기고 마이그레이션 기록을 못 쓴 DB 가 기동할 때마다 `duplicate column name: origin_source` 로 실패하던 문제를 고친다. 그 DB 가 비었으면 `backups` 폴더에 백업한 뒤 새 DB 로 다시 만든다. 행이 있으면 손대지 않고 무엇을 하라는지 오류로 알린다 (#1986)
- 다시 판정된 쌍의 낡은 대체 후보 행은 사람 승인을 `409` `judged_again` 으로 거절하고, 대시보드는 목록을 새로 읽는다 (#1992)
- 대체 판정: 자동 적용과 기각도 다시 판정된 쌍의 낡은 후보 행을 `judged_again` 으로 거절하고, 대시보드는 승인 뒤 다음 후보를 자동으로 고르지 않는다 (#1994)
- `scripts/restore-memory-db-from-corrupt.mjs` 는 FTS 색인을 `delete-all` 로 비우고 정규화한 값으로 다시 넣는다. `reflection_notes` 가 있는 기억이 있어도 복구가 끝까지 간다 (#2011)
- 같은 글의 NFD 판(macOS 파일 이름, macOS 에서 만든 PDF 글처럼 한글을 자모로, é 를 e 와 결합 부호로 쪼갠 글)이 NFC 판과 다른 기억으로 저장되고 한글은 NFC 검색어로 찾히지 않던 문제를 고쳤다. 도구 인자, 검색어, 첨부 변환 글, 받아쓴 글, 에이전트 승격 글을 NFC 로 맞춰 저장한다. NFKC 는 쓰지 않아 ㈜, 전각 문자는 그대로이고, 한국어 한자 변환이 내는 CJK 호환 한자와 Ω, Å 같은 기호도 macOS 와 같이 그대로 둔다. 첨부 경로는 받은 그대로 둔다. 자기 DB 의 NFD 행 수를 세는 읽기 전용 명령은 `docs/agents/search-ranking.md` 에 둔다 (#2026)
- #2026 전에 NFD 로 저장된 기억(macOS 파일 이름, macOS PDF 글에서 온 한글 자모)을 마이그레이션 080 이 서버 시작과 설치 때 NFC 로 고쳐 쓴다. 본문, tags, source, project_id, task_goal, workflow_name, skill_name, steps, trigger_conditions, reflection_notes 와 core, vault 의 key, value, 에이전트 승격 후보 본문, 에이전트 세션과 대체 판정 후보의 project_id 가 대상이다. 바꿀 행이 없는 DB 는 아무것도 쓰지 않는다. 고친 행은 NFC 검색어와 같은 글 재확인, project_id, tags, key 필터에 맞고, 본문이 바뀐 행의 임베딩은 임베딩 보정 잡이 다시 만든다. 그 잡이 돌기 전까지 그 행은 벡터 검색에서 빠지고, 유료 임베딩 제공자(openai, gemini)를 쓰는 설치는 본문이 바뀐 행 수(080 로그의 `memory_item_columns.content`)만큼 임베딩 호출 비용이 든다. 자동 병합 이력(`memory_content_history`)의 옛 본문은 NFD 그대로 남는다. 같은 글이 된 두 기억은 둘 다 남긴다. 사람이 내린 대체 판정(숨김 유지, 거절)은 새 본문에도 이어지고, 절차 실행 근거는 새 본문과 맞지 않게 되어 다시 쌓아야 한다. 같은 agent 에 NFC 키가 이미 있는 core, vault 키는 그대로 두고 그 id 를 로그에 남긴다. core, vault 의 수정 시각은 마이그레이션 시각이 된다. `memory:import` 도 가져온 행에 같은 고쳐 쓰기를 하고 수를 `corrected_rows.nfc` 에 적는다. 이 버전을 둔 채 백업만 되살리면 다음 기동에 080 이 다시 돈다. 되돌리려면 이전 버전으로 내린 뒤 마이그레이션 전 자동 백업(DB 파일 옆 `backups` 폴더. npm, CLI 기본은 `~/.memento/backups`, docker 는 마운트한 data 폴더 안)을 되살린다. 이전 버전은 080 뒤 DB 도 그대로 연다 (#2028)
- 옛 NFD 행을 찾으려고 #2026 이 붙인 두 꼴 검색(FTS 질의의 NFD 항과 정렬, LIKE 의 NFD 꼴, 같은 글 재확인의 두 꼴)을 지워 한글 키워드 검색이 #2026 전 속도로 돌아온다. `project_id`, `tags`, `key`, `workflow_name`, `skill_name` 입력과 JSON 글로 받는 `steps`, `trigger_conditions`, `reflection_notes`(문자열 토큰만, 숫자와 중복 키, 공백은 그대로), 에이전트 경로와 API 토큰의 `project_id` 도 NFC 로 맞춘다. 검색 순위 버전(`ranking_version`)이 바뀐다 (#2028)
- `procedural_rollback` 이 만든 새 버전이 되돌린 버전의 owner, project 를 잇는다

### Security

- 묶인 API 토큰의 owner 범위 검사를 `wipe_memory` 에서 보강한다
- agent 나 project 에 묶인 API 토큰은 `admin:destructive` 스코프가 있어도 `/api/v1/quality`, `/api/v1/maintenance`, `/api/v1/audit` 에서 403 을 받는다. 이 경로는 묶이지 않은 운영자 토큰으로 부른다
- `wipe_memory` 는 기억, 딸린 행, 감사 기록을 한 트랜잭션으로 처리한다. 한 단계라도 실패하면 아무것도 지우지 않고 오류로 답한다
- `wipe_memory` 결과의 `audit_hash` 는 지운 id 묶음의 SHA-256 요약값이다. 변조 확인은 감사 로그 해시 체인으로 한다
- `wipe_memory` 의 `zero_fill` 삭제 동작을 강화하고, 응답에 `wal_checkpoint` 결과를 적는다
- `wipe_memory` 가 지우는 범위에 에이전트 승격 후보를 더한다 (#2013)
- `wipe_memory` 의 에이전트 승격 후보 정리 범위를 보강한다 (#2015)
- API 토큰 범위 검사를 보강한다. 묶이지 않은 토큰과 stdio 의 동작은 그대로다
- 앵커 도구의 API 토큰 범위 검사를 맞춘다. 묶이지 않은 토큰과 stdio 의 동작은 그대로다
- 묶인 토큰의 core, vault 저장 칸을 바로잡는다. 이 버전 전에는 묶인 토큰의 core, vault 가 기본 칸에 저장됐다. agent 를 묶은 토큰을 써 온 운영자는 기본 칸의 항목을 훑어보고 모르는 항목은 정리한다(읽기 전용):
  `sqlite3 -readonly "${DB_PATH:-$HOME/.memento/memory.db}" "SELECT 'core', key, updated_at FROM core_memory WHERE agent_id = 'default' UNION ALL SELECT 'vault', key, created_at FROM knowledge_vault WHERE agent_id = 'default' AND deleted_at IS NULL ORDER BY 3 DESC"`

## [2.3.15] - 2026-12-07

### Added

- 검색 telemetry 에 호출 주체를 남긴다. `recall` 과 `memory_injection` 의 검색 이벤트 `extra_data` 에 `caller`(`hook` 또는 `model`)와 `tool` 이 붙는다. 지침 훅(`memento hook ...`)의 recall 은 `/mcp` 로 `X-Memento-Caller: hook` 헤더를 달고, 헤더가 없거나 허용 값 밖이면 `model` 로 센다. 검색 결과, 순위, 기각 게이트 판정, 도구 스키마는 그대로다 (#1910)
- MCP: 서버가 Skills 확장(`io.modelcontextprotocol/skills`)으로 사용법 스킬 `skill://memento-usage/SKILL.md` 를 내보낸다. stdio 와 HTTP 모두 `skills/list`, `skills/get`, `resources/read` 를 받는다. 확장을 모르는 클라이언트가 받는 안내문, 도구 목록, 연결 응답은 그대로다. stdio 를 `MEMENTO_MCP_ERA=legacy` 로 띄우면 확장을 선언하지 않는다 (#1909)
- remember 성공 응답에 `related_memories`(`note`, `items` 의 `memory_id`, `type`, `summary`)를 더했다. 저장 전 near-duplicate 검색이 이미 찾은 후보 상위 몇 건을 쓰므로 검색, 임베딩, LLM 호출이 늘지 않고, 후보가 없으면 응답은 그대로다. `MEMENTO_REMEMBER_DEDUP_MODE=off` 와 `memory_id` 로 대상을 지정한 갱신은 후보 검색을 건너뛰므로 붙지 않는다. 토큰 스코프가 읽기를 허용하지 않는 호출에도 붙지 않는다. 삭제하거나 바꾼 필드는 없다(`similarity_warning` 유지). 설정은 `MEMENTO_REMEMBER_RELATED_MAX`(0~10, 기본 3, 0이면 끔)와 `MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS`(20~400, 기본 120)다 (#1920)
- 마이그레이션 072 가 `memory_content_history` 표를 만든다. 자동 병합이 덮어쓰는 옛 본문을 해시, 태그, 중요도와 함께 남기고, 덮인 행의 나머지 칸(출처, 공개 범위, record 등)은 `row_snapshot` 에 JSON 으로 둔다. 기억을 잊어(`is_deleted=1`) 지우면 그 이력도 함께 지운다. 이 표가 없으면(마이그레이션 전) 병합하지 않고 새 행으로 저장한다 (#1923)
- 지침 훅이 도구가 사람 발화 앞뒤에 붙이는 안내 묶음(안내문, 전달 메일 틀, 그림 표시)을 떼어 내고 남은 글로 사례를 검색한다. 환경 변수 `MEMENTO_DIRECTIVES_STRIP_BLOCKS`(`|` 로 나눈 규칙 목록, 규칙은 `시작글` 또는 `시작글=>끝글`)로 묶음을 정한다. 남은 글이 없는 발화만 건너뛰고 로그 `case_search` 에 `skipped:bundle-only` 를 남긴다. 기본은 비어 있어 설정하지 않으면 동작이 그대로이고, 고정 지침 줄 주입도 그대로다 (#1924)
- `recall` 응답 최상위 `related_memories`(`note`, `items` 의 `memory_id`, `type`, `summary`, `why`)와 `memory_injection` 프롬프트 끝 `## 연관 기억` 절(JSON 에는 `related_count` 만)에 연관 기억 최대 N건을 붙인다. 응답 결과 상위 3건에서 같은 이슈 번호, 관계(FOLLOWS, REFERENCES, CONTRASTS_WITH, DEPENDS_ON, CAUSES) 이웃, 유사도 이웃(0.8 이상) 순으로 고르고 `why` 에 까닭(`same issue #1932`, `FOLLOWS`, `similar 0.86`)을 적는다. 결과에 이미 있는 기억과 호출자 스코프 밖, 삭제된, 대체된 기억은 싣지 않고, 읽기 권한이 없는 토큰에는 붙지 않는다. 기본은 꺼짐이고 `MEMENTO_RELATED_MEMORIES_MAX`(0~10)로 켠다. 꺼짐이면 관계, 이슈, 유사도 조회를 하지 않아 응답과 지연이 그대로다. 도구 인자와 기존 `include_neighbors` 는 바뀌지 않는다. `remember` 의 `related_memories` 모양도 그대로다 (#1932)
- 첨부(#1937 단계 2)의 변환기를 더한다: 그림 글자 인식(tesseract.js 7, 한국어와 영어 두 번 읽기)과 PDF 글 추출(pdfjs-dist 6.5). 변환 패키지는 Memento 와 함께 설치되지 않고, 켜려는 사용자가 `npm install --prefix ~/.memento/attachment-modules ...` 로 따로 설치한다. docker 는 빌드 인자 `MEMENTO_ATTACHMENT_MODULES=1`(기본 꺼짐). `remember` 에는 아직 연결하지 않아 동작은 그대로다 (#1937)
- 첨부(#1937 단계 2)의 기반을 더한다: 설정 7개(`MEMENTO_ATTACHMENTS_ENABLED` 외, 기본 꺼짐), 받는 폴더 경로 가드, 서버 임시 폴더. `remember` 에는 아직 연결하지 않아 동작은 그대로다 (#1937)
- 첨부 기억(`origin_source.attachments`)을 찾으면 `recall` 결과에 `attachments` 칸(번호, 종류, 받는 폴더 기준 경로, 호스트 경로, sha256, 파일 상태)을, `memory_injection` 에는 첨부마다 `<기억 번호>번 기억 첨부 N (있음|없음|바뀜): "<호스트 경로>"` 줄을 저장 자료 경계 뒤의 서버 표시 경계(`<memento-note-<hex>>`) 안에 싣는다. 첨부 기능은 기본으로 꺼져 있고 꺼진 설치는 상태 낱말 없이 경로만 낸다. `recall` 의 `origin_source` 에서는 첨부 경로와 크기를 지운다. 첨부 기억이 낀 대체 후보는 자동 적용에서 빼고 후보로 남긴다 (#1937)
- `remember` 가 첨부 받는 폴더의 그림과 PDF 를 받는다(`attachments: [{ path, description? }]`, 기본 꺼짐 `MEMENTO_ATTACHMENTS_ENABLED`). 서버가 글자를 읽어 본문에 넣고, 그림을 볼 수 있는 클라이언트는 `description` 으로 설명을 함께 넣는다. 원본은 보관하지 않고 sha256 과 받는 폴더 기준 경로를 기록한다. 켜는 법과 한계는 `docs/agents/commands.md` 「첨부 설정」 (#1937)
- 대체 후보 스캔이 끝난 뒤 확정(`confirmed`) 판정에 근거 인용(`evidence_quote`)이 있는 후보를 사람 검토 없이 적용하는 설정 `SUPERSEDE_AUTO_APPLY_ENABLED` 를 더했다. 기본은 꺼짐이고 `SUPERSEDE_APPLY_ENABLED` 도 켜져 있어야 돈다. 적용 시점의 새 기억 본문에 인용이 실제로 있는지 다시 검사하고, 옛 기억에 `superseded_by` 포인터만 걸어 지우지 않으며, 복원 경로는 그대로다. 사건의 `actor` 가 `auto:supersede-judge` 라서 사람이 적용한 사건과 가른다. 사람이 복원한 쌍은 다시 적용하지 않고, `pending` 과 인용이 없는 후보는 대기열에 남는다. episodic 후보는 `SUPERSEDE_AUTO_APPLY_EPISODIC` 을 켠 때만 적용한다. `GET /admin/memory/supersede-auto-applied` 가 기간별 자동 적용 목록과 복원 여부를 돌려준다 (#1940)
- `memory_injection` 결과 끝의 서버 표시 경계(`<memento-note-<hex>>`, 저장 자료 경계 밖)에 주입한 기억 중 부분 대체 판정이 있는 것을 「1번 기억은 일부 값이 바뀜: <새 기억 id>」 한 줄씩 붙인다. 결과에 `partially_superseded_count` 가 생기고 `token_estimate` 에 들어간다 (#1943)
- recall 결과의 옛 항목에 `partially_superseded_by`(새 기억 id 와 「일부 값이 <id> 로 바뀜」)를 붙인다. 여러 사실이 든 옛 기억에서 값 일부만 바뀌었다고 대체 후보 판정기가 부분 대체(`partial`)로 판정했고, 두 인용이 지금 두 본문에 있으며, 후보가 기각되지 않은 경우다. 옛 기억은 숨기지 않아 아직 참인 사실을 잃지 않는다. 새 관계 종류는 만들지 않고 대체 후보 행을 근원으로 쓰며, 표시를 없애려면 후보를 기각한다 (#1943)
- 검토 목록의 「복원 검토」 쌍(포인터가 살아 있는데 다시 판정해 보니 부분 대체나 양립)을 사람이 보고 숨김을 유지할 수 있다. `POST /admin/memory/supersede-candidates/:id/keep`(사유 필수)과 대시보드 「숨김 유지」 단추가 사유를 `kept` 사건으로 남기고(마이그레이션 074), 그 쌍은 다시 판정해도 더 복원 검토로 뜨지 않는다(결정은 쌍에 묶임). 기억과 포인터는 바꾸지 않는다 (#1943)
- 설정 `SUPERSEDE_DAILY_BUDGET_USD`(하루 비용 상한, 0~100달러, 기본 비어 있음)를 더한다. 설정하면 대체 후보 스캔이 한 시간마다 돌고(주기를 따로 주지 않았을 때) 한 번에 최대 45쌍(잡 제한 5분 안)을 판정하며, 지난 24시간 판정 지출이 상한에 닿으면 쌍을 만들기 전에 끝낸다. 새 기억이 하루 50~150건이면 새 쌍이 하루 150~460쌍인데 기본 하루 20쌍은 6~7%만 봐서 판정 못 받은 쌍이 7일 창에서 밀려난다. 상한은 `claude-haiku-5-5`(쌍당 약 0.0005달러)에만 달러로 걸리고, 단가를 모르는 모델은 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` 쌍을 24시간에 판정한다. 사용량 기록이 비어도 판정 기록으로 센다. 설정하지 않으면 지금과 같이 하루 한 번 20쌍이고 비용도 같다. 상한별 하루, 한 달 비용 표를 README 와 설정 문서에 적었다. 같은 사본으로 재생해 보는 도구 `scripts/replay-supersede-scan-budget.ts` 를 더한다 (#1957)

### Changed

- stdio 서버가 기동 때 도는 DB 무결성 사전 검사(`PRAGMA quick_check`)를 다른 스레드로 옮긴다. 큰 DB 를 찬 상태로 처음 여는 기동에서 이 검사가 이벤트 루프를 몇 초 막아 `server/discover` 응답이 3초를 넘기고, 그러면 클라이언트가 서버가 내보내는 사용법 스킬을 건너뛰었다. 이제 연결 응답은 검사를 기다리지 않는다. DB 는 검사가 통과한 뒤에야 열리므로 그 사이 들어온 `recall`, `remember` 는 검사 뒤에 처리된다. 검사가 실패하면 지금처럼 격리 사본을 남기고 DB 를 열지 않는다. 초기화가 실패하면 stdio 서버는 원인을 stderr 에 남기고 살아 있으면서 도구 호출마다 그 오류를 돌려준다(이전에는 호출이 오기 전에 실패하면 프로세스가 이유 없이 끝나기도 했다). 다른 스레드 검사는 `MEMENTO_DB_PRECHECK_TIMEOUT_MS`(기본 60000 밀리초) 안에 끝나야 한다. 넘기면 DB 를 열지 않고, 도구 호출은 기다리지 않고 직접 검사 명령을 담은 오류를 받는다. HTTP 서버, Docker 기동, 배포 스크립트의 검사는 그대로다 (#1913)
- MCP: 서버 안내문과 core 도구(remember, recall, memory_injection) 설명을 영어로 바꾸고, memory_injection 을 부르는 때를 「세션이 시작될 때와 새 일을 받을 때」로 밝혔다. 안내문에서 「저장 전에 recall」 문장을 뺐다. 행동 시험에서 고른 문구다. recall 응답의 `filters_applied`, `include_score_breakdown`, `auto_set_anchor` 설명은 도구 설명에서 빼고 API 문서로 옮겼다 (#1914)
- 플러그인 스킬 `memento-memory-loop` 의 조회 안내를 서버 안내문과 맞춘다. 세션이나 새 작업이 시작되면 `memory_injection` 을 먼저 부르고, 저장 전 `recall` 검색 문장은 갱신할 때 `recall` 결과의 `memory_id` 를 넘기는 문장으로 바꾼다. 서버 동작은 그대로다 (#1917)
- 지침 훅이 주제 없는 발화(`진행해줘` 같은 짧은 확인, 링크만 붙인 글, 로그만 붙인 글)에는 사례 검색을 하지 않는다. 주제는 이슈 번호, 파일, 식별자, 인사와 말투를 뺀 낱말 둘 이상으로 LLM 없이 정한다. 이전에는 10자 미만만 건너뛰었다. 주제가 있는 발화의 질의와 pinned 지침 주입은 그대로이고, 훅 로그 줄에 `case_search` 칸(검색했는지, 건너뛴 이유)이 생긴다 (#1919)
- 환경 변수 `MEMENTO_DIRECTIVES_SKIP_PREFIXES`(`|` 로 나눈 글 목록)를 더했다. 이 글로 시작하는 발화는 사례 검색을 건너뛴다. 기본은 비어 있어 설정하지 않으면 동작이 그대로다 (#1919)
- 자동 병합(`remember` 의 `update_mode=incremental`, `memory_id` 없음)이 병합할지를 사실 단위로 정한다. 옛 글의 사실 토큰(단위와 부호가 붙은 수, 날짜, 번호, 해시, 영문 식별자)이 새 글에 모두 있고 옛 글의 낱말이 새 글에 하나도 빠짐없이(기본 `MEMENTO_REMEMBER_MERGE_WORD_FLOOR=1`) 있어야 병합한다. 벡터 1위에 어휘 겹침 0.7 이상이던 옛 규칙은 같은 틀의 다른 사건을 덮어쓰는 것을 못 막았다. 병합 대상도 벡터 1위가 아니라 이 판정을 통과한 첫 후보다. 에이전트에게 주는 `similarity_warning.suggestion: 'incremental'` 힌트도 같은 판정을 통과한 후보가 있을 때만 붙는다. 하한 값(사실 1, 낱말 1)은 `MEMENTO_REMEMBER_MERGE_FACT_FLOOR`, `MEMENTO_REMEMBER_MERGE_WORD_FLOOR` 로 바꾼다. 낱말 0.8 은 겹치지 않는 341쌍 표본에서 통과한 쌍의 정밀도가 87.2%(95% 구간 80.3~92.4)라 기준을 못 넘었고, 낱말 1 은 세 번째 표본에서 다른 사실 0/187 이 통과했다 (#1923)
- `memory.write.completed` telemetry 에 `update_mode` 와 병합 판정 근거(`merge_judge`: 판정 통과 여부, 실제 병합 여부, 사실 포함, 낱말 포함 비율)를 남긴다 (#1923)
- `remember` 자동 병합 판정이 한자어 수사(「삼일」은 3일)를 사실 토큰으로 보고, 옛 글의 수와 그 앞 항목 이름이 새 글에서 서로 다른 짝에 붙은 자리 바꿈(「파티션 12 동시 40」과 「파티션 40 동시 12」)을 거절한다. 일반 낱말과 겹치는 한 글자 수사(일, 이, 사, 오, 구, 십, 백, 천)는 수사로 보지 않는다. 자리 바꿈으로 거절하면 `memory.write.completed` telemetry 의 `merge_judge.swapped_binding` 이 true 다. 블라인드 판정 653쌍에서 받는 같음, 덧붙임 수는 그대로다 (#1928)
- 지침 훅이 설정 없이도 Claude Code 가 사람 글 앞에 붙이는 그림 표시 `[Image #N]` 을 떼고 남은 글로 사례를 검색한다. 기본 규칙은 이것 하나이고 줄머리 `[Image #숫자]` 꼴만 뗀다(줄 가운데 언급, `>` 인용, 닫지 않은 줄, 숫자 아닌 글이 낀 줄, 표시 뒤에 글자가 붙은 줄, 코드 울타리 안의 줄은 그대로). `MEMENTO_DIRECTIVES_DEFAULT_STRIP=0` 으로 끈다. `MEMENTO_DIRECTIVES_STRIP_BLOCKS` 로 설정한 규칙은 기본 규칙보다 먼저 걸리고 기본 규칙에 더해진다. 지침 훅(`MEMENTO_DIRECTIVES=1`)을 쓰는 사용자에게만 영향이 있다 (#1930)
- `remember` 가 같은 범위(`type`, `owner_id`, `project_id`, `privacy_scope`)에 본문이 완전히 같은 살아 있는 기억이 있으면 새 행을 만들지 않고 그 기억의 `num_times` 에 들어온 횟수를 더하고 `last_mentioned_at` 을 더 늦은 값으로 갱신한다(태그는 합집합, 중요도와 출처는 그대로). 망각은 `last_mentioned_at` 을 마지막 사용으로 센다. 응답 `memory_id` 는 기존 기억 id 이고 `reconfirmed: { memory_id, num_times, last_mentioned_at }` 가 붙으며 `related_memories`, `similarity_warning` 은 없다. episodic, semantic 만 해당하고 `memory_id` 지정 갱신, working(만료가 저장 시각 기준), procedural, 지운 기억, 살아 있는 대상으로 대체된 기억, 공백이 다른 글은 새 행을 만든다 (#1938)
- 대체 후보 스캔이 저장 때 근접 중복과 같은 조건에 들면서 병합 판정이 거절하는 같은 대상 후보를, 새 기억마다 유사도 상위 8개 안이면 상위 3개 밖이어도 쌍으로 만들고 먼저 판정한다. 같은 대상 후보는 한 번 실행 판정 상한의 절반(올림)까지만 쓰고 나머지는 일반 쌍에 남긴다. 판정 상한은 그대로라 판정 수는 늘지 않는다. 모델 응답을 못 읽은 쌍은 새 표 `memory_supersede_judge_failure`(마이그레이션 075)에 같은 입력(판정 이력과 같은 input_hash, 모델이 바뀌면 다른 입력) 단위로 세어 두 번 실패하면 건너뛴다. 재판정 표시가 있는 쌍도 같다. 처음 못 읽힌 쌍은 제공자 장애 차단기(연속 3회)에 세고, 전에 못 읽힌 쌍이 또 못 읽히면 낱개 실패로 보아 세지 않는다. 차단기가 걸린 실행에서는 되풀이 실패 횟수를 올리지 않아 장애 동안 실패한 쌍이 건너뛰기로 굳지 않는다. 스캔 요약에 `priorityPairs`, `priorityJudged`, `priorityCapped`, `skippedFailed` 를 더한다 (#1939)
- 대체 후보 판정기가 먼저 두 기억이 같은 대상(같은 기기, 기능, 설정, 결정, 규칙, 같은 사건 기록)인지 보고 판정한다. 작업 기록(episodic)에서 같은 일의 다음 단계나 나중 기록은 진행 기록이라 양립(`compatible`)으로 본다. 여러 사실이 든 옛 기억에서 값 일부만 바뀐 경우는 새 판정값 부분 대체(`partial`)로 두고 옛 기억을 숨기지 않는다. 확정에는 옛 기억과 새 기억 양쪽 본문에서 글자 그대로 옮긴 서로 다른 인용이 있어야 하고, 없으면 확인 대기(`pending`)로 내린다. 후보 표에 `old_evidence_quote` 칸이 생기고(마이그레이션 073), 검토 목록과 대시보드가 두 인용을 함께 보여 주며 같은 쌍은 최신 판정만 보인다 (#1943)
- 자동 적용은 두 인용이 각 본문에 있고, 옛 기억에서 인용 밖 낱말의 절반 이상이 새 기억에 있을 때만 한다(`old_facts_outside_quote`). 옛 판정기의 미기각 확정은 마이그레이션 073 이 재판정 표시를 남기고(적용된 적 없는 쌍은 확인 대기로 내림), 대체 후보 스캔이 남는 예산 안에서 고친 판정기로 한 번씩 다시 판정한다(잡 결과 `rejudged`). 검토 목록 기본 보기는 포인터가 살아 있는 쌍을 판정과 상관없이 보여 주고, 다시 판정해 보니 숨기면 안 되는 쌍은 「복원 검토」(`restore_review`)로 표시하며 그것만 거르는 조회를 둔다. 운영 확정 후보 95건을 다시 판정해 블라인드 판정자 둘의 합의와 대조한 결과, 확정이 95건에서 2건으로 줄고 episodic 확정은 81건에서 0건이 됐다 (#1943)
- 대체 후보의 「숨김 유지」 결정을 그때의 옛 기억, 새 기억 두 본문 해시에 묶는다. 둘 중 한 본문이 바뀌면 그 쌍은 다시 「복원 검토」로 뜨고 다시 처리할 수 있다. 본문이 같으면 다시 판정해도 뜨지 않는다 (#1943)
- 대체 후보 되돌리기(복원)가 사유를 이벤트(`memory_supersede_event`)에 남긴다. 대시보드 「되돌리기」 는 사유를 입력받고(취소할 수 있다), `POST /admin/memory/items/:memory_id/supersede/restore` 는 `reason` 을 앞뒤 공백을 떼어 저장한다. 사유가 없거나 공백뿐이어도 복원은 되고(기존 클라이언트 호환) 응답에 `warnings: ["reason_missing"]` 이 붙는다. 이전에는 대시보드가 고정 문구 `dashboard` 를 보내 오판정 복원과 시험 복원을 가릴 수 없었다. 거절(`dismiss`)은 지금처럼 사유가 필수다 (#1944)
- `remember` 의 다시 확인됨(같은 본문 다시 저장)이 들어온 `importance` 를 무시하던 동작을 바꿔 기존 값과 들어온 값 중 높은 쪽을 남긴다. 낮은 값으로 다시 저장해도 기존 중요도를 내리지 않는다 (#1949)
- 대체 후보 스캔이 쌍을 만드는 동안 서버 이벤트 루프를 한 번에 약 1.5초(운영 사본, 7일 창 2,391쌍, 2회 측정 1.48~1.50초) 막던 것을 100행 묶음 사이에 양보하도록 바꿔 최대 28~45ms 로 줄인다(낮은 부하에서 쌍 2,391~2,430개, 측정 두 번) (#1957)

### Fixed

- 백슬래시가 든 첨부 파일 이름이 recall 과 memory_injection 에서 조용히 빠지던 것을 고친다. 백슬래시로 쓴 .. 경로는 내보내지 않는다 (#1937)
- 정지 신호 뒤 실행 중인 배치 잡을 최대 30초 기다리던 것이 컨테이너 정지 유예(`stop_grace_period: 30s`)와 같아, 오래 도는 잡이 있으면 DB 를 닫기 전에 강제 종료되고 `memory.db-wal` 이 남았다. 잡 대기 상한을 5초로 줄이고(남은 잡 이름은 로그에 남김), HTTP 서버 정리는 서비스 정지에 15초 상한을 둬 어떤 단계가 멈춰도 DB close 로 넘어간다. 별도 체크포인트 단계는 없고, 서비스 정지가 상한에 걸려도 WAL 체크포인트 스케줄러의 전용 연결을 먼저 닫아 DB 연결이 마지막으로 닫히며 WAL 이 정리된다 (#1941)
- `memory_injection` 의 부분 대체 표시가 `token_budget` 을 넘을 수 있던 것을 고쳤다. 본문 항목 머리와 서버 표시 경계 전체까지 합쳐 예산을 넘으면 본문 항목을 뒤에서부터 빼서 `token_estimate` 가 `token_budget` 을 넘지 않게 하고, 빠진 항목의 표시 줄도 함께 뺀다 (#1943)
- 재기동 때 스캔과 수면 정리를 건너뛸지 보는 근거를 「성공으로 기록된 마지막 실행」에서 「실제로 끝난 마지막 실행」으로 바꾼다. 판정이 429 로 밀린 스캔, 모델이 설정되지 않은 스캔, 꺼진 채 수동으로 돌린 스캔, 쌍 판정에 실패가 있던 스캔은 `job_run` 에 성공으로 남아도 근거가 아니다. 수면 정리는 모델 드리프트로 건너뛴 실행과 한도로 군집을 미룬 실행이 근거가 아니다. `job_run` 의 `success` 기록과 대시보드 표시는 바꾸지 않는다 (#1944)
- 모델 판정을 부르는 수면 정리(`sleep_consolidation_batch`)도 서버가 뜰 때마다 바로 도는 것을 막는다. 군집 판정기(`CONSOLIDATION_JUDGE=typesafe`)나 요약 모드(`CONSOLIDATION_MODE=summarize`)가 켜져 있고 마지막 성공 실행 뒤 간격(기본 1시간)이 안 지났으면 기동 때 건너뛰고 첫 실행을 (마지막 성공 + 간격) 시각으로 미룬다. 두 설정이 모두 꺼진(link 모드, 판정기 꺼짐) 로컬 계산만 하는 경우와 로컬 임베딩만 쓰는 `embedding_reconciliation` 은 그대로 돈다 (#1944)
- 대체 후보 스캔(`supersede_candidate_scan`)이 서버가 뜰 때마다 바로 한 번 돌아 하루 11번(2026-12-03) 모델 판정을 부르던 것을 고친다. 기동 때 `job_run` 의 마지막 성공 실행 시작 시각을 보고, 스캔 간격(기본 24시간)이 안 지났으면 기동 때 건너뛰고 첫 실행을 (마지막 성공 + 간격) 시각으로 미룬다(예: 23시간 전 성공이면 약 1시간 뒤, 지연은 간격을 넘기지 않는다). 그 뒤는 간격마다 돈다. 간격이 지났거나 성공 기록이 없으면 전처럼 바로 돈다. 실패한 실행은 성공으로 치지 않는다. 대시보드나 API 의 수동 실행은 그대로다 (#1944)
- `remember` 가 `importance` 를 보내지 않은 재저장에서 낮은 기존 중요도를 스키마 기본값 0.5 로 올리던 동작을 고쳤다. 다시 확인됨과 자동 병합(incremental) 모두 보낸 값만 기존 값과 비교해 높은 쪽을 남기고, 안 보내면 기존 값을 유지한다 (#1950)
- 검색: 배치 작업 `query_planner_stats` 가 재기동마다 `ANALYZE` 를 다시 돌지 않는다. 앞 프로세스가 하루 안에 통계를 쟀으면 그 하루가 찰 때까지 미룬다. 기록이 없거나 그 뒤 마이그레이션이 적용됐으면 전처럼 기동 10분 뒤에 돈다. 인증 없는 `/health` 의 `slow_search` 에서 마지막 느린 검색 시각(`last_at`)을 뺐다. 건수와 마지막 소요는 그대로 내고, 시각은 경고 로그에 남는다 (#1971)
- 검색: 실행 계획 통계(`sqlite_stat1`)가 낡아도 텍스트 검색이 수 초씩 걸리지 않는다. FTS 를 읽는 검색 SQL 네 곳이 `CROSS JOIN` 으로 FTS 를 먼저 읽고 rowid 로 기억 표에 붙는다. 운영 DB 사본에서 project_id 필터 검색이 중앙값 660~1,890ms 에서 2.8~6.3ms 로 줄었고, 통계가 바른 DB 에서는 전과 같다. 배치 작업 `query_planner_stats` 가 기동 10분 뒤 한 번, 그 뒤 하루마다 검색 연결에서 `ANALYZE` 를 돈다(운영 DB 0.4초, `BATCH_SCHEDULER_ENABLED=false` 면 돌지 않는다). recall 텍스트 레인의 검색 SQL 한 번이 1초를 넘으면 경고 로그를 남기고 `/health` 의 `slow_search` 에 건수와 마지막 소요를 낸다 (#1971)
- 재기동 뒤 첫 수면 정리(`sleep_consolidation_batch`)가 군집 판정 점수 약 1,100건과 군집용 벡터 약 600건을 처음부터 다시 계산해 1~2분 동안 CPU 를 여러 코어로 쓰고 판정 호출을 냈다. 두 값을 새 표 `cluster_judge_score`, `consolidation_label_free_vector`(마이그레이션 076)에 남겨 재기동 뒤에도 쓴다. 점수는 판정 모델과 질문 판이 바뀌면 지우고 다시 판정하고, 점수가 1만 건을 넘으면 오래 안 쓴 것부터 지운다. 벡터는 본문이 바뀌거나 후보에서 빠지면 지운다. 표를 못 읽거나 쓰면 예전처럼 다시 계산한다. 옛 이미지로 되돌려도 남은 표는 무시된다 (#1972)
- 대체 후보 판정기가 새 기억이 옛 기억의 사실을 내용 없이 가리키기만 한 쌍(「기존 예외는 그대로」, 「앞서 정한 대로」)을 통째 대체(`confirmed`)로 내 옛 기억이 숨겨지던 것을 고쳤다. 판정 출력에 옛 기억에만 남는 사실 목록(`old_only_facts`)을 결론보다 먼저 받고, 목록이 비지 않은 `confirmed` 는 부분 대체(`partial`)로 내려 옛 기억을 숨기지 않는다. 프롬프트 판이 `supersede-v4` 로 바뀐다. 이미 판정한 쌍은 다시 판정하지 않는다 (#1977)

### Removed

- 환경 변수 `MEMENTO_REMEMBER_DEDUP_MERGE_LEXICAL_FLOOR` 를 지웠다. 설정해 둔 값은 무시된다. 경고에 쓰는 어휘 하한(`MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR`)은 그대로다 (#1923)

### Security

- API 토큰 스코프 검사가 도구 이름을 보고 읽기와 쓰기를 짐작하던 것을 도구별 선언으로 바꿨다. 선언이 없는 도구는 읽기와 쓰기 스코프를 둘 다 요구한다. 같은 읽기 규칙을 도구 밖에서 기억을 돌려주는 경로에도 걸었다. `tools:write` 만 가진 토큰은 그런 읽기 경로 일부를 더는 쓰지 못하고 `tools:read` 가 필요하다. `tools:read` 만 가진 토큰이 부를 수 있는 도구가 하나 늘었다. `tools:invoke` 토큰, 두 스코프를 모두 가진 토큰, 토큰 없는 stdio 연결은 그대로다 (#1934)
- 에이전트 API(`/api/v1/agent`)의 라우트마다 읽기, 쓰기 접근을 선언하고 도구와 같은 스코프 규칙으로 검사한다. `tools:read`, `tools:write` 로 나눈 토큰은 라우트가 선언한 스코프가 필요하다. 쓰기 라우트는 읽기 스코프가 없는 토큰에 주입 글을 돌려주지 않고 `injection_withheld: "read_scope"` 를 붙이며 세션 블록은 id 와 상태만 준다. `tools:read` 만 가진 토큰으로 훅을 돌리던 설치는 세션 기록이 거부되니 `tools:write`(주입까지 받으려면 `tools:read` 도) 또는 `tools:invoke` 토큰을 쓴다. `tools:invoke` 토큰과 토큰 없는 연결은 그대로다 (#1935)
- 첨부 받는 폴더 경로에서 태그 문자, 방향 표시, 제로폭 공백, BOM 이 든 이름을 거절하고, `MEMENTO_ATTACHMENT_MAX_BYTES` 에 100MB 천장을 둔다 (#1937)
- 첨부 본문의 머리 줄 위조 막기와 파일 이름 검사가 보이지 않는 글자를 유니코드 범주(무시 가능, 서식, 제어, 결합, 공백, 빈 글리프)로 판정한다. 한글 채움 문자, 점자 빈칸, 닮은 쌍점과 괄호, 사용자 정의 글자를 앞이나 사이에 붙인 위조도 막고, 파일 이름에 변이 선택자로 숨긴 글자를 거절한다 (#1937)
- `memory_injection` 의 서버 표시(첨부 조회 줄, 부분 대체 줄)를 저장 자료 경계 밖, 호출마다 새로 뽑는 서버 표시 경계 안에 둔다. 저장된 글은 이 경계를 흉내 낼 수 없다. 첨부 본문 머리 줄 막기는 보조로 남아 서버가 만드는 줄 머리 전부를 한 표로 막고, 「원본 sha256」 줄은 「256」 이나 해시 모양 글자가 뒤따를 때만 막아 「원본 파일:」 같은 보통 줄을 그대로 둔다. 서버 표시 줄의 파일 이름은 따옴표 안에 두고, 본문 안의 항목 머리 모양 줄(「## 2.」)에는 「> 」 를 붙인다. 짝 없는 대리 글자가 든 첨부 파일 이름을 거절한다 (#1937)

## [2.3.14] - 2026-12-03

### Fixed

- 업그레이드: 1.30.0-c 이하로 만든 DB 가 v43.0 `embedding-float32-blob` 에서 멈추지 않는다. 서버 기동과 npm 설치가 만드는 자동 백업(integrity_check 통과)이 성공하면 사전 확인 가드를 통과하고, 백업이 실패하면 전처럼 마이그레이션 전에 멈춘다. `MEMENTO_DB_PRECHECK_OK=1` 우회는 더 이상 필요 없다. 마이그레이션 실패 문구가 npm 설치에서 실행할 수 없는 명령 대신 서버 재시작을 안내한다 (#1903)
- 업그레이드: 같은 DB 를 쓰는 서버 둘이 시차를 두고 떠도 마이그레이션 기록이 지워지지 않는다. 마이그레이션마다 쓰기 잠금(`BEGIN IMMEDIATE`, 최대 60초 대기) 안에서 기록을 다시 읽어 이미 적용된 버전은 건너뛰고, 실패하면 SQL `ROLLBACK` 만 한다(`down()` 과 기록 삭제를 하지 않는다). 다른 프로세스가 60초 넘게 잠금을 잡으면 그 사실을 알리고 멈춘다 (#1905)
- 업그레이드: 이미 `48.0` 이나 `49.0` 기록이 지워져 `(v48.0): no such column: s.subject` 나 `(v49.0): no such column: subject` 로 기동하지 못하는 DB 는 자동으로 고치지 않는다. 서버를 모두 멈추고 백업한 뒤 빠진 기록을 되돌리는 절차를 npx 문제 해결 문서(ko/en)와 INSTALL 에 적었고, 마이그레이션 실패 문구가 그 문서를 가리킨다 (#1905)

### Security

- ADMIN_API_KEY 값이 이 프로세스에 설정된 다른 환경 변수의 이름과 같으면 그 값을 버린다 (#1126)
- 32자 미만이거나 환경 변수 이름 모양인 대시보드 키로 루프백 밖에 바인드한 설치는 업데이트 뒤 기동이 막힌다. 도커 배포는 호스트에 127.0.0.1 로만 게시해도 컨테이너 안이 0.0.0.0 이라 막힌다. ADMIN_API_KEY 를 32자 이상 임의 값으로 교체한다(`openssl rand -hex 32`). 루프백 바인드로 직접 실행하면 기동하고 경고만 한다 (#1126)
- 저장소 lockfile(Docker 이미지 포함)의 `cross-spawn` 을 7.1.2 로 올린다 (GHSA-ghv9-86vm-4v8m, GHSA-w3gc-668g-rf8f, GHSA-m6qr-m48x-3xhh) (#1898)
- CLI 가이드와 개인 지식 agent 가이드의 예시 secret 을 그대로 쓴 설치는 secret 을 새로 만들어 교체한다. 예시는 `openssl rand -hex 32` 생성 명령으로 바꾸고, CI 가 문서의 JSON `secret` 값과 `MEMENTO_API_KEY`, `MEMENTO_TOKEN_SECRET`, `ADMIN_API_KEY` 대입에 든 32자 이상 고정 값을 막는다 (#1900)
- 저장소 lockfile(Docker 이미지 포함)의 `ws` 를 8.23.1 로 올리고 범위 하한을 8.23.0 으로 올린다 (GHSA-37g9-w4hg-h9qr) (#1908)

## [2.3.13] - 2026-12-01

### Changed

- DB: `npm run db:migrate` 가 보류 중인 번호 마이그레이션(`sqlite/migration/migrations/`)을 적용한다. `db:init` 과 같은 경로를 타되, DB 파일이 없으면 새로 만들지 않고 exit 1 로 끝난다. 전에는 번호 마이그레이션을 돌리지 않는 옛 절차 스크립트(`sqlite/migrate.ts`)를 가리켰고, 진입 조건 때문에 아무 일 없이 exit 0 으로 끝났다. 옛 스크립트는 지운다. 그 스크립트만 하던 `memory_item` 의 `view_count`, `cite_count`, `edit_count` 추가는 마이그레이션 070 이 맡는다. 세 컬럼이 이미 있는 DB 는 바뀌지 않는다. 워크스페이스 스크립트 `npm run db:migrate -w @memento/core` 는 지운다 (#1864)
- export/import: 대상 DB 보다 새 버전의 export 는 `--allow-legacy` 가 있어도 거부한다. export 에 대상 표에 없는 컬럼이 있으면 거부한다. 전에는 그 컬럼을 조용히 버렸다. 옛 버전 export 는 `--allow-legacy` 가 있어야 받고, 그 기억이 아직 없는 DB 에만 넣는다(같은 id 가 하나라도 있으면 거부, 전에는 받았다). 그때 마이그레이션 050, 051 이 지운 컬럼 8개는 버리고 결과의 `dropped_columns` 에 적는다(1.x export 도 들어온다). `@memento/core` 의 `MEMENTO_LATEST_SCHEMA_VERSION` 과 `exportMemoryJsonlSync` 를 지운다 (#1869)

### Fixed

- 설치: 저장소 체크아웃의 `npm install`, `npm ci`, `npm run setup` 이 DB 를 초기화하지 않는다. 전에는 postinstall 이 `.env` 의 `DB_PATH`(없으면 `~/.memento/memory.db`)에 초기화와 마이그레이션을 돌려 쓰는 중인 DB 를 건드렸다. 체크아웃의 DB 는 `npm run db:init` 이나 서버 기동이 만든다. npm 패키지 설치는 전과 같이 postinstall 이 DB 를 만든다 (#1861)
- DB: `npm run db:init` 이 실제로 DB 를 초기화한다. 전에는 빌드된 `init.js` 가 진입 조건(`init.ts` 로 끝나는 경로)에 걸리지 않아 아무 일 없이 exit 0 으로 끝났다. 루트에서 실행하므로 루트 `.env` 의 `DB_PATH` 를 따른다. 워크스페이스 스크립트 `npm run db:init -w @memento/core` 는 지운다. cwd 가 패키지 폴더라 루트 `.env` 를 읽지 못하고 기본 DB 로 갔다 (#1861)
- 서버와 CLI 진입점: 직접 실행 판정을 `isDirectRun` 하나로 모은다. `argv[1]` 이 파일이 아닐 때(`node -` 등) 서버 모듈을 import 하면 던지던 문제와, 파일 이름 끝만 보던 판정을 함께 고친다 (#1864)
- 마이그레이션: 마이그레이션 로그를 열린 DB 옆 `logs/` 에 쓴다. 전에는 설정의 기본 DB(`DB_PATH`, 없으면 `~/.memento/memory.db`) 옆에 써서, 다른 경로의 DB 를 다룰 때 그 DB 와 무관한 폴더에 로그가 쌓였다. 로그 헤더의 DB 경로도 마이그레이션한 DB 를 적는다. 파일이 없는 `:memory:` DB 는 백업 폴더와 로그 파일을 만들지 않는다 (#1866)
- 시험: 시험이 개발자의 `~/.memento` 와 셸의 `DB_PATH` 가 가리키는 DB 를 건드리지 않는다. 실행마다 임시 HOME 을 쓰고, 셸에서 물려받은 데이터 경로 env(`DB_PATH`, `MEMENTO_BACKUP_DIR` 등)를 지운다. nightly 가 넘기는 `MEMENTO_BENCHMARK_DB_PATH` 는 남긴다 (#1866)
- export/import: 지금 DB 에서 만든 `memory:export` 파일을 `memory:import` 가 받는다. 전에는 import 가 손으로 적은 버전 상수 37.0 과 비교해, 2026-07 마이그레이션 038 뒤로 모든 export 를 `Unsupported schema_version` 으로 거부했다. 이제 대상 DB 에 적용된 가장 높은 번호와 숫자로 비교한다. export 와 import 결과에 이 형식이 담지 않는 사용자 데이터 표의 행 수를 적는다(표 이름과 건수만). 전체 복원은 `db:backup` 파일로 한다 (#1869)
- `npm run telemetry` 의 `Missing script` 실패를 고치고, 루트 npm 스크립트의 위임 대상과
  파일이 없으면 `docs:verify-npm-scripts` 가 실패하게 한다 (#1870)
- import: 이미 있는 기억이나 관계를 다시 가져와도 그 기억의 링크, 태그, 피드백, 임베딩이 지워지지 않는다. 전에는 `INSERT OR REPLACE` 가 행을 지웠다 다시 넣어 ON DELETE CASCADE 로 딸린 행이 사라졌다 (#1872)
- import: `--allow-legacy` 로 마이그레이션 068 전 export 를 가져와도 삭제된 기억에 삭제 시각이 채워지고 핀이 풀린다. 전에는 `deleted_at` 이 빈 채로 들어와 유예 뒤 정리에서 영원히 빠졌다. 공백 형식 시각도 047 처럼 ISO-8601 UTC 로 맞춘다. 두 보정은 마이그레이션 047, 068 과 같은 함수를 쓰고, 모든 import 에서 가져온 행에만 적용하며, 고친 수를 결과의 `corrected_rows` 에 적는다 (#1872)
- `telemetry`, `memory:export` 등 조회 명령과 `reindex-embeddings --dry-run` 이 DB 를 읽기 전용으로 연다. 마이그레이션이나 새 DB
  생성을 하지 않고, 스키마가 낡았으면 안내 후 종료한다 (#1874)
- 업그레이드: 1.29.0-c, 1.29.0, 1.30.0-a, 1.30.0-b, 1.30.0-c 로 DB 를 새로 만든 경우, 그 뒤 어느 버전으로 올려도 서버가 기동 때 `audit-transport-expansion (v42.0): audit_log table does not exist` 로 멈췄다. 그 버전들이 마이그레이션 040 을 적용됨으로 적어 두고 `audit_log` 표는 만들지 않았기 때문이다. 이번 버전부터는 이 경우에만 040 과 같은 `audit_log` 를 만들고(로그에 한 줄 남긴다) 업그레이드를 이어 간다. 이미 올바른 DB 는 바뀌지 않는다 (#1876)
- 업그레이드: 1.23.0 ~ 1.30.0-c 로 DB 를 새로 만든 경우, 지금 버전으로 올려도 `core_memory.version` 컬럼이 없어 core 기억 저장(`remember` 의 `type: core`)이 `no such column: version` 으로 실패했다. 1.23.0 으로 만든 DB 는 `meta_memory_stats`, `quality_metrics`, `quality_thresholds`, `quality_measurement_history` 표도 없었고, 1.28.0 보다 앞선 버전으로 만든 DB 는 벤치마크용 `memory_item_vec_mock` 도 없었다. 그때의 schema.sql 이 마이그레이션 009, 010, 011 에 뒤처졌는데, 그 schema.sql 로 만든 DB 가 그 마이그레이션들을 적용됨으로 기록받았기 때문이다. 새 DB 를 만들 때 기준선 기록으로 받기도 했고, 손상 복구 스크립트(`scripts/restore-memory-db-from-corrupt.mjs`)가 그 schema.sql 로 만든 빈 DB 에 옮기며 원본의 버전 기록을 덮어 받기도 했다. 이번 버전의 마이그레이션 071 이 빠진 것만 만들고(로그에 한 줄) 이미 올바른 DB 는 바꾸지 않는다. DB 스키마를 새 DB 와 비교하는 `npx tsx scripts/compare-db-schema.ts <db 경로>` 를 더한다 (#1883)
- 손상 복구 스크립트(`scripts/restore-memory-db-from-corrupt.mjs`)는 옮길 빈 DB 에 없는 컬럼과 표를 아무 말 없이 버렸다(빈 DB 를 만든 schema.sql 이 마이그레이션에 뒤처졌거나 옛 버전일 때). 운영 DB 는 2026-06-15 복구 때 이렇게 `core_memory.version` 을 잃었다. 이제 원본과 대상 DB 의 마이그레이션 버전이 다르거나 원본에만 있는 표, 컬럼이 있으면 행을 바꾸지 않고 이름을 보이며 멈춘다(exit 2). `--only-tables` 에 없는 표 이름을 주어도 멈춘다. 대상 DB 가 없으면 새로 만들지 않고 멈춘다. `memory_embedding` 을 옮긴 뒤 vec 표를 표마다 한 트랜잭션으로 다시 채우고(길이가 맞지 않는 벡터 행은 건너뛰고 센다) vec 트리거 3개를 늘 다시 만들어, 복구 뒤에도 벡터 검색이 된다. 대상 DB 의 `-wal` 은 더 지우지 않는다. 복구 절차 문서에 같은 버전으로 빈 DB 만들기와 교체 전 `compare-db-schema.ts` 대조를 더했다 (#1886)
- `scripts/longmemeval-qa.ts` 의 `answer`, `judge` 단계가 Message Batches API 로만 보낸다. 실시간 병렬 호출과 429 재시도를 지워 같은 키를 쓰는 운영의 분당 한도를 더는 쓰지 않는다. 어림 입력 토큰이 `--max-input-tokens`(기본 5,000,000)를 넘으면 시작하지 않는다. `--concurrency` 는 없어졌다 (#1895)

### Removed

- 이미 동작하지 않던 npm 스크립트 `migrate:embedding`(`migrate` 가 늘 exit 1)과 `scripts/migrate-embedding-data.js` 를 지웠다. 같은 파일의 `rollback` 도 늘 실패했고, 조회 명령 `analyze` 는 동작했지만 함께 지웠다. 이 파일은 npm 패키지 1.30.1-a 까지 실렸고, 그 뒤로는 저장소 체크아웃과 Docker 이미지에만 있었다. 대신: 임베딩 메타데이터 컬럼과 빈 값 채우기는 서버 기동과 `npm run db:migrate` 가 하고, `analyze` 로 보던 임베딩 분포는 `npm run debug:embeddings`, 백업은 `npm run db:backup`(컨테이너는 `npm run db:backup:docker`)이다. 본문이나 모델이 바뀐 임베딩은 서버의 `embedding_reconciliation` 배치가 다시 만든다. 손으로 돌릴 때는 같은 DB 를 쓰는 서버를 멈추고 저장소에서는 `npm run reindex-embeddings`, 컨테이너 이미지와 npm 설치본에서는 `docs/agents/commands.md` 의 재색인 명령을 쓴다 (#1879)
- 틀린 결과를 내던 명령 3개를 지웠다, 대신 `reindex-embeddings`: npm 스크립트 `regenerate:embeddings`, `fix:vector-dimensions`, `fix:tfidf-dimensions` 와 그 파일. 모두 exit 0 으로 끝났다. `regenerate:embeddings` 와 `fix:vector-dimensions` 는 로컬 모델 벡터를 `tfidf`, `dimensions` 0 으로 저장해 벡터 검색에 잡히지 않았고, `fix:vector-dimensions` 는 그 전에 기존 임베딩을 전부 지웠다. `fix:tfidf-dimensions` 는 임베딩을 BLOB 이 아니라 텍스트로 저장해 저장 벡터를 직접 읽는 기능이 그 행을 건너뛰었다. 세 파일은 npm 패키지 1.30.1-a 까지 실렸고, 그 뒤로는 저장소 체크아웃과 Docker 이미지에만 있었다 (#1890)
- 옛 명령을 이미 돌렸다면 복구: 서버를 멈추고 `reindex-embeddings` 를 한 번 돌린다(저장소, npm 설치본, 컨테이너의 명령은 `docs/agents/commands.md`). 지금 설정의 임베딩 제공자로 다시 만든다. `tfidf` 행이 있던 DB 에서 `regenerate:embeddings` 를 돌렸다면 재색인 뒤에도 벡터 표에 주인 없는 행이 남으니 같은 문서의 삭제 명령을 한 번 더 돌린다. 서버만 띄워 두면 `embedding_reconciliation` 배치가 기동 때와 하루 한 번, 한 번에 최대 1000건씩 다시 만든다(`BATCH_SCHEDULER_ENABLED=false` 면 돌지 않고, 주인 없는 행은 지우지 않는다) (#1890)

## [2.3.12] - 2026-11-30

### Added

- `LLM_PROVIDER=anthropic` 으로 대체 후보 판정과 절차 추출을 Claude(기본 `claude-haiku-5-5`, `ANTHROPIC_API_KEY`)로 한다. 다른 제공자로 넘어가지 않고, 키가 없거나 실패하면 판정은 다음 스캔, 절차 추출은 규칙 추출로 간다. 대체 후보 스캔 한 번의 쌍 상한은 설정 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS`(기본 20, 전에는 5 고정)가 정한다. 쌍 상한 20 과 판정 출력 상한 4,000 은 Gemini, OpenAI 에도 같이 적용되므로 Gemini 무료 한도(하루 20회)를 쓰면 상한을 5 로 낮춘다. 본문과 범위가 같은 쌍은 제공자가 바뀌어도 다시 판정하지 않고, 연속 3번 실패하면 남은 쌍을 다음 스캔에 넘긴다 (#1840)
- 문서: LongMemEval-S 500문항 정답률을 README 와 `docs/guides/ko/longmemeval-s-validation.md` 에 적는다. 검색 상위 10개 세션 전체를 문맥으로 넣으면 88.0%, 벤치마크 주입 예산 4,096 토큰이면 24.0%다. 답 생성과 판정은 `claude-haiku-5-5`, 판정은 공식 프롬프트다. 측정 도구 `scripts/longmemeval-qa.ts` 를 더한다 (#1857)

### Changed

- 검색: 창이 6개 이상인 긴 기억의 벡터 점수를 가장 가까운 창 코사인에서 native(창 평균) 쪽으로 0.15 만큼 당긴다(`[vector_window_blend]`). 질의에 몰린 창 하나로 짧은 정답을 이기던 긴 근접 복제 문서가 내려간다. 운영 사본에서 해당 기억은 4건이다 (#1827).
- `recall`, `remember` 도구 스키마의 속성 설명을 줄인다. 기본 노출 4개 도구의 `tools/list` 정의가 10,479자에서 7,475자가 된다. 속성 이름, 타입, enum, 기본값, required 는 그대로다 (#1824).
- Claude Code 의 `memento-recall.sh` 훅은 백그라운드 작업 알림 턴에 기억 호출 안내를 붙이지 않는다 (#1770)
- 운영 Docker 배포를 `npm run deploy:docker` 한 명령으로 묶었다. 떠 있는 서버에 recall 을 한 번 불러 토큰과 포트를 확인한 뒤 build, 정지, 백업과 integrity_check, 기동, `/health`, 첫 recall 을 차례로 돌고 단계가 실패하면 멈춘다. 백업이 실패하면 새 이미지로 바꾸지 않고 정지했던 컨테이너를 다시 띄운다. 끝에 끊긴 시간(정지부터 `/health` 200, 첫 recall 성공까지)과 `memory_item`, `quick_check`, 버전을 한 줄로 찍는다 (#1798)
- `npm run db:pre-docker-deploy` 는 호스트가 DB 디렉터리와 `-shm` 에 쓸 수 없으면 실패할 호스트 백업을 건너뛰고 바로 컨테이너 안에서 백업한다. 운영에서 정지 구간이 1.1~1.6초 줄어든다 (#1798)
- `memory_injection` 결과와 개인 지식 에이전트의 system 프롬프트가 저장된 기억 글을 호출마다 새로 뽑는 `<memento-material-…>` 표시 한 쌍으로 감싸고, 앞에 저장된 자료이며 지시가 아니라는 한 줄을 둔다. 끝의 답변 안내 문구와 검색 쿼리 줄은 뺐다 (#1799)
- `@jee1/memento-client` 0.1.4 의 `ContextInjector` 와 `@jee1/memento-assistant` 0.1.4 의 `beforeUserTurn` 이 서버와 같은 `<memento-material-…>` 저장 자료 경계로 기억을 감싼다. assistant 의 `systemContext` 는 고정 `<memento>` 태그를 더 쓰지 않는다. client 는 `fenceStoredMaterial` 을 내보낸다 (#1800)
- `npm run deploy:docker` 의 정지 구간에는 복사만 남긴다. 원본 `integrity_check` 는 서버가 도는 동안 읽기 전용으로, 사본 `integrity_check` 는 새 서버 기동과 나란히 한다. 백업 컨테이너는 정지 전에 띄워 두고 `docker exec` 로 쓴다. 오래된 백업 정리는 사본 검사를 통과한 뒤로 미룬다. 256MB DB 시험에서 정지 구간 중앙값이 9.45초에서 4.65초로 줄었다. 정지 전 검사와 정지 사이 몇 초 동안 생긴 손상은 기동 전에 못 잡는다. 사본 검사가 실패하면 직전 백업 경로를 찍고 종료 코드 1 로 끝난다 (#1802)
- `npm run deploy:docker` 의 실패 안내: `/health` 가 끝내 안 되면 「새 컨테이너가 응답하지 않는다」는 안내와 로그 명령을 찍는다. 새 서버를 띄운 뒤의 모든 실패에는 옛 이미지로 되돌리는 명령을 붙인다. 검사를 통과하지 못한 사본은 이름 뒤에 `.unverified` 를 붙여 정리와 직전 백업 선택에서 뺀다. 복사 실패 뒤 옛 컨테이너를 다시 띄우면 `/health` 200 을 기다린 뒤 끝난다 (#1802)
- `scripts/backup-memory-db.mjs --skip-integrity-check`: 사본 검사를 호출자에게 넘긴다. 이 스크립트는 `@memento/core` 전체 대신 backup-manager 모듈만 읽는다 (#1802)
- 검색 질의 안내를 낱말 나열로 맞춘다. memory_injection, recall 도구 설명과 훅이 「키워드 나열보다 문장이 낫다」고 안내했으나 54문항 측정에서 낱말 나열이 적중 27 에서 31 로 낫다. 이슈 번호, 기능 이름, 파일을 앞에 두라고 안내한다. 저장소 훅에 Claude Code 질문마다 한 줄, 세션 시작 전문 방식(#1770)을 옮긴다 (#1819)
- FTS 질의가 낱말마다 조사를 뗀 꼴(`객체를` 에서 `객체`)을 원래 꼴과 함께 OR 로 묶는다. 색인 토크나이저 unicode61 이 어절을 통째로 색인해 `객체를*` 이 `객체` 와 맞지 않았다. 조사 40개, 어간 2자 이상, 한글로 끝나는 낱말만 대상이고 낱말은 최대 16개이고, 같은 FTS 낱말은 한 번만 넣는다(조사 없는 질의에서 같은 낱말이 두 번 나와도 한 번). 54문항 적중 27 에서 32, 지침 기억 15 에서 16 (#1821)
- 긴 미끼 검사(nightly)의 기대값을 새 임베딩 모델(#1729) 기준으로 다시 잰다. long_0009 가 도달하는 것으로 고치고 max-sim 기준표와 머리 주석, 워크플로 주석을 main 8346d8da 실측으로 맞춘다. 남은 실패 3건(q_018, q_016, q_033)은 그대로 둔다 (#1826)
- 긴 기억 창 섞기(#1828)의 무변화 분기(native 가 창 점수 이상, lambda 0 이하, 질의 벡터 없는 provider, 차원 불일치)에 시험을 더한다. 동작은 바뀌지 않는다 (#1827)
- 군집 판정기가 쌍마다 요청을 하나씩 보내고 동시에 최대 10개까지 보낸다. 10쌍을 묶어 보낼 때 같은 쌍의 점수가 묶인 쌍에 따라 바뀌던 문제를 없앤다. 하루 요청 수는 약 10배, 입력 토큰은 약 1.6배다 (#1831)
- 군집에 점수를 받지 못한 멤버가 있으면 그 군집 전체를 다음 실행으로 미룬다. 군집 판정 중 첫 429 를 받으면 남은 쌍의 요청을 보내지 않는다. 미룬 군집이 있으면 그 수와 점수를 못 받은 멤버 수를 경고 로그에 남긴다 (#1831)
- MCP 서버 안내문(`instructions`)이 세 접속 경로(stdio, HTTP `initialize`, `server/discover`)에서 같은 영어 사용 안내를 보낸다. 작업 전 조회, 작업 뒤 저장, `feedback`, 저장 형식을 담는다. HTTP 옛 방식 `initialize` 에는 처음 들어간다 (#1836)
- README 에 Codex(`AGENTS.md`), Cursor(rules)에 붙여 넣는 안내 블록을 더한다 (#1836)
- 머지 게이트의 high 교차 리뷰는 작성자와 다른 Claude 단계(작성 Opus, 리뷰 Sonnet 이나 Fable)의 리뷰만 받는다. 버전만 다른 같은 단계, 정해진 꼴이 아닌 모델 id, Claude 가 아닌 모델의 리뷰는 거절한다. Codex 리뷰 경로(`--codex-review`)를 지웠고, head 에 changes 리뷰가 남으면 거절한다 (#1837)

### Fixed

- 로컬 병렬 테스트에서 backup-memory-db, deploy-docker 시험이 가끔 실패하던 원인을 없앤다. cli-ac5-ac6 시험이 실행 도중 core, server `dist` 를 다시 빌드해, 다른 워커의 자식 프로세스가 반쯤 쓰인 `dist` 를 읽었다. 시험 안의 재빌드를 지우고, 시험이 `dist` 를 다시 쓰지 못하게 계약 시험을 더한다 (#1788)
- 하루 한 번 도는 `supersede_candidate_scan` 이 기억 전체(본문과 벡터)를 한 번에 올리지 않고 한 행씩 훑는다. 판정할 쌍의 본문만 그때 읽는다. 최근 기억별 상위 3개 짝을 고르는 규칙과 쌍의 순서는 그대로다. 합성 13,205건(벡터 384차원, 쌍 1,200개)에서 최대 메모리 증가가 약 230MiB 에서 약 45MiB 로 줄었다 (#1789)
- 재기동 뒤 첫 sleep consolidation 이 라벨 뗀 임베딩을 보관하지 않아 다음 실행이 후보를 전부 다시 임베딩하던 문제를 고쳤다. 제공자 이름이 비어 있으면 첫 임베딩 결과가 알려 주는 제공자로 정해 첫 실행부터 보관한다. 제공자나 모델이 바뀌면 보관분을 쓰지 않는 동작은 그대로다 (#1795)
- 하이브리드 검색에서 벡터 레인에만 잡힌 후보에도 BM25 점수를 채운다. 지금까지는 텍스트 레인 후보(limit 의 2배) 밖이면 BM25 점수 0 으로 융합돼, 벡터 1위인 기억도 상위 10 에 들지 못했다. 텍스트 레인과 같은 FTS5 질의로 그 후보들만 다시 매기며, 질의 낱말이 맞지 않는 후보는 0 으로 둔다. 융합 식, 가중치, 후보 수는 바꾸지 않는다 (#1814)
- 텍스트 레인이 FTS 실패로 LIKE 폴백일 때 벡터 전용 후보에 BM25 점수를 채우지 않아 lexical과 BM25 척도가 섞이지 않게 한다 (#1816)
- typesafe 응답이 알려 주는 입력, 출력 토큰 수를 `llm_usage_attempt` 에 기록한다. 지금까지 군집 판정, 기각 게이트, 관계 추출의 토큰은 모두 `unknown` 이었다 (#1831)
- 서버 안내문(stdio)이 기본 도구 목록에 없는 `search_local`, `anchors` 를 적지 않는다 (#1849)
- HTTP `/mcp` 의 `prompts/get` 이 MCP 사양대로 `messages` 를 돌려준다. 없는 프롬프트 이름의 오류 코드는 `-32602` 다. `prompts/call` 은 그대로 동작한다 (#1849)
- 플러그인 스킬 `memento-memory-loop` 의 보존 기간 표기를 코드 값(30일, 180일, 90일 미사용)으로 고친다 (#1849)
- `remember` 의 `update_mode` 설명, 플러그인 훅과 스킬, 서버 안내문이 `incremental` 도 content 를 덮어쓴다고 적는다. 동작은 바뀌지 않는다 (#1853)

### Removed

- 품질 리포트의 HTML 형식. `GET /api/v1/quality/report?format=html` 은 이제 400 `{ "error": "Unsupported report format", "supported": ["markdown", "json"] }` 로 답하고, 모르는 `format` 값도 같다(이전에는 500). `npm run quality:report -- --format html` 은 종료 코드 1 로 거부하고, 모르는 형식도 같다(이전에는 조용히 markdown). markdown 과 json 응답, `getReportData`, `/api/v1/quality/history`, 대시보드는 그대로다 (#1807)
- 품질 리포트를 만들 때마다 `logs/quality-report-<시각>.json` 을 남기던 자동 사본. 읽는 곳이 없었다. 일일 품질 측정 배치는 이제 리포트를 만들지 않고 측정과 기록만 하며, 배치 결과의 `details.reportFilePath` 도 없어졌다. 이미 쌓인 `logs/quality-report-*.json` 은 지우지 않으니 필요하면 직접 정리한다 (#1807)

## [2.3.11] - 2026-11-23

### Added

- 문서: `docs/operations/ko/db-retention-policy.md` 에 2026-11-18 운영 DB 실측(audit/job/telemetry vs `memory_item`)과 `job_run_log` CASCADE 줄을 보강한다. 기록성 표가 본문보다 큰 것은 purge 실패가 아니라 audit 누적과 90일 창 안 정상 적재다 (#1772).
- 문서: 임베딩 이중 저장(`memory_embedding` 진실 원본 + `memory_item_vec_*` ANN 인덱스)이 의도된 설계임을 `docs/agents/architecture.md` 와 `GLOSSARY.md` 에 적는다. 운영 DB 측정에서 두 표 행 수가 같고(15,051) 고아는 0이었다. 표 한쪽 삭제는 하지 않는다 (#1773).
- `npm run ci:local`(`scripts/ci-local.sh`)이 CI `lint-typecheck` 잡과 `security-check.yml` 의 정적 검사 명령을 워크플로에서 읽어 한 번에 돌리고, 실패한 명령을 표시하며 0 이 아닌 값으로 끝난다 (#1761). 워크플로에 모르는 여러 줄 단계가 생기면 실패해 스크립트를 고치게 한다. 끝에 `scripts/check-removed-names.ts` 를 부른다: merge-base 대비 diff 에서 지운 export, 메서드 이름이 코드나 문서에 남으면 목록을 찍고 실패한다(`--allow` 로 이력 언급 허용). CI 게이트는 바꾸지 않았다. 사람이 PR 전에 돌리는 검사다.
- **모델 이주 반복** (#1729 PR 6b): 로컬 임베딩 모델이 바뀌면 기동 뒤 `embedding_reconciliation` 실행(1,000건)을 잇달아 돌려 native 나 창 행이 옛 모델인 기억을 다시 만든다. `BatchScheduler.startModelMigration()` 이 HTTP 서버를 띄운 프로세스에서만 돈다(stdio 는 sidecar 잠금을 얻었을 때). 정합 잡은 옛 모델 행도 후보로 보고, 실행당 4분 예산이 지나면 남은 수를 돌려주며, 연속 실패 20건이면 멈춘다. 옛 모델 기억이 활성 기억의 1% 를 넘는 동안 Sleep consolidation 은 건너뛰고 warnings 에 이유를 남긴다. 이주나 정합 잡이 도는 동안 `POST /api/v1/maintenance/reindex` 는 409 다. 지금 모델에서는 옛 모델 행이 없어 이주가 시작하지 않는다. 끄기는 잡 일시정지나 `BATCH_SCHEDULER_ENABLED=false` 다. 설정 키는 더하지 않았다.
- **로컬 임베딩 모델 패키지 소스** (#1729 PR 7): `models/memento-embedding-e5-small-ko-v2/` 에 npm 패키지 `@jee1/memento-embedding-e5-small-ko-v2` 의 소스를 둡니다. 원본 `dragonkue/multilingual-e5-small-ko-v2`(revision `fcfc26bf`, apache-2.0)를 고정 버전 도구(`requirements.txt`)로 ONNX 로 내보내고 int8 로 양자화하는 `build.py`, 결과 다섯 파일의 `sha256.json`, 라이선스 고지(`LICENSE`, `NOTICE`), 주인이 실행하는 `publish.sh`(변환, sha256 대조, `npm publish --dry-run` 크기 확인, 확인 뒤 게시)입니다. 같은 기계에서 다시 만든 파일은 sha256 이 같았습니다. 앱은 아직 이 패키지에 의존하지 않고 동작은 바뀌지 않습니다. 게시는 주인이 따로 합니다.
- 문서: README, README.en, 릴리스 노트 템플릿(`release.yml`)에 「쓰고 있으면 Discussions 에 한 줄 남겨 달라」 안내를 넣고, `.github/ISSUE_TEMPLATE/config.yml` 에 Discussions contact link 를 추가한다. 사용 정보 수집은 넣지 않는다 (#1718).
- Anchor Map 기억 노드 응답에 `anchors: [{ slot, hop_distance }]` 를 추가하고, 화면은 가장 가까운 소속 앵커 색으로 채우며 hop이 멀수록 옅게, 여러 앵커면 테두리를 두 번째 앵커 색으로 칠한다. 슬롯 문자·소속 문구·범례를 함께 맞춘다. 기존 `hop_distance` 의미는 그대로다 (#1692).
- `GET /admin/ops/summary` `zones.system_ok` 에 마이그레이션 백업(최신 mtime·파일 수)과 DB/WAL 크기(MB) 신호를 추가한다. severity 는 null, window 는 null(현재 스냅샷). 새 설정·테이블 없음 (#1704).
- `GET /admin/ops/summary` 응답에 최상위 `zones`(system_ok / doing_work / needs_action) 를 추가한다. 기존 필드는 그대로 두고, 색(severity)은 서버가 계산한다. 검색 빈 결과는 기각 게이트 거부(`rejected`)와 결과 없음(`no_result`)으로 가른다 (#1698).
- Admin 메모리 그래프에 「전체 보기」와 시뮬레이션 안정 뒤 자동 맞춤을 넣고, 배율 하한을 bbox 기반 `min(0.1, k_fit*0.8)` 로 갱신한다. 낮은 배율에서는 노드 라벨을 숨긴다 (#1689).
- 문서: 프로젝트 방향 `docs/DIRECTION.md` 를 추가한다(주인 한 사람과 그 에이전트를 위한 작업 기억, 지표 세 개, 하지 않는 일). README, README.en, AGENTS 에서 링크하고, 이전 방향을 서술한 `docs/reference/{ko,en}/Memento-Goals.md`, `Memento-Milestones.md`, `docs/plans/1094-enterprise-memory-governance.md` 맨 위에 이력 배너를 붙인다. README, README.en 의 로드맵과 아키텍처 문서(`docs/architecture/{ko,en}/architecture.md`, `docs/architecture/ko/arc42.md`)의 M2 팀, M3 조직, PostgreSQL/Redis/Kubernetes 멀티테넌트 계획 서술은 「계획에서 제외」로 고친다.
- `memory_injection` 이 기각 게이트 top-10 항목 점수 중 `MEMORY_INJECTION_ITEM_SCORE_MIN`(기본 0.5, 0이면 끔) 이상만 주입하고, 결과 최상위 `item_filter` 와 텔레메트리 `memory.injection.item_filtered` 를 남긴다. `recall` 응답 형태는 바꾸지 않는다 (#1682).
- remember 가 기존 행을 replace 또는 incremental 로 고치고 본문이 바뀌면 `memory.write.inplace_updated` 한 건을 `telemetry_events` 에 남긴다. `extra_data` 는 `memory_id`, `update_mode`, 이전 본문 sha256, 다음 본문 sha256 이고 본문은 넣지 않는다 (#1676).
- 기각 게이트 드리프트 모니터. `rejection_gate_baseline`(migration 066, append-only)에 임계값을 잰 조건(N, 날짜, judge 모델, 라벨 세트, 참조 분포)을 남기고, 기동과 임계값 변경 때 실효 임계값이 활성 기준과 다르면 행을 덧붙인다. 배치 `rejection_gate_drift_check`(일 1회, LLM 호출 없음)가 지난 ISO 주의 기각률이 참조 기각률 중심 `max(3 시그마, 무릎 질량)` 밴드를 벗어나거나 활성 기억이 기준 N 의 2배 이상이면 `memory.search.gate_drift` 이벤트에 alert 를 남긴다. alert 는 재측정 신호이며 임계값을 바꾸지 않는다. `get_telemetry_summary` 의 `search_quality.gate_drift` 가 최신 판정과 활성 기준을 보여 주며 전역 범위 요약에만 실린다. 기존 DB 의 시드 기준 참조는 그 DB 의 텔레메트리로 계산한다 (#1681).
- 관리자 설정 화면이 상위 스위치에 가려 코드가 읽지 않는 값(`LLM_MODEL_RELATION_EXTRACTION` 은 제공자 typesafe(옛 값 jev)일 때, 검색 기각 게이트 임계값 3개는 게이트 off/ollama 이거나 게이트가 typesafe 인데 `TYPESAFE_API_KEY` 가 비었을 때, `CONSOLIDATION_JUDGE_THRESHOLD` 는 판정기 off 이거나 판정기가 typesafe 인데 `TYPESAFE_API_KEY` 가 비었을 때)에 「적용 안 됨」 배지와 이유를 보이고, `GET /admin/settings` 항목에 `inactive_reason` 필드를 더한다. 값을 지우거나 막지 않는다 (#1685).
- **접속 클라이언트와 도구 호출 결과를 로컬에만 일별로 센다** (#1768): 서버가 클라이언트 이름과 버전, 접속 방식(`stdio`, `http-streamable`, `http-sse`, `websocket`, `rest`), 프로토콜 시대(`legacy`, `modern`), 도구와 결과, 오류 코드별 횟수를 새 표 `usage_daily_count`(마이그레이션 069)에만 쌓는다. 바깥으로 보내는 코드는 없고 기억 내용, 검색어, 인자, 경로, 토큰, 프로젝트와 세션 ID 는 담지 않는다. 호출 경로는 메모리에만 모으고 30초마다와 종료 때 쓴다. 클라이언트 정보는 새 방식 요청의 `_meta['io.modelcontextprotocol/clientInfo']`, 옛 방식의 `initialize` 에서 읽는다. 하루 서로 다른 열쇠는 2,000개로 막고 보관은 365일이다. 설정 키는 더하지 않았다. 질의 예는 `docs/operations/ko/db-retention-policy.md`.
- CLI: `memento doctor --report` 가 환경(Memento 버전, Node 주 버전, OS와 CPU 종류, 설치 방식, 임베딩 제공자, 기억 수 구간)과 최근 7일 이 기기의 오류 집계로 GitHub 이슈 초안 링크를 만든다. `--print` 는 붙여 넣을 내용 전체를 보여 주고, 초안이 2KB 를 넘으면 링크 없이 이 출력만 나온다. 보고서는 `UsageReport` 타입의 칸(열거값, 구간, 정해진 모양의 숫자와 버전)으로만 채워 기억 내용, 검색어, 경로, 토큰, 호스트 이름, 사용자 이름이 들어가지 않고 네트워크 호출이 없다. 서버 시작 실패와 마이그레이션 실패 메시지 끝에 이 명령을 안내하는 한 줄을 붙였다 (#1769).

### Changed

- 주기 점검 로그 `Monitoring completed` 의 `metrics` 에 `rssMiB`, `heapUsedMiB`, `heapTotalMiB`, `externalMiB`, `arrayBuffersMiB` 를 MiB 절대값으로 남기고, 힙 비율인 `memoryUsage` 는 `heapFillPercent` 로 이름을 바꾼다. 컨테이너 메모리로 오독하던 값이다. 로그를 읽는 알림과 대시보드는 없고 메모리 알림(`RssAnon` 기준)은 그대로다. 새 설정, 화면, 테이블은 없다 (#1757).
- **로컬 임베딩 모델을 multilingual-e5-small-ko-v2 로 바꾼다** (#1729 PR 8): 임베딩 제공자 `minilm` 뒤의 모델이 `dragonkue/multilingual-e5-small-ko-v2`(384차원, apache-2.0)입니다. 운영 질문 262개에서 주입 상위 5 가 52.7% 에서 61.8% 로 올랐습니다(+9.2%p, 95% 구간 [+5.7, +12.6]).
  - 모델 파일은 npm 의존성 `@jee1/memento-embedding-e5-small-ko-v2@1.0.0`(정확한 버전) 안에 있고 그 폴더에서만 읽습니다. 원격 내려받기는 끕니다. Docker 의 모델 warmup 단계, `SKIP_TRANSFORMERS_WARMUP` 빌드 인자, CI 의 Hugging Face 캐시 단계를 지웠습니다. 이미지 스모크 검사는 패키지 파일 다섯 개의 sha256 과 오프라인 임베딩을 봅니다.
  - 역할 접두 `query: `, `passage: ` 를 붙입니다(기억 창 507 토큰). 질의 점수 사상은 `{ a: 1.9943, b: -0.6838 }` 입니다.
  - 기억끼리 기준값을 새 척도로 옮겼습니다. 군집과 supersede 후보 0.65 → 0.668, 요약 합침과 remember 중복 판정 0.85 → 0.794, 이웃 기억과 앵커 A 0.8 → 0.745, 앵커 B 0.6 → 0.649, 앵커 C 0.4 → 0.566. 운영 `.env` 에 앞 모델 값으로 적은 `CONSOLIDATION_SIMILARITY_THRESHOLD`, `CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD`, `MEMENTO_REMEMBER_DEDUP_THRESHOLD` 가 있으면 지워야 합니다.
  - `[relevance_signal].scale` 2.0 → 1.5, `VECTOR_SCORE_SCALE` `mapped-cosine-v3`. ranking_version payload 에 `local_embedding_model`, `query_score_mapping` 을 더했습니다.
  - 검색 품질 기준선(`ranking-nightly.json`, `ranking-pr.json`)을 새 모델로 다시 찍고 identity 에 `embedding_model` 을 더했습니다. 모델 이름이 다르거나 없는 기준선은 `mismatch` 입니다.
  - 기동 뒤 모델 이주(PR 6b)가 옛 모델 벡터를 다시 만듭니다. 운영 사본 리허설(활성 13,510건)은 1GiB 상한에서 14회, 580초에 끝났습니다. 배포와 되돌리기는 `docs/operations/ko/local-embedding-model-switch.md` 를 따릅니다.
- **재색인과 임베딩 정합 잡은 지정한 제공자만 쓴다** (#1729 PR 6a): `UnifiedEmbeddingService.generateEmbeddingStrict(text, provider)` 를 더하고, `MemoryEmbeddingService.createAndStoreEmbedding` 의 다섯째 인자를 strict 제공자로 바꿨습니다. 수동 재색인(`reindex`, `reindexByIds`, CLI `reindex-embeddings`, `POST /api/v1/maintenance/reindex`)과 `embedding_reconciliation`, 저장소 스크립트의 벤치마크 시드(`scripts/lib/benchmark-search-database.ts`)와 `scripts/agent-memory-production-adapter.ts` 가 이 경로를 탑니다. 예전에는 지정한 제공자가 실패하면 우선순위대로 다른 제공자로 넘어가 외부 키가 있으면 원문이 외부 임베딩 API 로 나가고, 없으면 TF-IDF 행이 쌓였습니다. 이제는 실패로 세고 행을 쓰지 않습니다. 제공자 서비스 안에서 다른 제공자로 넘어간 결과(openai 의 TF-IDF 대체)도 받지 않습니다. `modelDriftCount` 는 native 행에 더해 창 행의 옛 모델도 셉니다.
- **기억끼리 기준값과 질의 점수 사상을 모델 정의로** (#1729 PR 5): 값과 결과는 그대로입니다.
  - `LOCAL_EMBEDDING_MODEL.memorySimilarity` 가 Sleep consolidation 군집(0.65), 요약 합침(0.85), remember 중복 판정(0.85), supersede 후보(0.65), 이웃 기억(0.8), 앵커 슬롯 A/B/C(0.8/0.6/0.4)의 기본값입니다. env 덮어쓰기 셋(`CONSOLIDATION_SIMILARITY_THRESHOLD`, `CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD`, `MEMENTO_REMEMBER_DEDUP_THRESHOLD`)은 그대로 받고, 값은 그 모델의 raw 코사인 척도입니다. 두 벌이던 앵커 슬롯 설정은 `anchor-slot-config.ts` 하나입니다.
  - `LOCAL_EMBEDDING_MODEL.queryScoreMapping`(지금 `{ a: 1, b: 0 }`)과 `mapQueryScore` 를 질의 점수 네 자리(벡터 레인 길이 감쇠 직전, 텍스트 전용 backfill, fallback 유사도 검색, `search_local` 질의 필터의 질의 유사도)에만 겁니다. 로컬 임베딩 모델(`minilm`) 점수만 옮기고 다른 제공자 점수는 그대로입니다. remember 중복 판정과 기억끼리 비교는 사상하지 않습니다.
- **질의 벡터와 기억 벡터를 나눈다** (#1729 PR 4): 검색(하이브리드 벡터 레인과 backfill, fallback 유사도 검색, provider 병렬 검색, `search_local` 질의 필터)은 `UnifiedEmbeddingService.embedQuery` 로 질의 벡터를 만들고, 저장과 기억끼리 비교는 `generateEmbedding` 으로 기억 벡터를 만듭니다. 로컬 임베딩 모델은 역할 접두(`LOCAL_EMBEDDING_MODEL.prefixes`)를 창마다 붙이고 창 크기를 510 에서 접두 토큰 수(특수 토큰 빼고)를 뺀 값으로 잡으며, 결과 캐시와 창 캐시 키에 저장 이름과 역할을 넣습니다. 지금 모델은 두 접두가 비어 있어 벡터와 창 크기(510)가 같습니다. 같은 글을 검색어와 저장 글로 모두 쓰면 캐시가 따로라 모델을 한 번 더 부릅니다.
- **로컬 임베딩 모델 정의를 한 곳으로** (#1729 PR 3): 모델 이름과 위치가 `LOCAL_EMBEDDING_MODEL`(`shared/config/embedding-models.ts`) 하나에만 있습니다. 모델과 저장 벡터는 그대로라 검색 결과가 같습니다.
  - `MINILM_MODEL_ID`, `MINILM_MODEL_NAME` 을 `LOCAL_EMBEDDING_MODEL.storedName`, `.source`, `.dimensions` 로 바꿨습니다. Dockerfile warmup 과 `scripts/docker-smoke.mjs` 도 모델 id 를 직접 적지 않고 빌드된 정의를 읽습니다.
  - `MiniLMEmbeddingService`(`minilm-embedding-service.ts`)를 `LocalEmbeddingService`(`local-embedding-service.ts`)로, 로그의 「MiniLM」을 「로컬 임베딩 모델」로 바꿨습니다. 내부 패키지 `@memento/core` 의 subpath export 도 새 파일 이름입니다.
  - nightly 단계와 spec 이름을 `local-embedding-korean-quality` 로 바꿨습니다.
  - provider 가 빈 옛 행 보정이 저장 이름으로도 `minilm` 을 채웁니다. 지금 이름은 이미 `%minilm%` 로 잡혀 결과가 같습니다.
  - 그대로 둔 것: 제공자 값 `minilm`(`EMBEDDING_PROVIDER`, recall `provider_filter`, 관리 API), vec 테이블 `memory_item_vec_minilm`, 마이그레이션.
- 대시보드 「대체 후보」 탭을 「검토 대기열」 탭 안의 접이식 구역으로 옮겼다. 둘 다 사람이 승인하는 후보 큐다. 목록, 승인, 되돌리기, 거절 동작과 `/admin/memory/supersede-candidates*` 응답은 그대로이고, 구역을 펼칠 때 목록을 불러온다. 상태 탭 「대체 후보 대기」 행의 링크가 이 구역을 펼친다. 옮기면서 화면의 영어 키(`project_id`, `confirmed`, `pending`, `compatible`, `apply`, `restore`, `SUPERSEDE_APPLY_ENABLED`)를 한국어로 바꿨다. 후보 표의 상태, 판정 열은 글자 단위로 꺾이지 않게 줄바꿈을 막았고, 390px 에서 표와 상세가 두 열로 눌리던 것을 한 열로 풀었다 (#1700).
- 대시보드 탭을 7개로 확정한다. 순서는 상태, 검토 대기열, 배치 작업, 기억 찾기, 앵커 맵, 기억 그래프, 설정이다. 모바일 그룹 칩은 「운영」, 「공간」 두 개이고 설정은 그룹 밖 마지막에 둔다 (#1700).
- 상태 탭 요청이 실패하면 구역 영역의 실패 배너 한 곳에만 이유를 그린다. 같은 문구를 따로 그리던 `#ops-status-error` 를 지웠다 (#1699 후속).
- Admin 대시보드 첫 화면을 「상태」 탭으로 바꾸고 `/admin/ops/summary?period=7d` 의 `zones` 세 구역(정상인가 / 제 일을 하고 있나 / 손댈 것)을 범용으로 그린다. 상단 ops-strip 과 개발자용 4질문 문자열을 제거한다. 색은 서버 `severity` 만 쓴다. 집계 창이 없는 항목은 「현재」로, `unit` 이 `MB` 인 값은 단위를 붙여 그리고, `zones` 가 없는 응답은 요청 실패(빨강)로 본다. 검토 대기는 서버가 상한을 주지 않으므로 숫자만 그린다 (#1699).
- 관계 추출 제공자 설정 `LLM_PROVIDER_RELATION_EXTRACTION` 의 정본 값을 `jev` 에서 `typesafe` 로 바꾼다. 제공자는 typesafe, 모델은 jev 로 용어를 가른다(`GLOSSARY.md`). 옛 값 `jev` 는 별칭으로 계속 받아 `typesafe` 로 정규화한다: 옛 `.env`, 설정 화면 PUT, DB 에 저장된 옛 override 행 모두 그대로 동작하고 설정 화면에는 `typesafe` 로 보인다. `llm_usage_*` 의 provider 문자열, 관계 `method='jev'`, 마이그레이션 066 값, env 키 `TYPESAFE_*` 는 바꾸지 않는다 (#1687).
- 설정에 남은 `[ranking_weights]` 의 옛 키(`delta`, `epsilon`, `zeta`, `consolidation` 등 알 수 없는 키)는 어떤 값이어도 기동을 깨지 않고, 로더가 버린 키 이름을 기동 때 `console.warn` 한 줄로 알린다. 버려진 키는 `ranking_version` 해시에도 섞이지 않는다. `ranking:preview --changes` 에 `delta`, `epsilon` 을 주면 `UNKNOWN_KNOB` 으로 거부된다 (#1694).
- 절대 점수 0.5 와 비교하던 두 곳을 같은 식으로 내렸다: 지침 주입 훅 `DIRECTIVE_POLICY.minFinalScore` 와 메타 기억 통계 성공 판정 `isItemSuccess` 가 `0.5 − 0.10·ln2/10`(≈ 0.4931) 이상이다. 같은 후보가 같은 선택과 판정을 받는다. 메타 기억의 `avg_confidence`(0.9·final + 0.1·vector 의 누적 평균)는 약 0.0062 내려가 저신뢰, 고실패 판정과 heal 대상이 조금 늘 수 있다. 머지 뒤 첫 heal 은 dry-run 결과를 보고 실행한다 (#1694).
- `tune-weights` 후보는 같은 `--seed` 에서도 달라진다. `delta`, `epsilon` 이 탐색 순서 5, 6번째라 `alpha`, `beta`, `gamma` 는 같고 `theta` 부터 밀린다. 과거 tune 결과를 재현하려면 이 변경 이전 코드를 써야 한다 (#1694).
- 로컬 테스트 병렬 수를 코어의 1/4(2~6개)로 올리고(CI 는 2 유지, `VITEST_MAX_WORKERS` 로 조정), `*.nightly.spec.ts` 를 로컬에서도 기본 제외한다(`VITEST_INCLUDE_NIGHTLY=1` 로 포함). 바뀐 범위만 도는 `npm run test:changed` 를 더하고, 임시 경로를 `Date.now()` 만으로 짓던 테스트 13개 파일에 `process.pid` 를 더해 병렬 충돌을 막는다 (#1775)
- PR 이 `CHANGELOG.md` 의 같은 자리를 고쳐 서로 충돌하던 것을 없앤다. PR 은 `changelog.d/<이슈번호>-<짧은이름>.md` 조각만 더하고, 릴리스 준비 때 `npm run release:changelog -- --version <x.y.z>` 가 새 버전 절로 합쳐 조각을 지운다. `check:version-sync` 의 PR 게이트와 릴리스 게이트가 조각을 인정하고 형식을 검사한다 (#1780)

### Fixed

- **기억 삭제 경로마다 규칙이 달라 형제 경로가 어긋나던 문제** (#1752): 소프트 삭제 4곳, 영구 삭제 5곳이 유예, 이벤트, 핀, `deleted_at` 규칙을 제각각 가졌다. 이제 망각 도메인의 `softDeleteMemoryItem`, `hardDeleteMemoryItem` 두 함수만 `is_deleted`, `deleted_at` 을 쓰고 `memory_item` 을 지운다. 살아 있고 핀 없는 행만 소프트 삭제, 소프트 삭제된 행만 영구 삭제(사용자 `forget hard` 와 관리자 wipe 는 옵션으로 넓힘), 바뀐 행에만 망각 이벤트를 남긴다. 삭제와 이벤트는 한 트랜잭션이라 이벤트 없는 삭제가 남지 않는다. 이에 따라:
  - `forget` 이 이미 소프트 삭제된 기억에는 아무것도 바꾸지 않고 `already_deleted: true` 를 돌려준다. 전에는 성공으로 답하며 `deleted_at` 을 고쳐 유예가 다시 시작됐다.
  - `wipe_memory` 의 망각 이벤트가 이제 남는다(`action='hard'`, `reason='retention_wipe'`). 전에는 `action='wipe'` 가 테이블 CHECK 에 막혀 한 번도 기록되지 않았고 빈 `catch` 가 실패를 삼켰다. `purged_count`, `eradicated_ids` 는 실제로 지운 행만 센다.
  - `DELETE /admin/memory/project/:project_id/cleanup` 이 바로 지우지 않고 소프트 삭제한다. 30일 유예 뒤 망각 정리가 영구 삭제하고, 망각 이벤트를 남긴다. 핀 고정 기억과 `user-directive` 기억은 미리보기와 정리에서 모두 뺀다.
  - 삭제된 기억에는 `pin` 이 실패한다. 전에는 핀이 걸려 유예 뒤 정리가 영원히 건너뛰었다.
  - 자가 치유의 소프트 삭제가 이미 삭제된 행을 다시 고치지 않는다. 망각 정리의 영구 삭제는 고른 뒤 되살린 행을 지우지 않는다.
  - 마이그레이션 068(테이블 변경 없는 데이터 보정): `is_deleted = 1` 인데 `deleted_at` 이 없는 행(migration 048 이 남김)에 지금을 채우고, 삭제된 뒤 핀이 걸린 행의 핀을 푼다.
- **망각이 실제로 쓰인 기억을 「안 쓰임」으로 보던 문제** (#1751): 망각 점수의 쓰임 항이 쓰는 코드가 없는 `view_count`, `cite_count`, `edit_count`(운영 전부 0)와, 핀과 리뷰 처리가 고치는 `last_accessed` 만 읽었다. 이제 `meta_memory_stats` 의 `last_recalled_at` 과 `recall_count` 를 읽는다. working 이 아닌 기억은 보존 기간(episodic 30일, procedural 90일, semantic 180일) 동안 쓰이지 않아야 정리 후보가 된다. `memory_injection` 과 개인 지식 에이전트가 프롬프트에 넣은 기억은 마지막 쓰인 시각을 남긴다(recall 횟수, 성공, 실패는 안 바꾼다. 섞으면 1위보다 낮은 주입 항목이 실패로 쌓여 자가 치유가 지운다). 쓰임 기록을 모으기 전 기간은 쓰이지 않은 기간으로 세지 않는다. 시작 시각은 `meta_memory_stats` 의 가장 이른 행과, 새 마이그레이션 067(`recall-use-recording-start`, 테이블 변경 없는 표식) 적용 시각 중 늦은 쪽이다. 그래서 배포 뒤 보존 기간이 지나기 전에는 working 말고 지우지 않는다. 핀, 핀 해제, 자가 치유, 리뷰 처리는 `last_accessed` 를 고치지 않는다. recall 응답의 `last_accessed` 는 검색 경로와 관계없이 `COALESCE(last_accessed_at, last_accessed)` 다(텍스트 경로가 `last_accessed` 만 넣던 것을 벡터 경로에 맞췄다). 마지막으로 쓰인 시각은 응답 메타 통계의 `last_recalled_at` 에 있다.
- **배치 잡 실패가 화면에서 「정상」으로 보이고 시간 초과 뒤 같은 잡이 겹쳐 돌던 문제** (#1753): 잡이 `success:false` 를 돌려주면 `job_run` 은 실패인데 오류 수가 그대로였다. 이제 던진 실패와 같이 오류 수를 올린다. 시간 초과는 본문을 멈추지 않으므로, 잠금도 본문이 끝날 때 푼다(전에는 다음 주기에 두 번째 실행이 시작됐다). 수동 실행(`POST /admin/batch/run`)이 성공하면 오류 수를 0 으로 되돌린다. 설정 재적용의 `restartJob` 은 운영자가 일시 정지한 잡을 다시 예약하지 않는다(다시 켜려면 재개).
- **망각 정리가 기억을 하나도 지우지 못하던 문제** (#1743): 매일 도는 정리가 리뷰 후보의 `last_accessed` 를 지금으로 바꿔 망각 점수가 소프트 삭제 기준(0.6)에 닿지 못했다. 그 간격 반복 리뷰 단계는 접근 시각만 바꾸고 다른 일을 하지 않아 통째로 지웠다(`SpacedRepetitionAlgorithm`, 정리 결과의 `reviewed`, `summary.reviewCandidates`, `summary.actualReviews`). working 기억은 이제 점수와 관계없이 48시간(`ttlSoft.working`)이 지나면 소프트 삭제한다. 점수 식 상한 때문에 working 은 중요도가 거의 0 이 아니면 지워지지 않았다. 소프트 삭제, 30일 유예, 영구 삭제 순서(#1389)는 그대로다. 운영 사본 dry-run: 첫 정리에서 working 81건, 접근 없이 30일이 지나면 episodic 1,125건, 60일 4,329건이 소프트 삭제 대상이다(대부분 중요도 0.1). 사용자 매뉴얼과 아키텍처 문서의 유형별 기간(episodic 90일, semantic/procedural 무기한)을 코드에 맞게 고쳤다. 배포 전에 `scripts/forgetting-dry-run.ts <DB 사본>` 으로 다시 센다. 되살리는 도구는 없다. 유예 30일 안이면 DB 에서 `UPDATE memory_item SET is_deleted = 0, deleted_at = NULL WHERE id = ?` 로 되살린다.
- **소프트 삭제 임계값을 0.6 아래로 낮춰도 0.6 으로 묶이던 문제** (#1747 후속): 정리가 알고리즘의 기본 판정(`should_forget`, 0.6 고정)과 `softDeleteThreshold` 를 함께 요구했다. 이제 `softDeleteThreshold` 하나로 정한다. 운영은 기본값 0.6 이라 결과가 같다.
- **episodic 이 지워질수록 semantic 기억이 연쇄로 지워지던 문제** (#1749): 망각 점수의 중복 항(`duplication_ratio`)이 정리 때마다 다시 센 유형 비중이었다. episodic 이 지워지면 semantic 비중이 올라 지식 기억이 0.6 선을 넘었다. 이제 유형별 고정값(episodic 0.57, semantic 0.39, procedural 0.04, working 0.01, 2026-11 운영 DB 의 비중)을 쓴다. 운영 사본 누적 시뮬레이션(30일마다 정리, 접근 없음)에서 360일 semantic 삭제가 1,609건에서 9건으로 줄고, episodic 은 4,993건에서 6,795건으로 는다. `scripts/forgetting-dry-run.ts <DB 사본> 30,60,90,180,360 --step=30` 으로 다시 센다.
- **주인 지침도 망각 정리로 지워지던 문제** (#1749): `user-directive` 태그 기억은 이제 정리 대상에서 뺀다. 이미 소프트 삭제된 지침도 유예가 지나도 영구 삭제하지 않는다.
- **관리 API 메모리 정리가 working 을 곧바로 영구 삭제하던 문제** (#1749): `POST /admin/memory/cleanup` 은 이제 매일 도는 망각 정리(`ForgettingPolicyService`)를 돌린다. 소프트 삭제와 30일 유예를 거치고 망각 이벤트를 남긴다. working 만이 아니라 모든 유형이 대상이다. 응답에 영구 삭제 수 `hard_deleted_count` 를 더했다. 소프트 삭제와 영구 삭제는 행이 실제로 바뀔 때만 망각 이벤트를 남겨, 예약 정리와 겹쳐 돌아도 같은 기억을 두 번 기록하지 않는다.
- **소프트 삭제가 `last_accessed` 를 지금으로 덮어쓰던 문제** (#1749): 되살린 기억이 방금 쓴 것처럼 보였다. 이제 소프트 삭제는 `is_deleted`, `deleted_at` 만 바꾼다.
- **메타 기억 저신뢰 판정** (#1744): recall 결과 판정이 고정 하한 대신 같은 결과의 1위 점수 대비 비율을 쓴다. 비율이 confidence 이고 0.8 이상이면 성공이다. 예전 confidence(`0.9·final + 0.1·vector`)는 recall 경로가 vector 를 넘기지 않아 `0.9·final` 이었고, 하한 0.5 가 recall 결과 중앙값(약 0.51) 위라 운영 사본에서 recall 된 기억의 97%(4,902/5,063)가 저신뢰였다. 운영 사본 질의 262건 재현에서 결과 항목의 저신뢰 비율은 72~75% 에서 0.3% 로, 성공 비율은 63~67% 에서 77~79% 로 바뀌었다(옛 임베딩 모델, 새 모델 둘 다). 이미 쌓인 `avg_confidence` 와 `failure_count` 는 이 변경이 바꾸지 않는다. 인트로스펙션 스캔은 `recall_count` 가 0 인 행을 저신뢰, 고실패로 잡지 않는다. 운영자가 통계를 손으로 초기화한 뒤(#1744 코멘트의 SQL) 다시 recall 되기 전의 기억은 목록에 들어가지 않는다.
- **기억끼리 비교가 창 벡터와 옛 모델 벡터를 쓰던 문제** (#1731, #1732): 이웃 기억, 앵커(지역 검색의 앵커와 n-hop, 질의 필터), Sleep consolidation 군집, 검색의 텍스트 전용 backfill 이 저장 벡터를 직접 읽을 때 벡터 검색(#889)과 같은 규칙을 따릅니다. 기억 전체를 대표하는 native 행만 읽고, `minilm` 은 지금 모델로 만든 행만 씁니다. fallback 벡터 검색은 벡터 검색처럼 native 와 창 행을 함께 비교하고 지금 모델 행만 보도록 model 조건을 더했습니다. 이전에는 이웃 기억과 앵커가 기억의 아무 행이나 가장 최근 것을 골라, 긴 기억(창 행이 있는 기억)은 본문 일부의 창 벡터로 이웃을 찾았습니다 (운영 사본에서 창 행이 있는 기억 530건 중 111건). 모델을 바꾼 뒤 재색인이 끝나기 전에는 옛 모델 벡터를 새 모델 벡터와 한 군집, 한 점수에서 비교했습니다. 이제 재색인 전의 기억은 이 기능들에서 「임베딩 없음」으로 다뤄지고, 재색인되면 다시 들어옵니다. 읽기는 `shared/utils/current-native-embedding.ts` 한 곳입니다.
- 상태 탭(`.ops-status-layout`)과 같은 구조의 배치 작업·기억 찾기 레이아웃에 `flex:1` / `min-height:0` / `overflow-y:auto` 를 넣어, `.tab-panel` 의 `overflow:hidden` 아래에서도 휠·End 로 끝까지 내릴 수 있게 한다. e2e는 1280x720·390x844 에서 마지막 `.ops-row` 가 뷰포트 안에 들어오는지와 형제 탭 레이아웃 스크롤을 검사한다 (#1725).
- 남은 대시보드 탭(배치 작업, 기억 찾기, 앵커 맵, 검토 대기열 갱신 시각, 상태 임베딩 진단 시각)에서 영어 내부 키·원시 ms·ISO 시각·글자 단위 꺾임을 정리한다. 작업 이름은 한국어+키 병기, 간격은 「매일」「5분마다」, 큐/트리거는 한국어, 설명은 사람 문장(`batch-scheduler-job-descriptions`). 라벨 누락 테스트는 `REGISTERED_MANUAL_BATCH_JOB_TYPES`를 읽고, e2e는 390/1280 잘림과 간격 포맷터 되돌림 반증을 넣는다 (#1724).
- 리뷰 후속(#1726): 실행 이력 표에 `colgroup` 폭을 두고 표 칸 시각은 「11. 14. 오후 4:23」 짧은 형식, 설정 표도 `colgroup`+말줄임, 검토 헬스 `sampled_at`·앵커 상세 라벨을 한국어/한국 시각으로 맞춘다. 배치 탭 스크롤은 #1725/#1727. e2e는 colgroup/CSS 되돌림 반증을 포함한다.
- 리뷰 round 2(#1726): 설정 기본값 칸은 값+한국어 출처(경로는 title), 단추/배지 nowrap. 서랍 실행 이력은 항상 카드 쌓기(뷰포트가 넓어도 서랍은 좁음). 앵커 탭 좁은 폭에서 기억 상세 스크롤. 샘플 시각 UTC 제거·1시간/24시간. e2e는 설정 JS·서랍 CSS 되돌림 반증.
- 리뷰 round 3(#1726): 390 설정 카드는 키·설명·적용 안 됨을 풀폭 세로 쌓기. 배지 `::before` 장식 제거, `.ENV`→「환경 파일 값」. 서랍 「동작」 빈칸은 「없음」. e2e는 390 키 잘림·빈 배지를 잰다.
- 리뷰 round 4(#1726): 설정 기본값/변경 칸은 enum 값이 말줄임되지 않게 폭·줄바꿈. 앵커 목록 「슬롯 A」. 탭 소개·상세는 `word-break: keep-all`. e2e는 value clip 되돌림 반증.
- 검토 대기열 표가 1280 폭에서 기억 ID·기한을 글자 단위로 꺾고 `pending`/`eligible:`/`Memory ID` 영어를 그대로 보이던 문제를 고친다. `colgroup`/`th`에 칸 폭을 두고 후보 ID는 미리보기로 내린다. 390은 카드형 행. 기한 짧은 표기는 `formatDueShort`(공유 `formatDue`는 로케일 시각 유지). 상태·사유 한국어, e2e는 390/1280에서 줄 수·기한/상태 말줄임·사유 최소 폭을 잰다 (#1722).
- 상태 탭 `.ops-row` 를 이름 한 줄 + 값/기간/버튼(`.ops-row__meta`) 한 줄로 다시 잡고, 구역은 한 열로 둬 1280에서 값·기간이 카드 밖으로 잘리지 않게 한다. 모든 줄 이름과 LLM 접미사(`시도`/`기타 실패`/`호출 한도`)는 한국어, `7d`/`30d` 는 「최근 7일」「최근 30일」, 불투명 줄은 한 줄 설명. 라벨 누락 테스트는 `buildOpsSummaryZones` 가 내는 키를 읽는다. e2e는 칸이 카드 오른쪽을 넘지 않는지와 1280 한 줄 높이를 잰다 (#1716).
- 대시보드 앵커 맵이 첫 화면이 아닐 때(숨긴 탭에서 만들어질 때) 앵커 고리와 중심 인력이 크기 0 기준(왼쪽 위 모서리)에 놓이던 문제를 고쳤다. 창 크기가 바뀌거나 탭이 열려 크기가 달라지면 고리와 인력 목표를 새 크기로 다시 놓는다. 상태 탭의 초기 roving tabindex 와 그룹 칩도 기본 활성 탭을 따른다 (#1699).
- `GET /admin/ops/summary` `zones.system_ok.schema_version` 이 `MAX(version)` 문자열 최대(`"9.0"`)를 쓰던 것을 `readCurrentSchemaVersion` 으로 바꿔 실제 최신(`"66.0"`)을 낸다 (#1698).
- Claude Code 플러그인 `plugins/memento/.claude-plugin/plugin.json` 의 `version` 이 0.1.2 에 머물러 2.3.x 릴리스의 서버 버전이 플러그인 사용자에게 갱신으로 나가지 않았다. 서버 버전(2.3.10)으로 맞추고 `scripts/check-version-sync.ts` 가 이 파일도 같은 버전인지 검사한다.
- 의존성: hono 4.13.18, @hono/node-server 2.1.8 로 갱신한다(권고 GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v 해소).
- **새 상류 권고로 Security Check 가 실패하던 것을 푼다** (#1764): 개발 의존성 `picomatch`(수정 버전 없음, 권고 범위 `<=4.0.7`)를 `security/accepted-audit.json` 과 `docs/reference/{ko,en}/security.md` 표에 올린다(운영 트리에는 없다). `minimatch` 권고는 lockfile 에서 `@typescript-eslint/*` 8.73.0, `eslint` 10.15.0, `minimatch` 11.0.9 로 올려 해소한다. `scripts/check-production-audit-fixable.mjs --include-dev` 는 자체 권고 없이 다른 패키지를 거쳐서만 걸린 노드(`tinyglobby`, `fdir`, `vite`, `vitest`, `@vitest/coverage-v8`, `@typescript-eslint/*`)를 원인 패키지가 모두 고칠 수 없으면 고칠 수 없는 것으로 보고 허용 목록 없이 수용한다. npm 이 `vite` 를 낙관적으로 고칠 수 있다고 보고했기 때문이다. 이런 패키지에 자체 권고가 생기면 목록에 없어서 게이트가 막는다.
- **gemini 실패로 로컬 모델이 대신 임베딩한 벡터의 표기** (#1760): `GeminiEmbeddingService` 가 로컬 모델로 넘어간 결과에 제공자 `minilm` 을 달고, `UnifiedEmbeddingService` 는 제공자 서비스가 단 표기를 덮어쓰지 않습니다(openai 의 TF-IDF 대체도 같습니다). 예전에는 로컬 모델 벡터가 제공자 `gemini` 로 저장돼 native 판정과 재임베딩 대상 판정에서 로컬 모델 벡터로 읽히지 않았습니다. 이미 저장된 행은 고치지 않습니다.
- `[relevance_signal].scale` 의 코드 기본값(`ranking-weights-loader.ts` `DEFAULT_CONFIG`)을 2.0 에서 배포 toml 값 1.5 로 맞춘다 (#1759). #1729 가 toml 만 1.5 로 내려 toml 이 없는 설치는 앞 모델용 2.0 으로 돌았다. toml 이 있는 설치(운영 포함)의 순위는 그대로다.
- **Sleep consolidation 이 매시간 같은 기억을 다시 임베딩하던 것** (#1771): 묶기 후보 가운데 5줄 기록 라벨이 있는 기억(운영 474건)을 실행마다 라벨을 뗀 글로 로컬 모델에 다시 넣었다. 로컬 임베딩 캐시(256개)보다 많아 한 건도 맞히지 못했다. 이제 라벨 뗀 벡터를 서비스 안에 실행 사이에 두고(기억 ID, 라벨 뗀 글의 해시, 제공자로 확인) 새로 들어오거나 바뀐 후보만 계산한다. 묶기 결과, 예약, 설정은 그대로다. 운영 DB 사본에서 같은 후보로 연달아 돌린 두 번째 실행이 약 200초에서 0.6초로 줄었다(부하가 높은 기계에서 잰 값, 첫 실행은 그대로).
- 관리자 배치 작업 탭: 스케줄 설명이 두 줄에서 말줄임(`…`)과 `title` 전체 글을 보이게 하고, 한국어 이름이 없는 작업 ID는 한 줄 말줄임으로 글자 쪼개짐을 막는다. 레이아웃 전수 검사에 `.tab-panel` 의 `overflow-wrap: break-word` 직접 단언을 넣는다. 가동 요약 e2e mock 의 `1h` 를 `1시간` 으로 맞춘다 (#1728).
- **가끔 실패하던 망각 점수 비교 테스트** (#1781): `ForgettingAlgorithm` 은 기억마다 현재 시각을 따로 읽어 점수를 내는데, `#1749 다른 유형 수와 무관한 점수` 테스트가 그 계산을 두 번 하고 정확히 비교해 두 호출 사이에 시각이 넘어가면 소수 9자리 아래에서 어긋났다(2026-11-18 main `36735f1f` test-core 실패). 테스트가 시각을 고정해 결과가 결정적이 된다(운영 코드는 그대로). 같은 본문을 5,000번 반복했을 때 수정 전에는 이슈와 같은 어긋남(`0.5279907466045013` 대 `0.5279907466011582`)이 났고 수정 뒤에는 모두 통과했다.
- `/mcp` 의 `GET`/`DELETE` 에 규약대로 돌려주는 `405 Allow: POST` 를 `audit_log` 해시 체인에 failure 행으로 쓰지 않는다. `/mcp` 요청 24,361건(2026-10-19 이후) 중 비정상 1,448건(5.9%)의 94.7%(1,371건)가 이 405 였고, 제외하면 77건(0.3%)이다. `http-audit.jsonl` 에는 그대로 남는다. `recall` 에서 `type` 도 `memory_types` 도 없을 때의 오류 문구가 `memory_types` 대안을 알려 준다. 누락을 기본값으로 채우는 변경은 하지 않았다 (#1776)

### Removed

- **stdio 서버의 안 읽는 상태 플래그** (#1751): `ServerState` 의 `mcpServerInitialized`, 콘솔 덮어쓰기 플래그 둘과 스냅샷 메서드. 전송 연결 여부만 남겼다.
- **망각 정책의 안 읽는 설정과 필드** (#1749): `ForgettingPolicyConfig` 의 `forgetThreshold`, `hardDeleteThreshold`, `ttlHard`, `ForgettingResult.should_forget`, `ForgettingAlgorithm.shouldForget`. `@memento/core` 의 `deleteExpiredWorkingMemories` export 도 지웠다(관리 API 가 망각 정리를 쓴다).
- **쓰이지 않던 provider 병렬 검색** (#1729 PR 5): `VectorSearchService.providerHybridSearch`, `unifiedSearch`, `VectorSearchResultNormalizer` 와 타입 `ProviderHybridQuery`, `ProviderHybridResult`, `UnifiedSearchHit`, `UnifiedSearchResponse`. 운영 호출처가 없었습니다.
- **쓰이지 않던 임베딩 경로 정리** (#1729 PR 2): 운영 호출처가 없던 코드를 지웁니다. 동작은 같습니다.
  - 앵커 다시 걸기 서비스(`anchor-reanchor-service.ts`)와 `AnchorSearchService` 의 감싸는 메서드 넷(`calculateReanchorScore`, `analyzeAnchorUsage`, `autoReanchor`, `checkAndAutoReanchor`), 이것만 쓰던 `SearchOptions.autoMoveEnabled`, `VectorDimensionMismatchError`. 저장소 안에서 이 메서드를 부르는 곳은 테스트뿐이었습니다.
  - 임베딩 서비스 인터페이스와 여섯 구현의 `searchSimilar`, 이것만 쓰던 `SimilarityResult`. 유일한 호출처였던 관계 후보 재정렬은 이미 만든 새 기억 벡터로 바로 순위를 매깁니다. 같은 글을 한 번 더 임베딩하던 호출이 사라지고 고르는 후보는 같습니다.
  - 관련성 계산(`calculateRelevance`)의 임베딩 분기. 값을 넘기는 호출처가 없어 늘 0 이던 0.60 항만 지웠고, 다른 항의 가중치는 그대로라 점수가 같습니다.
  - npm 스크립트 `backup:embeddings`(`scripts/backup-embeddings.js`). provider 와 projection_type 없이 벡터를 JSON 으로 덤프하고 복원 경로가 없어 되돌리기에 쓸 수 없었습니다. DB 백업은 `npm run db:backup` 을 씁니다.
- 대시보드 「운영 개요」 탭과 전용 스크립트, 스타일을 지웠다. 카드가 모두 다른 탭으로 가는 링크뿐이라 새 정보가 없었고 「상태」 탭의 세 구역이 대신한다. `GET /admin/stats/forgetting` 은 문서에 적힌 관리자 API 라서 그대로 둔다 (#1700).
- 대시보드 「에이전트 세션」 탭을 지웠다. 운영에서 세션/관찰이 0행이고 어떤 결정에도 쓰이지 않는 화면이었다. 화면 전용 `--color-agent-*` 토큰도 함께 지웠다. `/api/v1/agent` 라우트, `agent_session`/`agent_observation` 테이블, `memento hook`/`connect` CLI, 지침 주입 훅은 그대로다. 되살리려면 이 변경을 되돌린다 (#1688).
- 대시보드 「랭킹 가중치」 탭과 가중치 변경 제안 API(`GET /admin/ranking/weights`, `GET/POST /admin/ranking/proposals`, `.../:id/patch`, `.../:id/preview`)를 지웠다. 운영에서 제안이 한 번도 저장되지 않았다. 서버 미리보기 설정 `RANKING_PREVIEW_ENABLED`, `RANKING_PREVIEW_TIMEOUT_MS`, `RANKING_PREVIEW_MAX_OLD_SPACE_MB` 도 함께 지웠다(남아 있어도 무시된다). 가중치 변경은 `config/ranking-weights.toml` PR 과 `npm run ranking:preview` 로 한다. `ranking_weight_proposal` 테이블(migration 064)은 그대로 둔다. 되살리려면 마지막 머지면 이 변경을 되돌리고, 아니면 태그 `pre-dashboard-b` 에서 해당 파일을 복원한다 (#1702).
- 검색 랭킹에서 순위에 영향이 없던 두 항을 지웠다. `usage` 는 모든 후보에 같은 상수(`min(1, ln2/10)`)였고 `duplication_penalty` 는 융합 레인에서 0 고정이었다. `[ranking_weights].delta`, `.epsilon`, 두 knob(`ranking_weights.delta`, `.epsilon`), `calculateUsage`, `calculateBatchUsage`, `calculateUsageSimple`, `calculateDuplicationPenalty` 가 사라지고 `config/ranking-weights.toml`, `config/ranking-profiles/*.toml` 에서도 키를 지웠다. 순위는 그대로이고 최종 점수는 모든 후보에서 기본 `delta = 0.10` 기준 0.00693(= 0.10·ln2/10)만큼 내려간다(`feedback-heavy` 프로파일은 `delta = 0.08` 이라 0.00554). 새 `ranking_version` 해시가 생겨 텔레메트리 `ranking_versions` 에 옛 값과 새 값이 함께 보인다 (#1694).
- **응답 계약 변경**: recall `include_score_breakdown` 응답과 `feedback` 스냅샷의 `score_breakdown` 에서 `usage`, `duplication_penalty` 필드를 뺐다(6슬롯 → relevance, recency, importance, feedback 4슬롯과 `total`). 옛 스냅샷은 그대로 둔다 (#1694).
- 대시보드 「기억 진화 데모」 탭과 `GET /admin/evolution-demo/*` 라우트, 전용 정적 셸, `docs/ko/evolution-demo.md` 를 지웠다. 데이터는 고정 시나리오 fixture 뿐이라 시스템 상태를 말하지 않았다. 로그아웃 상태에서는 탭을 활성화하지 않고 로그인 안내만 보인다. 되살리려면 마지막 머지면 이 변경을 되돌리고, 아니면 태그 `pre-dashboard-b` 에서 해당 파일을 복원한다 (#1703).
- 대시보드 「임베딩 상태」 탭과 의미 공간 탐색(UMAP 산점도, K-Means 클러스터)을 지웠다. 임베딩 상태는 「상태」 탭의 임베딩 카드(문제 건수, 제공자 선택, 종류별 상세와 문제 기억 목록, 용어 설명, 0건/N건 안내)로 합쳤다. `GET /admin/embedding-map` 라우트, `umap-js` 의존성(루트와 `memento-server`, `scripts/verify-npm-pack-bundle.js` 필수 목록 포함), 코어 `listMemoryEmbeddingMapCandidates` 와 `static/js/embedding-map-*.js` 를 함께 지웠다. `GET /admin/embedding-health` 응답은 그대로다. 복원: 태그 `pre-dashboard-b` 에서 해당 파일을 되살리거나 이 변경을 되돌린다 (#1701, #1690, #1691).

## [2.3.10] - 2026-11-09

### Added

- Admin 대체 후보 목록·상세에 LLM `evidence_quote` 를 노출합니다. 값이 없으면 「인용 근거 없음」을 표시합니다 (#1640).
- consolidation: env `CONSOLIDATION_MODE` 로 Sleep consolidation 출력을 `summarize`(기본, LLM 시맨틱) 또는 `link`(원본 episodic 을 `REFERENCES` 로만 묶고 importance 는 유지) 로 고릅니다. 잘못된 값은 `[CONFIG WARN]` 후 `summarize` 로 동작합니다 (#1627).
- Admin `GET /admin/memory/supersede-candidates` 로 대체 후보 목록(판정·project·lifecycle 필터, 페이지)을 조회하고, 대시보드 「대체 후보」 탭에서 old/new 미리보기·승인·복원·거절을 처리합니다. 거절은 `dismissed_at` 과 `memory_supersede_event` `dismissed` 감사(migration 065)로 남기며 같은 입력 해시 재스캔을 막습니다. `SUPERSEDE_APPLY_ENABLED=false` 이면 UI 와 apply/restore 가 403 이고 거절만 가능합니다 (#1618).
- 개발: `scripts/verify-supersede-integration.ts` 는 운영 DB 사본에서 대체 승인과 복원을 걸고 읽기 경로별 대체된 기억 노출, 범위 유출, 역사 조회, 복원 뒤 원상태, live 포인터 0개와 N개의 지연과 실행 계획을 잽니다. 사본에 후보가 없으면 2B 짝짓기를 LLM 없이 돌려 판정만 합성합니다 (#1614).
- 개발: 수면 통합 재생 rubric v1.1(`tests/fixtures/search-quality/consolidation-replay-v1.1/`)을 추가합니다. v1 의 작업 잡음과 원본 보존 12시퀀스 36시점을 경계 B1~B4 와 기본 금지 주장 DF1~DF5 를 사전등록한 rubric 으로 두 판정자에게 다시 판정받고 서로 다른 공급사 조정자 두 명의 교집합으로 합산했습니다. 계약 gold 23/36(작업 잡음 17/18, 원본 보존 6/18), complete 5/12 입니다. dev 재주석이며 A/B/D 채택 근거가 아닙니다. 생성기와 합산기(`scripts/build-consolidation-replay-v11-panel.ts`, `build-consolidation-replay-v11-adjudication.ts`, `aggregate-consolidation-replay-v11-panel.ts`)는 모델을 호출하지 않습니다 (#1574).
- 개발: A/B/D 비교용 새 합성 test 가족 `consolidation-replay-v2`(`tests/fixtures/search-quality/consolidation-replay-v2/`)를 사전등록합니다. 다섯 층 40시퀀스(층당 dev 1, test 7), 120시점의 블라인드 판정 패킷이며 rubric v2 는 v1.1 에 과거 회차 관찰(B5)과 `P_omit` 정의를 더했습니다. 판정 합산 규칙(근거 집합이 갈릴 때의 동결, `contract_agreement` 와 탐침 일치 검사)은 `scripts/lib/consolidation-panel-decision.ts` 로 옮겨 v1.1 합산기도 같이 씁니다. 두 판정자와 서로 다른 공급사 조정자 두 명의 합산 결과 계약 gold 86/120, test complete 10/35 로 사전등록 관문(짝 16, 층별 2)을 넘지 못해 `inconclusive` 이며 A/B/D 는 실행하지 않았습니다(`scripts/aggregate-consolidation-replay-v2-panel.ts`, 보고서 `docs/reports/2026-11-03-issue-1624-consolidation-replay-v2-panel.md`). 모델 호출 0회입니다 (#1624).
- 문서: 저장소 루트 `REVIEW.md` 에 영역별 실패 유형(근거 이슈 번호 포함), 리뷰 제외 경로, Nit 상한, 리뷰 결과 형식(발견 건수, Important/Nit/Pre-existing, 검증 증거 판독 표)을 둡니다. `AGENTS.md` 문서 표에서 가리킵니다 (#1629, #1630).

### Changed

- Admin 대시보드: `static/css` 간격·레이아웃 직접 값(padding/gap/radius/width 등)을 `tokens.css` 토큰으로 옮깁니다. 화면 계산값은 동일합니다 (#1660).
- 개발: 테스트 감사 2회차 테스트 정리. RetryManager 백오프 테스트가 `onRetry` delay 로 지수 백오프를 단언하고, 마이그레이션 `validateBefore`/`validateAfter` 실패를 각각 테스트합니다. 중복과 동어반복 spec 3개를 지웁니다.
- 검색: 대체 포인터만 있는 무필터 벡터 검색(KNN, hybrid, 임베딩 fallback)이 임베딩 전체를 KNN 전에 나열하지 않습니다. 포인터가 숨기는 임베딩 행 수만큼 KNN 을 더 깊게 판 뒤 바깥에서 걸러 현재 기억 top-K 를 유지합니다. 운영 DB 사본(12,763건, 포인터 5건)에서 무필터 KNN p95 비율이 2.55→1.05, hybrid 1회 1.39→1.00 이 됐습니다. `bench-supersede-off.ts` 가 켜진 상태 p95 비율 1.3 이하를 단언합니다 (#1615).
- 개발: 도메인 간 import 는 대상 도메인 `index.ts` 공개 API 로만 허용하는 architecture 검사를 추가하고, cross-import 74건(embedding 27건, search 25건, 나머지 22건)을 공개 index 로 옮겨 allowlist 를 77→3 으로 줄였습니다. 남은 3 edge 는 구체 `RelationGraph` import 로 `relation/services/relation-graph.js` 고정 목록 검사 대상입니다 (#1610, #1611, #1612, #1613).
- 개발: `PR Risk` 워크플로가 이미 붙은 더 높은 risk 라벨(수동 상향)을 점수로 낮추지 않습니다. 코멘트에 점수 등급과 유지된 라벨을 함께 적고, 낮추려면 라벨을 직접 뗍니다. 검색 경로(`domains/search/` 전체, `shared/utils/memory-filter-sql.ts`)의 동작 코드 변경은 점수와 무관하게 최소 medium 입니다. 사람이 risk 라벨을 바꾸면 워크플로가 다시 돌고, 머지 게이트는 risk 라벨이 둘 이상이면 가장 높은 등급을 씁니다 (#1619).
- 개발: `scripts/pr-merge-gate.ts` 가 low/medium/high 공통으로 현재 head 의 `agent-review` approve(리뷰어 모델별 마지막 마커, 저장소 소유자 코멘트 줄 머리만)를 요구하고, 마커 4개(3회 초과)면 멈춥니다. high 는 줄 머리 Codex 마커(과도기, 소유자 코멘트만) 또는 `author-model` 과 다른 알려진 모델 계열 approve 와 사용자 승인 라벨을 요구합니다. overflow 재개는 `! … --merge --allow-review-overflow`(사용자 직접). Claude Code 훅이 `--allow-review-overflow` 를 막습니다 (#1631, #1633).
- 개발: 낮은 가치 테스트 정리(단언 없는 placeholder, 대상 미호출, 중복, 이름과 다른 테스트).
- 개발: 테스트 감사 2회차 운영 코드 정리. 운영 호출처가 없는 `scripts/simple-update-wrapper.ts`, `scripts/simple-migrate-wrapper.ts`, `clearConfigCache`, core `mcpLogger` 스텁의 `setServer`/`logMCPProtocol` 과 그것만 보거나 다른 테스트와 겹치던 테스트를 지웁니다.
- consolidation: 클러스터 판정(`JevClusterJudge`)이 (seed 내용 sha256, member 내용 sha256, judge model, 프롬프트 버전) 키로 점수를 프로세스 메모리에 캐시합니다. 같은 내용의 쌍은 다음 run 에서 Jev 를 부르지 않고, 임계값은 캐시 뒤에 적용합니다. 실패, NaN 점수는 캐시하지 않고, 10,000쌍을 넘으면 가장 오래 안 쓴 쌍부터 버립니다. 재시작 뒤 첫 run 은 다시 판정합니다. `Consolidation judge:` 로그에 `cacheHit` 이 붙습니다 (#1668).

### Fixed

- llm-usage: consolidation 요약 Ollama 경로가 `OllamaChatLlmAdapter` 기록 뒤에 attempt 를 한 번 더 쓰던 이중 기록을 제거합니다. 빈 응답은 adapter success 1행과 defer `empty_response` 만 남깁니다 (#1672).
- llm-usage: attempt 기록에 호출부 `latencyMs` 를 넘기고, provider 응답에 토큰 수가 있으면 함께 채웁니다. 성공·실패·timeout attempt 모두 지연을 남겨 판정 경로 비용을 볼 수 있습니다 (#1669).
- 대체 후보 스캔: 거절은 거절 당시 old/new 내용 sha256 에 묶인다. 내용이 같으면 model·prompt 만 바뀌어도 다시 판정하지 않고, 내용이 바뀌면 다시 판정한다. 스캔 요약에 `skippedDismissed` 를 따로 센다 (#1665).
- test/docs: #1656–#1659 리뷰 비차단 6건. `avg_confidence` 누적 평균 문서화, ops-like 저신뢰 비율 상한 0.55, 품질 리포트 overall/`QUALITY_NAMESPACES` 빈 namespace `unmeasured` 단언, Jobs 타임라인에 `deferred_count` 표시, `minQueryChars` 9/10 리터럴 단언 (#1661).
- batch: Sleep consolidation quota 미룸(`deferred:quota_exceeded` 등)을 `job_run.details_json.deferred_count` 로 남기고, 예외만 `error_count` 에 셉니다. 미룸만 있으면 실행은 계속 성공입니다 (#1652).
- meta-memory: `calculateConfidence` 가중치를 `0.9·final_score + 0.1·vectorScore` 로 맞춰 상한이 1.0 이 되게 합니다. consolidation 가중 제거 뒤 남았던 `0.6·final + 0.1·vector`(상한 0.7)는 임계 0.5 와 겹쳐 recall 된 기억의 거의 전부가 저신뢰로 잡혔습니다. hint 문구만 쓰는 지표이며 리뷰 후보·망각 경로는 그대로입니다 (#1651).
- Admin 대체 후보: 목록의 `lifecycle_status` 가 읽기 경로와 같게 live target 기준으로 계산되고(`target_deleted`, `dangling_pointer`), 행에 `old_superseded_by` 를 실어 댕글링 포인터를 restore 로 정리할 수 있습니다. `compatible` 등 비승인 판정은 UI 에서 승인을 막습니다 (#1637, #1638).
- Admin 대체 후보: `target_deleted`/`dangling_pointer` 행은 서버(`memory_deleted`/`dangling_pointer` 거부)와 같게 승인을 막고 되돌리기 안내를 표시하며, 댕글링에서 거절은 허용합니다. VM 패널 스펙에 상세 DOM·restore 요청 본문·호환 판정 차단 회귀를 넣었습니다 (#1645).
- Admin 대체 후보: `target_deleted` 는 `dismissSupersedeCandidate` 가 `already_applied` 로 막는 구간과 맞추어 거절 버튼을 비활성화하고, 되돌린 뒤 거절 안내 문구로 안내합니다. `old_superseded_by` 가 이 행의 새 기억과 다를 때는 `already_superseded` 와 같게 승인을 막습니다 (#1646, #1647 리뷰).
- Admin 대체 후보: 목록 렌더링을 `textContent` 로 바꾸고, 거절한 `(old_memory_id, new_memory_id)` 쌍은 모델·입력 해시가 바뀌어도 재스캔하지 않습니다. 대시보드는 `mementoAdminFetch` 를 쓰고 거절 사유를 필수로 받으며, `SUPERSEDE_APPLY_ENABLED=false` 이면 복원 버튼도 비활성화합니다. migration 065 `down` 은 `dismissed` 감사 행을 지우지 않습니다 (#1618, PR #1621).
- 개발: `scripts/pr-merge-gate.ts` 가 같은 head 의 취소된 중복 CI 실행(`cancel-in-progress`)을, 같은 `workflowName`·job 이름의 비취소·비 SKIPPED 실행이 있을 때만 판정에서 제외합니다. 취소만 남으면 기존처럼 실패로 봅니다 (#1634).
- 대체 후보: Sleep consolidation 요약이 사용자가 남긴 기억을 대체하는 쌍을 짝짓기에서 뺍니다(`origin_source.tool = 'sleep-consolidation'` 인 새 기억과 `caller = 'user'` 인 옛 기억). 사용자 기억이 요약을 대체하는 쌍과 요약끼리의 쌍은 그대로 판정합니다. 판정 프롬프트(`supersede-v2-*`)는 같은 주제라도 다른 도구, 에이전트, 환경, 대상을 설명하면 `compatible` 로 둡니다. 운영 DB 사본 재생에서 user→요약 쌍 21건이 0건이 되고, 2026-11-02 거절한 confirmed 오판정 2건이 후보에서 빠집니다 (#1622).
- Admin 대체 후보: 상세 화면에서 기존 단건 API로 old/new 전체 본문을 표시합니다. 두 본문을 모두 불러오기 전과 조회 실패 시 승인을 막고 이유를 표시합니다 (#1636).
- 개발: `scripts/pr-merge-gate.ts` 가 취소된 중복 CI 실행을 걸러냈을 때만 `mergeStateStatus=UNSTABLE` 을 통과시키고(비필수 체크 실패로 생긴 `UNSTABLE` 은 그대로 대기), 다른 PR 머지 직후의 `UNKNOWN` 은 3초 간격 최대 4회 다시 조회합니다 (#1648).
- 품질 리포트: 일일 리포트가 정답셋 없는 search 를 빼고 `pass` 로 집계하던 문제를 고칩니다. 미측정 namespace 와 지표는 `unmeasured`, 임계값이 없는 지표는 `no_threshold` 로 `summary.overall_status`, `namespace_status`, `latest_metrics` 에 드러나고(`pass` 는 임계값을 통과한 지표만), v2.0.0 에서 제거된 consolidation 지표 행은 품질 측정 때 `quality_metrics` 에서 지웁니다. `summary` 에 `no_threshold_metrics`, `unmeasured_metrics` 를 추가했습니다 (#1650).
- case 지침 훅: `<task-notification>` 백그라운드 작업 알림과 양끝 trim 뒤 10자 미만 프롬프트(인사, `진행상황 알려줘` 같은 짧은 발화)는 case recall 을 부르지 않습니다. 2026-11-06~07 shadow 로그 140건 중 63건(알림 39, 짧은 발화 24)이 해당하며, 그중 case 가 선택된 호출은 0건이었습니다 (#1653).

## [2.3.9] - 2026-11-02

### Changed

- MCP 리소스 `findMemoryResourceRowById`·`listRecentMemoryResourceIds` 의 owner/project 범위 SQL 을 `callerMemoryScopeSql` 로 통일합니다. supersede·삭제 필터는 `buildMemoryFilterSql` 을 그대로 씁니다 (#1604).

### Fixed

- `remove_relation` 은 superseded 끝점을 가진 간선을 삭제하지 않는 동작을 #1552 와 같게 문서화합니다. 역사 간선 삭제용 MCP 옵션은 추가하지 않습니다 (#1604).

## [2.3.8] - 2026-11-01

### Security

- 관계 추출 후보와 재앵커 후보: `remember` 뒤 자동 관계 추출은 새 기억과 같은 owner, 같은 project 의 현재 기억(삭제, 대체 제외)만 후보로 씁니다. 재앵커 분석은 호출자 범위를 받아 n-hop 탐색에 넘깁니다.

### Fixed

- 기억 읽기: ID 리소스·앵커·주입·국소 검색·관계/BFS·이웃·관리 그래프·통합 후보에 현재 상태를 적용합니다. `recall`·관계 조회의 `include_superseded: true` 및 MCP 리소스의 같은 쿼리 옵션으로 역사 조회를 명시하며, 호출자 범위와 삭제 필터를 유지합니다. 대체된 기억으로 자동 앵커를 설정하지 않고 대상 삭제 시 원본을 다시 노출합니다 (#1552 2단계).

## [2.3.7] - 2026-11-01

### Added

- 런타임 설정 override: 조정 가능한 12개 키를 DB override 로 얹고 `GET /admin/settings`, `PUT /admin/settings/:key`, `POST /admin/settings/:key/revert` 로 조회, 변경, 되돌립니다. 변경마다 이전/새 값, 세션 actor, 사유를 `setting_override_event`(migration 063)에 남기며 재시작 뒤에도 유지됩니다. 재시작이 필요한 키는 `pending_restart` 로 드러냅니다 (#1582).
- Admin 대시보드 설정 탭: 조정 가능한 설정 12개의 실효값, 출처, 코드 기본값과의 차이, 마지막 변경을 보여 주고 사유를 받아 변경하고 되돌립니다. `GET /admin/settings/events` 로 변경 이력을 조회하며 변경과 되돌리기 API 는 사유가 필수입니다 (#1583).
- Admin 랭킹 가중치 제안: 대시보드 랭킹 가중치 탭과 `GET /admin/ranking/weights`, `POST/GET /admin/ranking/proposals`, `GET .../:id/patch`, `POST .../:id/preview` 로 knob 13개의 제안을 `config/ranking-weights.toml` patch 로 저장합니다(`ranking_weight_proposal`, migration 064, 사유 필수, 행은 수정 불가). `npm run ranking:preview` 가 현재 값과 제안 값을 benchmark-v3 split 의 dev 쿼리로만 비교하고 held-out 은 실행하지 않습니다. 서버 미리보기는 `RANKING_PREVIEW_ENABLED=true` 일 때만 별도 프로세스로 실행하며 기본은 꺼짐입니다. 운영 값은 patch 를 PR 로 머지하고 배포할 때만 바뀝니다 (#1584).

### Fixed

- 절차 실행 증거: `recordProceduralExecution`이 environment·tool_version·case_id를 trim 해 저장하고 `evaluateProceduralAdoption`도 같은 정규화로 비교합니다. detail 은 4KB UTF-8 상한을 넘기면 잘라 표시를 붙이고, `CallerMemoryScope` 밖 기억은 `memory_not_found`와 동일하게 거절합니다. 같은 `run_id`로 잘린 detail만 다른 재전송은 `already_recorded`가 될 수 있습니다. 플래그 기본값과 스키마는 그대로입니다 (#1594, #1598).
- Admin 설정 즉시 조정(`SEARCH_REJECTION_GATE`, `SUPERSEDE_CANDIDATE_SCAN_ENABLED`)이 override 후 재기동 없이 검색 기각 게이트와 대체 후보 스캔 설정에 다시 묶입니다. `CONSOLIDATION_JUDGE`는 SleepConsolidationService에 부팅 시 주입된 판정기를 바꿀 수 없어 재기동 필요로 분류합니다 (#1599, #1600 리뷰). 되돌리기 확인 창은 env 원문이 아니라 override 적용 전 부팅 실효값(`revert_target_value`)을 보여 줍니다. 재적용 훅 실패 시 env·override를 롤백하고 소비자를 복원 값으로 한 번 더 맞춥니다. 롤백돼도 append-only 감사 event는 남습니다 (#1600 r2).
- Reflexion 관찰 분리: `REFLEXION_OBSERVATION_ONLY`에서 pinned reflexion episodic 총량을 `REFLEXION_OBSERVATION_PINNED_MAX`(기본 256)로 제한하고 초과분을 unpin합니다. dedup 키용 오류 문구에서 가변 id·시각·숫자를 치환합니다 (#1578).

## [2.3.6] - 2026-11-01

### Security

- 이웃 조회(`recall` 의 `include_neighbors`, `get_memory_neighbors`), MCP `resources/list`·`resources/read`, WebSocket 앵커 맵 구독이 토큰에 묶인 owner, project 범위를 일관되게 적용하고 soft-delete 기억을 돌려주지 않습니다. 바인딩 없는 호출자는 기존과 같습니다.
- `search_local` 과 관계 도구(`get_relations`, `visualize_relations`, `extract_relations`, `add_relation`, `remove_relation`)가 토큰에 묶인 project 범위도 적용하고 soft-delete 기억을 결과, 후보, 연결 대상에서 뺍니다. 바인딩 없는 호출자는 soft-delete 제외만 달라집니다.
- `export` 도구가 토큰에 묶인 owner, project 범위를 적용합니다. HTTP owner-scope 미들웨어와 감사 분류가 보던 도구 이름을 실제 등록명 `export` 로 맞추고(문서의 `/tools/export_memories` 도 `/tools/export` 로 정정), 바인딩 호출자의 소유 확인이 soft-delete 기억을 제외합니다.

### Added

- LLM 사용량: 기능별 attempt(success/429/기타)와 logical 최종 경로를 Pacific 날짜로 저장하고 `GET /admin/telemetry/llm-usage`로 조회합니다. 코드에 일일 cap 은 두지 않습니다 (#1546).
- `GET /admin/ops/summary`와 `npm run ops-report`로 기존 admin·품질 조회만 묶어 네 가지 운영 질문(검색·배치·LLM 압력·품질)을 기간·분모·미측정 상태와 함께 보여 줍니다. LLM 사용량(#1546)이 없으면 해당 항목은 미측정으로 표시합니다 (#1561).
- Jev 관계 평가: 사용자 승인 합성 48쌍, 고정 모델 440회 비교와 후보별 회귀를 기록합니다. 사전 기준 미충족으로 질문 변경은 적용하지 않습니다 (#1470).
- Admin 대시보드 배치 작업 탭: `GET /admin/batch/stats`의 `jobs[].description`과 스케줄 표·드로어·「이건 뭔가요」 가이드에 스케줄별 역할 설명을 표시합니다 (#1464).
- 운영 recall 감사: private 요청의 주간 무작위 5건 추출 도구와 agent_panel 판정·보류·분모 절차를 추가합니다. 원문은 `.local/`에만 두며 현재성 자동 검사는 #1551→#1552 이후로 남깁니다 (#1562).
- Agent Skill: `docs/skills/memento-cli-for-ai/SKILL.md`로 터미널 전용 에이전트가 `memento recall`/`remember`/`memory_injection` 워크플로를 발견하도록 안내합니다 (#112).
- 채택 계약 평가: 한국어 합성 60건의 독립 `agent_panel` 판정과 합의·보류·SHA를 동결합니다. gate/답 계약 57건, retrieval 계약 55건을 분리하며 성능은 미측정으로 둡니다 (#1545).
- 수면 통합 비교: `consolidation-replay-v1` 30시퀀스의 사전등록·agent_panel 교집합 계약 58건/보류 32건을 동결합니다. complete test 10/25로 채택 판정은 inconclusive이며 A/B/D는 미실행입니다 (#1553).
- 대체 후보 판정: `SUPERSEDE_CANDIDATE_SCAN_ENABLED=true`(기본 꺼짐)일 때 `supersede_candidate_scan` 배치가 같은 범위의 옛/새 기억 쌍을 확정/확인 대기/양립으로 분류해 `memory_supersede_candidate`(migration 059)에만 기록합니다. 기억은 바꾸지 않으며 입력 해시·출처·모델·프롬프트 버전을 남기고 429 를 받으면 그 run 을 멈춥니다. 평가 runner(`scripts/evaluate-supersede-candidates.ts`)는 있으나 실측은 미실행입니다 (#1548).
- Reflexion: 기본 off인 `REFLEXION_OBSERVATION_ONLY`를 켜면 실패 관찰·미검증 후보를 고정 episodic으로 분리하고 기존 절차 갱신·자동 채택을 막습니다. 기존 회고는 그대로 조회합니다 (#1547).
- 직접 대체 승인과 복원: `SUPERSEDE_APPLY_ENABLED=true`(기본 꺼짐)일 때 `POST /admin/memory/supersede-candidates/:id/apply` 가 확정 또는 확인 대기 후보 하나를 `memory_item.superseded_by`(migration 060) 포인터로 적용하고 `POST /admin/memory/items/:memory_id/supersede/restore` 가 되돌립니다. 포인터 변경과 `memory_supersede_event` 감사 사건(actor 는 대시보드 세션)은 한 트랜잭션이며 CAS 로 경쟁 승인, 순환, 판정 뒤 본문 변경, 범위 불일치를 거절합니다. target 이 지워지면 옛 기억은 쓰기 없이 다시 현재가 되고, 남은 포인터는 restore 로 정리해야 새 승인을 겁니다(`dangling_pointer`). 검색 레인은 아직 포인터를 읽지 않으므로 #1552 전에는 켜지 않습니다. Admin `:memory_id` 경로 파라미터는 접두 없는 UUID 기억도 받습니다 (#1551).
- 절차 채택 회귀 게이트: `PROCEDURAL_EXECUTION_EVIDENCE_ENABLED=true`(기본 꺼짐)일 때 `recordProceduralExecution` 이 실행 결과를 절차 행 id, 기록 시점 본문 해시, 환경(environment, tool_version), case, replay/held_out 으로 `procedural_execution_evidence`(migration 061)에 남깁니다. 같은 `run_id` 는 한 번만 남습니다. `evaluateProceduralAdoption` 은 미검증 후보가 시리즈의 제공 버전이 같은 환경에서 성공한 case 를 실패하거나 빠뜨리거나, held-out 증거 없이 replay 만 있거나 held-out 을 한 번이라도 실패하면 통과시키지 않습니다. 같은 case 에 성공과 실패가 섞인 제공 버전 결과는 기준선 성공으로 세지 않고, workflow_name/skill_name 이 시리즈와 다른 후보는 판정하지 않습니다. 빈 환경/case 와 잘못된 kind 는 `invalid_input` 으로 거절하고, 증거 테이블은 트리거로 UPDATE/DELETE 를 막습니다. 다른 버전과 다른 환경, 기록 뒤 바뀐 본문의 결과와 helpful feedback 은 세지 않습니다. 판정만 돌려주고 기억은 바꾸지 않습니다. 호출 경로와 패키지 export 는 아직 없습니다 (#1550).

### Fixed

- 예약 배치: `job_run`에 처리 건수, 오류 수, 요약 `details_json`을 기록합니다. 예약 래퍼가 `BatchJobResult`를 반환하고 coordinator가 수동 실행과 같은 요약 필드를 저장합니다 (#1559).
- 수면 통합: LLM 미설정·실패·429 시 extractive 한 줄 복사로 통합하지 않고 클러스터를 미룹니다. 429 는 같은 run 의 남은 클러스터 처리도 중단합니다. 병합 요약이 비어 있으면 에피소딕 `is_consolidated`/중요도를 바꾸지 않습니다 (#1549).
- 관계 추출: OpenAI 경로가 출력 상한을 `max_completion_tokens`로 보냅니다. gpt-5.x 계열 모델이 `max_tokens`를 400으로 거절해 관계 추출이 실패하던 문제를 고칩니다 (#1532).
- 품질 측정: 정답셋이 없을 때 precision/recall 0으로 기록하던 동작을 미측정 상태로 구분합니다. collector metadata·metric_states가 recorder·evaluator·리포트까지 유지됩니다 (#1560).
- PR·weekly 검색 품질 벤치마크의 시드·랭킹 기준 시각을 고정해 날짜 경과만으로 MRR 게이트가 실패하던 문제를 고칩니다. 30초 제한은 실제 경과 시간으로 측정합니다 (#1572).
- Reflexion 관찰 분리: 같은 오류의 이벤트 ID가 달라도 범위별 시간 창에서 중복을 막고, 동시 요청·임베딩 실패 뒤 재시도의 고정 행 누적을 제한합니다. 플래그 off의 중복 등록 순서도 복원합니다 (#1547, #1576).
- 검색: 직접 대체된 기억을 텍스트·LIKE·KNN·hybrid·임베딩 fallback의 후보 LIMIT 전에 제외합니다. 무필터 검색의 현재 기억 top-K를 보존하며 대체 대상 삭제 시 원본을 다시 노출합니다. 매 요청의 partial index probe(migration 062)로 살아 있는 대체 포인터가 없고 범위 필터도 없으면 기존 벡터 SQL을 유지합니다. `filters.id`도 현재성 필터를 적용하며 역사 조회는 후속 단계에서 완성합니다. 적용 기능의 기본값은 계속 꺼짐입니다 (#1552 1단계).

### Changed

- 설정과 로거: 런타임이 읽지 않던 검색 기본/최대 건수, 망각 계층별 TTL 4종, 로그 파일 경로 환경변수 7개를 설정 객체, 검증기, 템플릿, compose 화이트리스트, 문서에서 제거합니다. 일반 `logger.ts`(`logToStderr`)도 `mcp-logger.ts`와 함께 `LOG_LEVEL`(기본 `info`)을 따르도록 연결합니다. 기존 `.env`에 제거된 키가 남아도 기동에는 영향이 없습니다 (#1587).
- 관계 추출 LLM 호출: provider 별로 갈려 있던 세 함수를 공용 chat LLM 포트(`@memento/core` `shared/services/chat-llm`)로 모읍니다. 출력 상한과 thinking 정책, provider 별 파라미터 이름이 어댑터 한 곳에 있습니다. `LLM_PROVIDER*`, `LLM_MODEL*` 환경변수 계약과 provider 선택 동작은 그대로입니다 (#1532).
- 구조 문서: 패키지·의존·MCP 도구 등록의 정본을 `docs/agents/architecture.md`로 모으고, ko/en 아키텍처·`DEVELOPMENT_RULES`·`AGENTS.md`의 어긋난 수치·의존 화살표를 코드 기준으로 맞춥니다 (#1533).
- 에이전트 지침: `.cursor/rules` 과잉을 `AGENTS.md`/`docs/agents` 포인터로 줄이고, 문서와 코드가 어긋난 gotcha·heal·랭킹 설명을 맞춥니다 (#1530).
- DDL 출처: `shared/utils/ensure-*` 런타임 호출과 `schema-initialization.ts` 를 제거합니다. 레거시 전체 스키마 부트스트랩은 테스트 헬퍼로, idempotent DDL 은 migration·`schema.sql` 경로만 씁니다 (#1535).
- `memory_item` SQL 접근 파일을 실측 80개에서 72개로 줄이고 허용 목록으로 동결합니다. server 8파일의 질의를 core 기억 저장소 함수로 옮깁니다 (#1531).
- 개발: 임베딩 서비스·저장소 포트·공용 알림의 소유 위치를 정리해 도메인 양방향 의존을 없애고, shared·도메인 DAG·tools 경계를 검사합니다 (#1534).

## [2.3.5] - 2026-10-29

### Security

- 인증: `MEMENTO_API_TOKENS` 파싱 시 secret 최소 길이를 32자로 검증합니다. 32자 미만 항목은 경고 후 무시하며 서버 기동은 유지합니다.
- 공급망: Claude Code 플러그인(`plugins/memento/.mcp.json`)의 `memento-mcp-server` 실행 버전을 현재 릴리스 버전으로 고정하고 `check-version-sync` 검사 대상에 추가합니다.
- MCP SDK를 1.32.2로 갱신하고 `@hono/node-server`를 패치 버전 2.1.3 이상으로 제한해 GHSA-rmxm-3fg6-px4f 의존성 보안 경고를 해소합니다.
- 파일 경로 허용 검사는 문자열 접두사가 아니라 디렉터리 경계 기준으로 판정합니다. 허용 경로와 이름만 겹치는 형제 경로는 거부합니다.
- 로그 PII 마스킹과 에이전트 이벤트 redaction이 같은 비밀값 집합을 가립니다. 로그 쪽에 AWS, GitHub, Slack, `sk_live_` 계열 키, `Bearer` 헤더, 32자 이상 hex 및 고엔트로피 문자열을, 에이전트 이벤트 쪽에 `*_API_KEY=`, `*SECRET*=`, `pwd`/`passwd`, `bearer=`, `key=` 할당을 추가합니다.
- 도구 결과 캐시를 활성화하면 호출자의 agent·project와 토큰 바인딩별로 결과를 분리합니다. 캐시 기본값은 비활성 상태를 유지합니다.

### Added

- Case 지침 주입: Codex `UserPromptSubmit`과 Cursor `beforeSubmitPrompt`에도 Claude Code와 같은 선택·로그 계약을 붙입니다. Cursor stdout은 `additional_context` 스키마입니다 (#1496).
- Case 지침 주입: `MEMENTO_DIRECTIVES_CASES_DIR` 마크다운 폴더로 서버 없이 같은 선택·로그 계약을 씁니다. 지침 한 줄이 case 하나이고, 설정 시 서버 recall보다 폴더가 우선합니다 (#1495).
- CI: 사용자 영향 경로(`packages/*/src/**`, `static/**` 등)를 변경한 PR에서 `CHANGELOG.md`의 `[Unreleased]` 절 갱신 여부를 검증하는 PR 단위 게이트를 추가합니다 (#1489).

### Fixed

- 서버: 전역 설치의 npm bin symlink로 실행해도 `memento-mcp-server`와 `memento-dev`가 기동하도록 직접 실행 판별을 고칩니다 (#1513).
- `scripts/bench-release-latency.ts`: 릴리스 worktree 두 개를 같은 DB 사본에 붙여 recall, remember, 관계 추출 로컬 구간 p50/p95 를 비교합니다 (#1490).
## [2.3.4] - 2026-10-28

agent 나 project 에 묶인 API 토큰이 다른 owner 의 절차 기억을 덮어쓰거나 비교 조회하고, 관계와 국소 검색 결과로 다른 owner 의 기억 id 에 닿던 경로를 막습니다. project 만 묶인 토큰도 운영자 전용 경로에서 막고, rate limit 은 검증된 신원으로만 셉니다. 설치형 CLI 는 작업 디렉터리 `.env` 로 API 키를 원격에 보내지 않습니다. 여러 agent 나 project 에 토큰을 나눠 쓰는 배포는 업그레이드를 권합니다. 이 밖에 case 지침 관련도 하한, lifecycle 캡처 끄기, 전역 설치 `memento` bin 이 들어갑니다.

### Security

- 관계 추출(`extract_relations` 및 기억 저장 시 관계 추출)에서 모델이 반환한 대상 식별자를 인가된 후보 기억 집합으로 한정하고, 관계 저장 직전 양 끝점의 소유자 일치 여부를 검증합니다.
- 국소 검색(`search_local`) 결과의 중첩 경로 추적 목록(`predecessor_ids`, `predecessor_id`)에서 바인딩된 호출자 소유가 아닌 기억 식별자를 걸러내고, 다중 홉 탐색 단계에 소유자 범위를 전달합니다.
- 절차 기억의 암시적 갱신 대상을 호출자의 owner·project로 제한하고, 일반 갱신에서도 같은 쓰기 경계를 검증합니다.
- recall의 절차 버전 비교와 버전 목록에 소유자 검증을 적용하고 삭제된 비교 대상을 제외합니다.
- 설치형 CLI는 작업 디렉터리 `.env`를 기본으로 읽지 않습니다. `--env-file`, `--config-dir`, `MEMENTO_CONFIG_DIR`, `~/.memento/.env`만 읽습니다.
- `doctor`, `status`, `demo`의 원격 HTTP(S) 주소는 `--endpoint`를 넘긴 경우에만 사용합니다.
- 루프백(`127.0.0.1`, `::1`, `localhost`)이 아닌 주소로는 `ADMIN_API_KEY`를 보내지 않습니다. `--api-key`와 `MEMENTO_API_KEY`는 그 주소에도 전송합니다.
- `memento connect project`가 쓰는 `.cursor/mcp.json` 파일 모드는 0600입니다.
- HTTP: `project_id` 만 묶인 API 토큰이 운영자 전용 도구와 `/api/v1/agent` 운영 경로를 호출하지 못하게 하고, `/api/v1/agent` 의 세션 조회와 변경을 묶인 project 로 제한합니다.
- HTTP rate limit: 검증 전 자격증명이나 세션 쿠키로 새 예산을 만들 수 없게 버킷 limiter 를 인증 뒤로 옮기고, 인증 실패(401)를 IP 별로 세는 한도(`MEMENTO_HTTP_RATE_LIMIT_AUTH_FAILURES`, 기본 100회/15분)를 추가합니다. `/api/v1/quality`, `/api/v1/maintenance`, `/api/v1/audit` 에도 admin 버킷을 붙입니다.

### Added

- Claude Code hook: `MEMENTO_CAPTURE=0` 설정으로 lifecycle 캡처를 끄고 지침 주입만 실행하는 옵션을 추가합니다 (#1494). 기본값은 켬(1)입니다.

### Changed

- Claude Code case 지침: `final_score`가 0.5 미만이거나 유효한 점수가 없는 후보는 주입하지 않습니다. 선택한 case와 전체 유효 후보의 점수를 로그에 남깁니다(#1493).
- Docker Compose 파일에서 obsolete `version` 키를 제거해 `docker compose` 경고를 없앱니다(#1491).

### Fixed

- CLI: `npm i -g memento-mcp-server` 가 `memento` 명령을 설치하고, npm bin symlink 로 실행해도 명령이 동작합니다. 전에는 `memento connect claude-code` 로 등록한 훅이 command not found 로 조용히 실패했습니다 (#1492).

## [2.3.3] - 2026-10-27

agent 에 묶인 API 토큰이 전역 통계와 다른 owner 의 텔레메트리에 닿던 경로를 막습니다. agent hook 마스킹을 넓히고, log-issue-monitor 가 사용자 입력을 공개 이슈에 올리지 않게 합니다. `memento connect project` 는 git 추적 파일에 토큰을 쓰지 않고, CI 워크플로와 prod compose 의 기본 노출을 줄입니다.

### Security

- CLI: `memento connect project` 는 git 이 이미 추적하는 `.cursor/mcp.json`, `.codex/config.toml` 에 API 토큰이 든 설정을 쓰지 않고 건너뜁니다. 전에는 `.git/info/exclude` 만 갱신해 추적 중인 파일이면 다음 커밋에 토큰이 실릴 수 있었습니다.
- agent 에 묶인 API 토큰은 `get_introspection_summary`, `forgetting_stats`, `performance_stats` 도 호출할 수 없습니다. 앞의 도구는 다른 agent 의 기억 id 를 돌려줬습니다.
- agent hook: 관찰을 저장하기 전 마스킹이 AWS access key id, GitHub, Slack, Google API 토큰과 32자 이상 16진수 문자열도 가립니다.
- CI: 모든 워크플로에 최상위 `permissions` 를 두어 기본 토큰을 `contents: read` 로 낮춥니다. relation-engine 워크플로의 미고정 `sqlite-vec` 전역 설치와 `latest` 바이너리 다운로드를 없앱니다.
- `docker/docker-compose.prod.yml`(`scripts/deploy.sh`)도 MCP 포트와 nginx 를 기본으로 루프백에만 게시합니다. LAN 노출이 필요하면 `MCP_PUBLISH_HOST=0.0.0.0` 을 두고 토큰과 TLS 를 함께 설정하세요.
- agent 에 묶인 API 토큰은 `ownerId`, `agentId`, `context.owner_id` 같은 변형 키로도 다른 owner 를 지정할 수 없고, 텔레메트리는 항상 바인딩된 agent 로 기록됩니다. 전에는 `get_telemetry_summary` 로 다른 owner 의 검색 품질 집계를 볼 수 있었습니다.
- log-issue-monitor: 기본값을 dry-run 으로 바꾸고, 이슈 발췌에서 질의문, 내용, source 같은 사용자 입력 필드를 지웁니다. 전에는 공개 저장소 이슈에 recall 질의문이 그대로 실릴 수 있었습니다.

## [2.3.2] - 2026-10-26

agent 에 묶인 API 토큰이 다른 agent 의 기억에 닿던 경로 두 곳을 막습니다. 여러 agent 에 토큰을 따로 묶어 쓰는 배포는 업그레이드를 권합니다. 릴리스 워크플로의 외부 바이너리와 action 을 고정해 공급망 노출을 줄이고, Claude Code hook 에 `case` 지침 주입을 더합니다.

### Added

- Claude Code hook: `MEMENTO_DIRECTIVES=1` 로 UserPromptSubmit 마다 `case` 태그 기억을 recall해 `additionalContext` 로 주입합니다(#1486). 기본 `shadow` 는 로그만 남기고, `live` 로 올리면 주입합니다. 세션 안 중복은 append-only jsonl 로그로 거르고 PreCompact 에서 초기화합니다. 3.5초 마감을 넘기거나 서버가 없으면 빈 출력과 fallback 로그 한 줄로 끝납니다. 설정은 [agent-integration README](./packages/memento-agent-integration/README.md#case-지침-주입-userpromptsubmit) 를 보세요.

### Security

- agent 에 묶인 API 토큰은 `introspection_heal`, `cleanup_memory`, `migrate_embeddings` 를 호출할 수 없습니다. 이 도구들은 owner 를 보지 않고 DB 전체에 작용해, 묶인 토큰이 다른 agent 의 기억을 soft-delete 하거나 강등할 수 있었습니다.
- WebSocket `anchor_map_updates` 구독은 묶인 토큰이면 자기 agent 로 고정됩니다. 다른 `agent_id` 를 주면 오류를 돌려줍니다. 전에는 다른 agent 의 anchor map(기억 내용 일부)을 받을 수 있었습니다.
- 릴리스 워크플로: `mcp-publisher` 를 버전(v1.8.1)과 sha256 으로 고정하고 MCP 레지스트리 게시를 `contents: read` 인 별도 job 으로 분리합니다. 워크플로 기본 권한은 비우고 action 은 commit SHA 로 고정합니다.

## [2.3.1] - 2026-10-25

관계 추출이 이모지가 든 기억에서 실패하던 문제와 그래프에 삭제한 기억이 남던 문제를 고칩니다. recall, remember, 검색, 관계 후보 조회, 임베딩 경로의 중복 쿼리와 중복 계산을 걷어냅니다.

### Fixed

- 그래프: admin 그래프 응답에서 삭제 표시(`is_deleted`)된 기억을 노드와 관계 수에서 뺍니다(#1485). 삭제한 기억이 그래프 화면에 계속 보였습니다.
- 관계 추출: Jev 판정 질문 네 곳을 구체화해 시간이 인접하거나 내용이 반복될 뿐인 쌍을 관계로 잘못 분류하는 경우를 줄입니다(#1472). 임계값과 후보 풀은 그대로입니다.
- Admin export: 잘못된 타입 필터와 정수가 아닌 limit 입력에 400을 반환해 조회 범위 확대와 숫자 잘림을 막습니다.
- 관계 추가: 도구와 admin 경로에서 명시한 신뢰도 `0`을 응답과 저장값에 보존합니다.
- 릴리스: agent-integration·assistant의 기존 workspace 테스트를 배포 전 검사에 포함합니다. DB 락 모니터는 공개 `probe()`의 정상·락 감지·오류 진단과 재throw를 회귀 검증합니다.
- 개발 의존성: Vitest·coverage를 4.1.12로 갱신해 mocker 보안 경고를 해소합니다.
- 개발: 참조가 없는 스크립트 3개(`scripts/orchestrate.sh`, `scripts/rank-flips-961.ts`, `scripts/verify-obsidian-cli.sh`)를 지우고, knip 이 중복이라고 알린 `knip.json` entry·ignore 패턴을 걷어냈습니다.
- 관계 추출: 관계 판정용으로 기억을 200자에서 자를 때 이모지 같은 서로게이트 쌍을 반으로 가르지 않습니다. 반쪽 문자가 들어간 요청을 Jev(System One)가 `400 Request contains invalid Unicode text.` 로 거부해, 199번째 글자에 이모지가 있는 기억을 후보로 둔 관계 추출이 모두 실패했습니다.

### Added

- 개발: `npm run db:backfill-relations-jev [-- --apply] [--limit N]` 를 추가합니다. Jev 관계 추출 이전에 저장돼 내용 관계가 없는 기억을 서버 이미지 안에서 Jev 로 판정해 관계를 채웁니다. 후보는 저장 당시처럼 같은 owner 의 그 이전 기억 100건입니다. 기본은 5건 preview 이고, 처리한 id 는 `/app/data/backfill-relations-jev.done` 에 남겨 재실행 시 건너뜁니다.

### Changed

- 성능(recall, remember): 후처리의 N+1 조회와 중복 SQL 쿼리를 제거합니다(#1478).
- 성능(검색): `executeKnnQuery` 가 후보 id 를 먼저 고르고 무거운 컬럼은 2단계 조인으로 나중에 읽습니다(#1477).
- 성능(검색): `getRankingWeights` 기본 경로를 캐시하고 랭킹 루프의 `fs.existsSync` 호출을 없앱니다(#1476).
- 성능(검색): 같은 DB 로 재초기화할 때 벡터 컨테이너를 리셋하고 `COUNT(*)` 스캔을 하지 않습니다(#1475).
- 성능(관계): 후보 임베딩이 없을 때 같은 임베딩을 다시 만들지 않고, 후보를 vec0 KNN 으로 조회합니다. 후보는 `MINILM_MODEL_NAME` 모델 벡터로 한정합니다(#1473).
- 성능(임베딩): MiniLM window 벡터 캐시를 공유하고 상한을 둡니다. `loadVecExtension` 동시 호출은 진행 중인 로드 하나를 함께 씁니다(#1474).

## [2.3.0] - 2026-10-24

온프레미스 거버넌스 설정(`wipe_memory` 도구, 토큰 스코프 `tools:read`, `tools:write`, 토큰별 `project_id`, `MEMENTO_OFFLINE_STRICT`)과 episodic 작업 기록 `record` 필드(마이그레이션 057)를 더합니다. strict owner scope 의 `export_memories` 검증 누락을 고치고, 실패 이벤트 큐에 상한을 둡니다.

### Fixed

- reflexion: 부트스트랩의 실패 이벤트 큐(`failure-reflexion.ts`)에 대기열 상한 100을 둡니다. `ReflexionWorker` 큐와 같은 값이며, 넘치면 가장 오래된 작업을 버립니다.
- server: HTTP owner scope 대상 도구 목록을 dispatcher와 단일 상수(`OWNER_FILTER_TOOLS`)로 공유합니다(#1452). `MEMENTO_OWNER_SCOPE_MODE=strict`에서 `export_memories`가 누락되어 검증을 우회하던 문제를 수정하고, 식별자 없는 호출에 400을 반환합니다.

### Security

- 의존성: 전이 의존성 `fast-uri` 3.1.8 → 3.1.9 (GHSA-w74x-v6f9-j3xg 외 3건, moderate). `ajv` 범위 안에서 lockfile 만 바뀝니다.
- 의존성: 전이 의존성 `ip-address` 10.7.2 → 10.7.4 (GHSA-rxp7-6hxx-x8q5, moderate). `express-rate-limit` 범위 안에서 lockfile 만 바뀝니다.

### Added

- config: 엔터프라이즈 거버넌스 기능별 독립 On/Off 설정을 추가합니다(#1094). MEMENTO_PROJECT_SCOPE_ENABLED(기본값 true), MEMENTO_GRANULAR_TOOL_SCOPES_ENABLED(기본값 true), MEMENTO_WIPE_MEMORY_ENABLED(기본값 true), MEMENTO_OFFLINE_STRICT(기본값 false) 환경변수로 각 기능을 독립적으로 활성화하거나 비활성화합니다.
- tools: 규정 준수 보존 정책과 영구 삭제 도구 wipe_memory 를 추가합니다(#1094). admin:destructive 권한으로 보존 기간이 지난 삭제 표시 기억을 일괄 정리하고, 벡터 테이블과 연관 관계를 원자적으로 제거하며 암호학적 영구 삭제(zero-fill) 감사 증적을 남깁니다. 시뮬레이션용 dry_run 모드를 지원합니다.
- auth: MEMENTO_OFFLINE_STRICT 설정을 추가합니다(#1094). 오프라인 모드 활성화 시 외부 임베딩이나 LLM provider 설정을 즉시 차단하고, 루프백 이외의 외부 네트워크 소켓 연결을 차단합니다.
- auth: API 토큰 스코프에 세분화된 tools:read 와 tools:write 를 지원합니다(#1094). tools:read 는 읽기 도구(recall, export_memories 등)만 허용하고 쓰기 도구 호출 시 403을 반환합니다. tools:write 는 쓰기 도구(remember, forget 등)만 허용하고 읽기 도구 호출 시 403을 반환합니다. tools:invoke 는 전체 도구 권한을 유지합니다.
- auth: MEMENTO_API_TOKENS 항목에 선택 필드 project_id를 지원합니다(#1094). 묶인 토큰의 요청은 그 값을 project 신원으로 고정하고, X-Memento-Project-Id나 X-Project-Id가 다르면 403 PROJECT_ID_MISMATCH를 반환합니다. 도구 실행 시 project_id 인자 위조를 차단하고 기본값으로 주입합니다.
- 개발: `npm run db:residue -- cleanup-rule-relations [--apply]` 를 추가합니다(#1450). #1381 이전 rule 추출기가 만든 `memory_relation` 행(`metadata.method = 'rule'`, 약 133,925건, 표본 정확도 약 6%)을 미리 보고 삭제합니다. 기본은 preview 입니다.
- remember: episodic 작업 기록은 `record`(decision, rationale, rejected, failed, next_blocker)로 저장합니다(#1446). 임베딩과 FTS 는 라벨 없는 필드 값만 보고, recall 과 memory_injection 이 라벨을 붙여 보여 줍니다. `failed` 는 빈 문자열을 허용합니다. 마이그레이션 057이 `memory_item.work_record` 를 추가합니다. `content` 만 보내는 호출은 그대로입니다.
- 검색: 5줄 템플릿 라벨이 recall 순위에 미치는 영향을 재는 읽기 전용 스크립트 `scripts/measure-template-label-recall.ts` 를 추가합니다(#1445). 측정 결과 영향이 작아 기존 행 백필과 라벨 제거 정규식 삭제는 하지 않습니다(#1448).
- 에이전트: 기억 쓰기 훅을 `plugins/memento/hooks/memento-recall.sh` 로 옮기고 episodic 은 `record` 필드를 쓰도록 바꿨습니다(#1447). Claude Code 플러그인 버전을 0.1.2로 올렸습니다.

## [2.2.2] - 2026-10-22

Docker Node 베이스를 2026-10 보안 릴리스 24.22.1로 고정합니다. 2.2.1 이후 main에 들어간 변경을 함께 담습니다.

### Changed

- Docker: builder와 log-issue-monitor는 `node:24.22.1-alpine`, production은 `node:24.22.1-slim`입니다. 플로팅 `node:24` 태그는 패치 이전 로컬 캐시를 그대로 씁니다.
- 에이전트: 기억 쓰기 안내에 좌표 규칙과 가치 문턱을 넣었습니다(#1429). 코드 블록 대신 저장소 상대 경로, 함수나 클래스 이름, 바뀐 시그니처, 확정한 상수나 정규식만 적습니다. `semantic`과 `procedural`은 문제가 반복되고, 결정 근거나 여러 단계의 우회나 다시 쓰는 절차이며, 다음 에이전트가 검색 결과를 그대로 쓸 때만 남깁니다. 완료 작업의 `episodic` 기록은 그대로 남깁니다. Claude Code 플러그인 스킬이 바뀌어 플러그인 버전을 0.1.1로 올렸습니다.
- 개발: `createQualityRouter`가 핸들러 10개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.
- 데이터베이스: `memory_relation`의 `source`·`target` 단일 인덱스와 `relation_type`·`confidence` 인덱스를 제거합니다(#1376). source·target 조회는 `source_type`·`target_type`과 UNIQUE(source, target, type) 접두사를 씁니다. 마이그레이션 055가 기존 DB에서 인덱스를 지웁니다.
- 검색: 빈 레거시 `memory_item_vec`(float[384])를 제거합니다(#1383). tfidf·lightweight 는 512차원 `memory_item_vec_tfidf` 만 씁니다. 마이그레이션 056이 기존 DB에서 테이블을 지우고 vec 트리거를 다시 만듭니다. MiniLM 검색 테이블은 그대로입니다.
- 개발: `registerAdminRelationRoutes`가 핸들러 5개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.
- 개발: `registerAdminTelemetryRoutes`가 핸들러 5개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.
- 개발: `registerAdminMemoryReviewRoutes`가 핸들러 8개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.
- 개발: `registerAdminToolRoutes`가 핸들러 4개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.
- 개발: `registerAdminStatsAndHealthRoutes`가 핸들러 8개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.
- 개발: `createApiRouter`가 핸들러 4개를 인라인 클로저로 품던 것을 이름 있는 함수로 꺼내 경로 나열만 남겼습니다(#1371). 응답·상태 코드·경로 순서는 그대로입니다.

## [2.2.1] - 2026-10-21

보안 수정 1건과 의존성 보안 업데이트, recall 수정을 묶은 패치 릴리스입니다. 여러 owner(agent 바인딩 토큰)를 한 서버에서 쓰는 설치는 업데이트하십시오. 저장 뒤 관계 추출이 다른 owner 의 기억을 후보로 쓰던 문제를 고쳤습니다. 마이그레이션은 없습니다.

### Security

- 의존성: 전이 의존성 `follow-redirects` 1.16.0 → 1.16.1(GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c, high), `hono` 4.13.7 → 4.13.13(GHSA-5r4p-p66f-jhc7, moderate)으로 올렸습니다. `package-lock.json` 만 바뀝니다.

- 의존성: `@modelcontextprotocol/server` 2.0.0 → 2.3.1, 그에 묶인 `@modelcontextprotocol/core` 2.0.0 → 2.3.1(GHSA-jm63-cq47-j5jp, GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq, high). `package.json` 범위 `^2.0.0` 은 그대로이고 `package-lock.json` 만 바뀝니다.

### Fixed

- remember: 저장 뒤 관계 추출이 후보로 고르는 기존 기억을 새 기억과 같은 owner 의 삭제되지 않은 기억으로 한정합니다. 이전에는 owner 와 상관없이 전체에서 최근 100건을 골라, 다른 owner 의 기억 내용이 관계 추출 입력(LLM 또는 Jev 요청)에 들어가고 owner 사이에 관계가 생길 수 있었고, soft forget 된 기억도 후보에 남았습니다. owner 가 없는 기억은 owner 가 없는 기억끼리만 이어집니다.

- recall: `version_filter` 가 `latest_only` 또는 `specific_version` 일 때 옛 버전이 `limit` 칸을 채운 뒤 버려져 결과가 `limit` 보다 적던 문제를 고쳤습니다(#1392). 두 필터는 검색 SQL 에서 페이지를 자르기 전에 걸립니다. 후처리도 검색 순서를 유지한 채 맞지 않는 버전만 뺍니다. `match_trigger_conditions` 는 매칭이 페이지 밖에 있으면 후보를 최대 500건까지 늘린 뒤 `limit` 건만 돌려줍니다.

- 개발: 아키텍처 문서(ko/en `architecture.md`, `async-augmentation-pipeline.md`, `arc42.md`, C4 component)의 BatchScheduler 작업 표를 실제 등록 이름 13개로 맞췄습니다. `sleep_consolidation`, `quality_measurement`, `forgetting_cleanup`, `telemetry_cleanup`, `triple_extraction` 은 없는 이름이라 `/admin/batch/run` 이 400 을 냅니다.

### Changed

- 망각: spaced repetition 검토는 `last_accessed`만 갱신하고 `memory_forgetting_event`에 review 행을 남기지 않습니다(#1375). 정리 잡은 review 행을 나이와 상관없이 지우고, soft와 hard는 `FORGETTING_EVENT_RETENTION_DAYS`(기본 90일)를 그대로 둡니다.

## [2.2.0] - 2026-10-20

보안 수정 1건과 관계 추출 Jev 경로, 검색 품질 도구, 망각·관계·검색 수정을 묶은 마이너 릴리스입니다. 바인딩 API 토큰을 쓰는 설치는 업데이트하십시오. 마이그레이션 053 이 기동 시 `memory_item_vec` 의 레거시 행을 정리합니다.

### Security

- MCP HTTP `prompts/call` 의 `memory_injection` 과 `POST /api/anchors/search` 가 도구 실행 경계(`dispatchTool`)를 거치지 않았습니다. 그래서 API 토큰에 묶인 agent 가 `memory_injection` 으로 다른 agent 의 기억을 읽을 수 있었고, 두 경로 모두 감사 로그와 동시성 제한에서 빠졌습니다. 이제 다른 transport 와 같은 경계를 지납니다. (#1422)

### Added

- 관계 추출: `LLM_PROVIDER_RELATION_EXTRACTION=jev` 가 TypeSafe System One noul로 관계를 만듭니다(#1410). 저장된 method는 `jev`이고 신뢰도는 채택된 유형의 noul입니다. 관련성 하한과 유형 하한은 각각 0.5이며 검색 게이트 0.4, 클러스터 판정 0.6과 공유하지 않습니다. 키 없음, 시간 초과, WAF, 인증 실패는 로그만 남기고 remember가 이미 저장한 기억은 그대로 둡니다. `jev`는 `LLMProvider`가 아니므로 절차·공고화 오버라이드와 openai/gemini/ollama 폴백에 들어가지 않습니다.

### Fixed

- 관계 추출: LLM 응답 한도를 1000 에서 4096 토큰으로 올렸습니다. 후보 10개에 관계마다 근거를 쓰면 1000 을 넘어, `gemini-2.5-flash-lite` 실측에서 6건 중 4건이 `MAX_TOKENS` 로 잘렸습니다. 끝까지 쓴 응답은 600~819 토큰이었습니다.

- LLM: Gemini LLM 기본 모델을 은퇴한 `gemini-2.0-flash`(API 404)에서 별칭 `gemini-flash-latest` 로 바꿨습니다(#1407). `GEMINI_LLM_MODEL` 을 지정하지 않은 설치에서 관계·절차 추출, 요약, personal agent 의 Gemini 호출이 모두 실패하던 문제입니다. 버전을 고정하려면 env 로 지정하십시오.
- 개발: 기본값을 `DEFAULT_GEMINI_LLM_MODEL` 한 상수로 모으고, compose·env 템플릿이 그 값과 같은지 `tests/gemini-default-model-sync.spec.ts` 가 검사합니다(#1407).

- 관계·절차 추출: Gemini 사고 모델(`gemini-3-flash-preview`)에서 사고 토큰이 출력 한도를 먹어 응답 JSON 이 잘리던 문제를 고쳤습니다. 두 호출에서 사고를 끕니다(`thinkingBudget: 0`). 실측으로 기본 설정은 3/3 `MAX_TOKENS`, 사고를 끄면 3/3 정상 JSON 이었습니다.

- 검색: 벤치마크 프로파일 평가가 `relevance_signal`·`fts_relevance`·`vector_length_decay`를 프로파일 TOML이 아니라 전역 설정으로 읽던 문제를 고쳤습니다(#1399). 프로파일 TOML이 모든 랭킹 knob에 적용됩니다.
- 망각: 정책 정리(`executeMemoryCleanup`)가 soft·유예기간 없이 바로 hard 삭제하던 경로를 제거했습니다(#1389). hard는 `sweepExpiredSoftDeletes`만 수행합니다(`SOFT_DELETE_GRACE_PERIOD_DAYS`가 지난 soft 행).

### Changed

- 개발: `tune-weights`가 신호 knob(relevance·recency·importance scale, FTS temperature, 벡터 길이 감쇠)까지 탐색합니다(#1399). `--knobs`로 움직일 knob을 고르고 `--baseline-profile`에 `.toml` 경로를 줄 수 있습니다. 쿼리를 macro 카테고리별로 explore/judge로 나눠 선택은 explore로, 유의성 판정은 judge로 하며, relevance 컴포넌트 동점 비율이 baseline+0.005를 넘는 후보는 거부합니다.

- 개발: `npm run quality -- benchmark rejection-sweep` 을 추가했습니다(#1400). 기각 게이트 임계값 0.20~0.60(0.05 단위)의 관련 질의 거짓 기각률과 무관 질의 기각률을 Wilson 95% 구간과 함께 냅니다. 공개 픽스처는 게이트 top_score 를 한 번 채점해 `.local/rejection-sweep/` 에 캐시하고(`--refresh` 로 재채점), `--labels <path>` 는 비공개 라벨 팩을 집계만 출력합니다.

- 검색: 기각 게이트 기본 임계값을 0.4로 내렸습니다(#1387). 보존된 docker 로그 12건에서 top_score [0.4, 0.5) 기각의 거짓 기각은 6/11이었습니다. 질의 원문은 공개하지 않습니다.

- 검색/인프라: `memory_item_vec` 쓰기 조건을 tfidf·lightweight 384 native 허용 목록으로 좁혀 MiniLM 이중 저장을 끊습니다(#1377). 마이그레이션 053이 레거시 non-member 행을 지우고, 낡은 트리거 때문에 빠져 있던 MiniLM 윈도 행을 `memory_item_vec_minilm`에 채웁니다. 테이블 DROP은 하지 않습니다. `VECTOR_SEARCH_CONFIG.providerDimensions.lightweight` 384는 그대로 둡니다.

- 개발: advisory CI `slop-detector-js` 와 `scripts/slop-gate-scan.sh` 의 `ai-slop-detector` 고정 버전을 3.8.5 에서 3.10.1 로 올렸습니다. `[js]` extra 로 tree-sitter-typescript 를 함께 설치해, 정규식 fallback 대신 AST 로 TS 를 분석합니다. 3.10.1 의 `review` 는 `audit` 별칭이 되어 `--js`·`--ci-mode` 를 받지 않으므로, 저장소 전체 hard 게이트는 `--project . --js --ci-mode hard --ci-report` 로 바꿨습니다. 머지를 막지 않는 검사라 필수 체크는 바뀌지 않습니다.

- 개발: `/admin/batch/*`·`/admin/consolidation/run` 라우트 등록 함수 `registerAdminBatchRoutes` 가 핸들러 9개를 인라인 클로저로 품어 432줄이던 것을, 이름 있는 핸들러 함수로 꺼내 15줄짜리 경로 나열로 줄였습니다(#1371). 응답·상태 코드·경로·미들웨어 순서는 그대로입니다. 수동 실행 실패 경로(runJob 예외 → 실패 이력·`job_run` 기록, `BatchJobAlreadyRunningError` → 409)를 고정하는 테스트를 먼저 추가했습니다.

## [2.1.0] - 2026-10-17

대시보드 그래프에 Obsidian 그래프 뷰의 탐색 패턴을 들여온 마이너 릴리스입니다(#1364). 런타임 의존성 `zod` 를 3 에서 4 로, `openai` SDK 를 4 에서 7 로 올렸습니다. 기본 검증 문구 일부가 Zod 4 문구로 바뀌는 것 말고는 도구 동작이 같습니다. 나머지는 ESLint 8→10 이전과 그에 따른 lint 규칙 적용입니다. MCP 도구 스키마와 DB 스키마는 바뀌지 않습니다.

### Added

- 대시보드: 앵커 맵과 기억 그래프에서 노드에 마우스를 올리면 한 단계 이웃만 남기고 나머지를 흐리게 합니다(#1367). 기억 그래프 간선에 `source`→`target` 방향 화살표를 그립니다. 앵커 hop 선은 방향 없이 그대로입니다.
- 대시보드: 기억 그래프에 「주변 보기」(local) 모드를 넣었습니다(#1368). 노드를 고르면 깊이 1~3 이웃만 남깁니다. `relation_types` 체크박스로 `GET /admin/graph` 에 관계 유형 필터를 넘깁니다.

### Changed

- 의존성: first-party `zod` 를 3.25.76 에서 4.6.7 로 올렸습니다(#1354). 루트·`memento-server` 핀을 `^4.6.7` 로 맞추고 `@memento/core` 에 같은 범위를 선언했습니다. 루트 `overrides.zod=$zod` 로 MCP nested 4.6.5 와의 이중 트리를 한 물리 버전으로 합쳤습니다. Zod 4 API 에 맞춰 `error.errors`→`issues`, `z.enum` `errorMap`→`error`, `invalid_enum_value`→`invalid_value` 만 고쳤습니다. 도구 스키마 계약은 같고, 기본 검증 문구 일부(예: 필수 필드)만 Zod 4 문구로 바뀝니다.
- 의존성: `openai` SDK 를 4.104 에서 7.34 로 올렸습니다(#1352). memento 는 `chat.completions.create`·`embeddings.create` 만 쓰고 두 API 는 바뀌지 않았습니다. openai 7 은 Node 22 이상을 요구하지만 memento 는 이미 Node 24 이상입니다. OpenAI 임베딩·LLM provider 동작은 같습니다.
- 개발: `hybrid-search-engine.spec.ts` 에서 꺼져 있던 유일한 테스트를 살렸습니다(#1351). 제목은 "임베딩 생성이 실패하면 SearchError 를 던져야 함"이었지만 현재 계약은 반대입니다. 쿼리 임베딩 생성이 실패하면 그 provider 만 실패로 기록하고 텍스트 결과로 검색을 마칩니다. 테스트를 이 계약에 맞췄습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: ESLint 를 8.57(지원 종료)에서 9.39 로 올리고 `.eslintrc.json` 을 `eslint.config.js`(flat config)로 옮겼습니다(#1353). 규칙·override 는 그대로입니다. ESLint 9 기본값이 바뀐 두 곳은 기존 동작을 명시했습니다. 쓰이지 않는 disable 주석은 계속 보고하지 않고, `static/js` 의 `no-unused-vars` 는 catch 변수를 보지 않습니다. ESLint 9 부터 `complexity` 가 `?.`·기본값도 세면서 상한 30을 넘은 함수 5개에는 사유를 붙인 disable 주석을 달았습니다. 분해는 #1357 에서 합니다.
- 개발: ESLint 9 복잡도 계산으로 상한 30을 넘던 함수 5개를 동작을 바꾸지 않고 나눠 `eslint-disable-next-line complexity` 주석을 모두 지웠습니다(#1357). `buildMemoryFilterSql` 은 절 묶음별 helper, `generateTriggerConditions`·`loadRankingWeights` 는 단계별 helper, `extractKnowledgeCandidates` 는 정규식 규칙 표, `RelationVisualizer.visualizeSubgraph` 는 BFS 를 따로 뺐습니다.
- 개발: ESLint 를 9.39 에서 10.12 로 올렸습니다(#1353). `eslint-plugin-security` 3 은 ESLint 10 에서 제거된 `context.getSourceCode()` 를 불러 lint 가 멈추므로 4.2 로 함께 올렸고, `@typescript-eslint` 8.71·`@eslint/js` 10·`globals` 17 도 맞췄습니다. ESLint 10 `eslint:recommended` 에 새로 들어온 `preserve-caught-error`(67건)·`no-useless-assignment`(29건)·`no-unassigned-vars`(1건)는 꺼 두고 #1360 에서 적용합니다. lint 결과는 전후 같습니다.
- 개발: 쓰이지 않는 `eslint-disable` 주석 26개(16파일)를 지우고 `reportUnusedDisableDirectives` 를 `error` 로 켰습니다(#1353). 이제 낡은 disable 주석은 lint 를 깨뜨립니다. `security/detect-non-literal-fs-filename` disable 48개는 모두 실제로 쓰이고 #1295 에서 근거를 적은 것이라 그대로 둡니다.
- 개발: ESLint 10 `eslint:recommended` 의 `no-useless-assignment`·`no-unassigned-vars` 를 켰습니다(#1360). 읽히기 전에 덮어쓰이는 초기값 29곳을 지우고, 대입하지 않는 `db` 를 닫던 `init.spec.ts` 의 `afterEach` 를 지웠습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: ESLint 10 `eslint:recommended` 의 `preserve-caught-error` 를 켰습니다(#1360). catch 에서 새 Error 를 던지는 61곳이 원래 에러를 `cause` 로 넘깁니다. 로거는 최상위 Error 를 message·name·stack 으로 바꾸고 `JSON.stringify` 는 `cause` 를 건너뛰어 로그·도구 응답은 같습니다. 원래 메시지를 `PIIMasker` 로 가리고 던지는 6곳은 `cause` 를 넘기면 `util.inspect` 출력에 마스킹 전 원문이 남으므로 사유를 단 disable 주석을 두었습니다.

## [2.0.5] - 2026-10-15

API 토큰에 묶인 agent 가 `get_memory_neighbors`·`search_local`·`get_meta_memory_stats` 에서 `limit` 보다 적은 결과를 받던 문제를 고치고, Ollama 관계 추출의 연결 실패를 재시도하는 패치입니다. 나머지는 사용자에게 보이지 않는 정리입니다. 복잡도 상한을 30 으로 낮췄고, 레이어 경계 테스트가 core `src/server/` 와 도메인의 `tools/` import 도 검사합니다. 원격 MCP 접속은 OAuth 없이 TLS 프록시 + 스코프드 토큰으로 정했고 가이드를 추가했습니다(#1343). MCP 도구 스키마와 DB 스키마는 바뀌지 않습니다.

### Changed

- 개발: core 의 stderr 로거 스텁 `mcpLogger` 를 `src/server/mcp-logger.ts` 에서 `src/shared/utils/mcp-logger.ts` 로 옮겼습니다(#1339). shared 의 `logger.ts` 와 search·consolidation 도메인이 server 레이어를 import 하던 의존이 사라졌습니다. 경계 테스트(`dependency-boundaries.spec.ts`)는 import 를 경로로 풀어 core `src/server/` 도 server 레이어로 보고, domain 에서 server 로 가는 import 도 막습니다. 런타임 동작은 바뀌지 않습니다.
- Ollama 로 관계를 추출할 때 연결 실패(`fetch failed`·network)를 다른 provider 처럼 RetryManager 로 재시도합니다(#1338). 60초 타임아웃은 재시도하지 않습니다.
- 개발: CI 의 `check-retry-usage` 게이트가 지워진 루트 `src/` 를 보고 0 파일을 검사한 채 통과하던 문제를 고쳤습니다(#1338). 이제 `packages/` 를 검사하고, 대상이 없거나 0 파일이면 실패합니다. `/g` 정규식이 파일 사이에 `lastIndex` 를 남겨 검사를 건너뛰던 결함과 주석 속 `fetch(` 오탐도 고쳤습니다. 재시도 없이 외부를 호출해도 되는 9개 파일은 근거와 함께 `RETRY_EXEMPTIONS` 에 올렸습니다. TypeScript `noUnusedLocals`·knip 이 잡는 "import 했지만 안 씀" 검사는 지웠습니다.
- 개발: ESLint `complexity` 상한을 50 에서 30 으로 낮췄습니다(#1340). 30 을 넘던 10개 함수(CLI `main`·`executeTelemetry`·`runDemo`, admin 검토 후보 쿼리 파서·`kMeans`, `validateConfiguration`·`visualizeSubgraph`·sleep consolidation `run`, `fix-tfidf-dimensions` 스크립트, 대시보드 e2e 라우트 fixture)를 나눴습니다. CLI 도움말은 한 번에 출력하고, 검토 후보 쿼리 파서의 결과를 바꾸지 않는 죽은 분기를 지웠습니다. 동작은 바뀌지 않습니다.
- 개발: 도메인 안의 MCP 핸들러 위치 규칙을 정했습니다(#1341). `tools/types.js`·`base-tool.js`·`caller-scope.js` 는 핸들러 파일(`tools/`·`adapters/` 디렉터리, `*-tool.ts`·`*-tool-*.ts`)만 import 하고, 서비스·리포지토리 등 나머지 도메인 파일의 `tools/` import 는 `dependency-boundaries.spec.ts` 가 막습니다. 유일한 예외였던 remember 핸들러 보조 파일을 `remember-tool-near-duplicate.ts` 로 이름을 바꿨습니다. 동작은 바뀌지 않습니다.
- API 토큰에 바인딩된 agent 가 `get_memory_neighbors`·`search_local`·`get_meta_memory_stats` 에서 남의 기억이 빠진 만큼 `limit` 보다 적은 결과를 받던 문제를 고쳤습니다(#1342). owner 조건을 결과를 자른 뒤가 아니라 벡터 검색·국소 검색 필터·통계 SQL 안에서 겁니다. `search_local` 은 owner 로 거른 국소 결과 수로 fallback 여부를 정하고 fallback 전역 검색에도 owner 를 겁니다. `total_count` 도 거른 뒤 개수입니다.

## [2.0.4] - 2026-10-11

`forget`·`pin`·`unpin` 이 받은 사유를 기록하도록 고친 패치입니다. 나머지는 사용자에게 보이지 않는 정리입니다. `remember`·`recall` 등 복잡도가 높던 경로를 나눴고, 도메인 코드가 infrastructure 를 직접 import 하던 경계 예외를 모두 없앴습니다. MCP 도구 스키마와 DB 스키마는 바뀌지 않습니다.

### Changed

- 개발: 에이전트의 PR 머지를 `scripts/pr-merge-gate.ts` 로 일원화했습니다. `PR Risk` 라벨이 low 면 바로, medium 이면 PR 본문의 `## 동작 설명` 이 있을 때, high 면 Codex 리뷰와 사용자의 `approved:human` 라벨이 있을 때만 머지합니다. Claude Code 훅(`scripts/claude-hooks/merge-guard.sh`)이 게이트를 거치지 않은 머지를 막습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: core·server 의 미사용 파일·export·타입을 정리하고(#1293), CI `lint-typecheck` 가 `npm run knip` 으로 새 미사용 코드를 막습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: core·server tsconfig 에 `noUnusedLocals`·`noUnusedParameters` 를 켰습니다(#1294). 쓰이지 않던 지역 변수·private 멤버·테스트 전용 위임 메서드를 지우고, 자리가 의미 있는 인자는 `_` 접두사로 남겼습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: eslint 경고를 0 으로 만들고 `lint:ts`·`lint:js` 에 `--max-warnings 0` 을 걸었습니다(#1295). core 의 파일 경로 경고 101건은 모두 env·고정 경로·운영자 스크립트 인자에서 온 경로라 파일마다 근거 주석으로 허용하고, 경고로 낮춰 두던 디렉터리 override 를 지워 새 코드는 다시 error 로 잡힙니다. 런타임 동작은 바뀌지 않습니다.
- 개발: jscpd 측정 상위 중복을 정리했습니다(#1296). 중복 비율 1.52% → 1.07%(1,465 → 1,028줄). 관계 도구 실패 응답·SQLite 재시도 루프·마이그레이션 실행부·hook HTTP 전송·벡터 검색 scope SQL 을 공통 helper 로 합치고, 호출되지 않던 품질 리포트 저장 함수 2개를 지웠습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: `npm run knip` 에 `--include-entry-exports` 를 켰습니다(#1307). 그동안 `@memento/core` 의 `src/index.ts`·subpath export 진입점 파일은 검사 대상이 아니라 그 뒤의 미사용 export 가 남았습니다. 저장소 어디서도 import 하지 않던 `src/index.ts` 재export 59개, 호출되지 않던 품질 지표·경고 함수(`generateQualityReport`·`printQualityAlert`·`generateOrLoadGroundTruth` 등)와 상수·타입을 지웠습니다. 동적 import 로 읽는 번호 마이그레이션 파일은 knip `exports` 검사에서 뺍니다. 런타임 동작은 바뀌지 않습니다.
- 개발: `remember` 쓰기 경로를 함수 단위로 나눴습니다(#1310). cyclomatic complexity 가 `persistMemoryItem` 트랜잭션 콜백 59 → 3, `handleMemoryItem` 56 → 15, `RememberTool.handle` 39 → 11 로 내려가 `remember/` 의 모든 함수가 16 이하입니다. CAS·비CAS UPDATE 와 INSERT 가 공유 21개 컬럼 값을 한 벌로 만듭니다. 런타임 동작은 바뀌지 않습니다.
- 개발: `recall` 경로를 함수 단위로 나눴습니다(#1312). cyclomatic complexity 가 응답 봉투 40 → 17, `RecallTool.handle` 38 → 10, 결과 매핑 35 → 8, 앵커 회전 33 → 9, 후처리 파이프라인 32 → 9, 필터 23·22 → 7로 내려가 `recall/` 의 모든 함수가 17 이하입니다. 슬롯마다 따로 있던 pinned 조회 SQL 과 owner·process·session·project 후처리 필터를 한 벌로 합쳤습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: SQL injection 정적 검사(`scripts/check-sql-injection.ts`)의 `findSqlInjectionPatterns` 를 패턴별 함수로 나눴습니다(#1325). cyclomatic complexity 가 70 → 파일 안 최대 15 로 내려가 #1324 에서 붙인 lint 예외 주석을 지웠습니다. 네 벌이던 "문자열 안인가" 검사는 helper 하나로 합쳤고, 결과에 영향이 없던 placeholder 역방향 루프와 다른 규칙에 포함되는 허용 규칙 둘을 지웠습니다. 탐지 결과(파일·줄·열·pattern·severity)는 그대로이며 `sql-injection-baseline.json` 도 바뀌지 않습니다.
- 개발: `RetryManager` 를 `infrastructure/scheduler/` 에서 `shared/utils/` 로 옮겼습니다(#1327). 이 파일은 shared 인터페이스만 import 하는 범용 유틸이라, 도메인·shared 가 이를 쓰느라 생긴 레이어 경계 예외 6건(domain→infra 3, shared→infra 3)이 사라졌습니다. shared→infra 예외는 이제 0건입니다. 런타임 동작은 바뀌지 않습니다.
- 개발: 도메인 코드가 SQLite 저장소 구현체(feedback·process attribute·knowledge vault·core memory)를 직접 만들던 6곳을 `RepositoryProvider` port 주입으로 바꿨습니다(#1328). bootstrap 이 `sqliteRepositoryProvider` 를 `ToolContext.services.repositories`·`SearchEngine`·`HybridSearchEngine`·품질 측정 서비스에 넘깁니다. provider 가 빠진 경로는 조용히 feedback 점수를 잃지 않고 생성 시점에 실패합니다. domain→infra 경계 예외는 11 → 5건입니다. `HybridSearchFactory.createDefaultEngine`·`createHybridSearchEngine`·`QualityAssuranceService` 등은 첫(또는 둘째) 인자로 provider 를 받습니다. 런타임 동작은 바뀌지 않습니다.
- 개발: embedding 마이그레이션 이력·진행 서비스(`migrationHistoryService`·`migrationMonitorService`)를 `infrastructure/database/` 에서 이를 쓰는 `domains/embedding/services/embedding-migration-service/` 로 옮겼습니다(#1331). 두 서비스는 shared 만 import 하고 embedding 마이그레이션에서만 쓰입니다. domain→infra 경계 예외는 5 → 2건입니다. 런타임 동작은 바뀌지 않습니다.
- 개발: JSONL export 가 manifest 스키마 버전을 읽으려고 `SchemaVersionManager` 를 만들던 것을 shared 헬퍼 `readCurrentSchemaVersion(db)` 로 바꿨습니다(#1332). `SchemaVersionManager.getCurrentVersion()` 도 같은 헬퍼를 써 조회 SQL 이 한 곳에 남습니다. export 는 더 이상 `memento_schema_version` 테이블이 없는 DB 에 빈 테이블을 만들지 않습니다. domain→infra 경계 예외는 2 → 1건입니다.
- 개발: `TelemetryService` 가 `BatchScheduler` 구현 클래스 대신 실제로 읽는 두 메서드(`getStatus`·`getLastJobRunMeta`)만 담은 타입을 받습니다(#1333). domain→infra 경계 예외가 0건이 되어, 이제 도메인 코드가 infrastructure 를 import 하면 경계 테스트가 실패합니다. 런타임 동작은 바뀌지 않습니다.
- 개발: ESLint `complexity` 상한 50 을 걸었습니다(`.eslintrc.json`, error). `npm run lint` 와 pre-push 훅에서 cyclomatic complexity 가 50 을 넘는 함수를 막습니다. 지금 넘는 함수는 `scripts/check-sql-injection.ts` 의 `findSqlInjectionPatterns`(70) 하나뿐이라 이 함수에만 사유를 달아 예외로 두었습니다.
- 개발: `PIIMasker.mask` 를 규칙 표 하나와 루프로 바꿨습니다(#1318). cyclomatic complexity 가 36 → 12 로 내려갔습니다. 같은 모양으로 열한 번 반복되던 정규식 블록을 적용 순서 그대로 `PII_RULES` 표로 옮겼고, 정규식 자체는 한 글자도 바꾸지 않았습니다. `credential` 규칙의 "이미 가린 값 건너뛰기" 코드는 지웠습니다. 값 문자 집합에 `[` 가 없어 `[API_KEY]` 같은 값이 애초에 매치되지 않으므로 실행될 일이 없었습니다. 마스킹 결과(`masked`·`maskedCount`·`maskedTypes`)는 그대로입니다.
- 개발: 텍스트 검색 랭킹(`applyRanking`)의 행 콜백을 `scoreRow`·`buildSearchResult`·`scaleBreakdown` 으로 나눴습니다(#1319). cyclomatic complexity 가 33 → 파일 안 최대 8 로 내려갔습니다. 선택 필드 복사 `if` 14개는 필드 목록 두 개로, 배수만 다르던 `score_breakdown` 두 벌은 하나로 합쳤고, `tags` 는 행마다 한 번만 파싱합니다. `score`·`score_breakdown` 은 비트 단위로 같습니다. 무작위 행 800 묶음으로 원본과 비교해 확인했습니다.
- 개발: `remember_procedure` 도구의 `handle` 을 나눴습니다(#1317). cyclomatic complexity 가 36 → 7 로 내려갔고 파일 안 최대는 12 입니다. 검증 네 단계는 `validateProcedureInput` 로, 위임 파라미터 조립은 `buildRememberParams` 로 옮겼고, `owner_id`·`process_id`·`session_id` 를 같은 모양으로 세 번 정리하던 코드는 `trimmedOr` 하나로 합쳤습니다. 응답과 검증 순서는 그대로이고, 바인딩 agent 와 다른 owner 를 주면 `save_failed` 가 아니라 예외가 나는 동작(#1285)도 유지합니다. 이 동작과 공백 id 처리를 spec 으로 고정했습니다.
- 개발: LLM 관계 추출 응답 파싱(`parseLlmRelationsResponse`)을 작은 함수로 나눴습니다(#1316). cyclomatic complexity 가 39 → 5 로 내려갔습니다. 같은 입력을 다시 추출하던, 실행될 수 없는 분기 두 곳을 지웠고, 다섯 벌이던 중괄호 자르기와 두 벌이던 점진적 축소 루프를 helper 하나씩으로 합쳤습니다. 파싱 결과와 오류 문자열은 바뀌지 않으며, 같은 내용의 경고 로그가 중복으로 찍히던 것만 줄었습니다. 입력별 출력을 고정하는 `llm-response-parse.spec.ts` 를 추가했습니다.
- 개발: 검색 품질 collector 를 함수 단위로 나눴습니다(#1313). cyclomatic complexity 가 `SearchMetricsCollector.collect` 55 → 13, `CategoryQualityAggregator.collect` 35 → 1, `RelationMetricsCollector.collect` 25 → 7, `StorageMetricsCollector.collect` 24 → 4 로 내려가 `quality-assurance/` 의 모든 함수가 20 이하입니다. 저장 품질 COUNT 검사 9개는 감점 표 하나로, 0 기본값 블록은 상수로 합쳤고, 카테고리 집계의 쿼리 선형 탐색을 `Map` 조회로 바꿨습니다. 검색 결과 쌍을 만들 때 결과 없는 쿼리를 다시 검색하는 동작은 그대로 두고, 쿼리마다 새로 만들던 검색 엔진만 한 번 만들어 재사용합니다. 지표 값은 바뀌지 않습니다.

### Fixed

- `forget`·`pin`·`unpin` 도구가 받은 `reason`(와 `forget` 의 soft/hard 구분)을 어디에도 남기지 않던 문제를 고쳤습니다(#1304). `forget` 은 성공한 삭제를 `memory_forgetting_event` 에 `policy: manual-forget`, `action: soft|hard`, `reason`(없으면 `manual`)으로 기록합니다. 이 테이블은 `memory_item` 과 FK 로 묶이지 않아 하드 삭제 뒤에도 남고, 관리자 `GET /admin/forgetting/events` 에서 자동 망각 이력과 함께 보입니다(보존 90일). `pin`·`unpin` 은 기존 `feedback_event` 행의 `comment` 컬럼에 사유를 넣습니다. MCP 도구 스키마와 DB 스키마는 바뀌지 않습니다.

## [2.0.3] - 2026-10-09

MCP HTTP·agent API 의 요청 한도와 대시보드 세션 쿠키 `Secure` 처리를 보강하는 보안 패치입니다. 기본 한도는 일반 사용량보다 넉넉해 대부분의 설치는 설정을 바꿀 필요가 없습니다. 여러 클라이언트가 토큰 하나를 공유하며 429 를 받으면 `MEMENTO_HTTP_RATE_LIMIT_MCP` 를 올리십시오.

### Security

- MCP HTTP(`/mcp`·`/messages`)와 `/api/v1/agent` 에 rate limit 을 겁니다. 지금까지는 `/tools`·`/admin`·`/auth` 만 한도가 있어, 토큰 하나로 MCP 경로를 무제한 호출할 수 있었습니다. 기본값은 키당 15분에 mcp 1500회, agent 600회입니다(운영 최대치의 약 3배). `MEMENTO_HTTP_RATE_LIMIT_MCP`·`MEMENTO_HTTP_RATE_LIMIT_AGENT` 로 조정합니다. (#1290)
- 대시보드 세션 쿠키가 HTTPS 요청(`req.secure`, `MEMENTO_TRUST_PROXY` 반영)이면 `NODE_ENV` 와 상관없이 `Secure` 를 붙입니다. 전에는 `NODE_ENV=production` 일 때만 붙어, 개발 모드로 HTTPS 프록시 뒤에 둔 서버의 쿠키가 평문 HTTP 로도 전송될 수 있었습니다. (#1290)

## [2.0.2] - 2026-10-09

agent 가 묶인 API 토큰(`MEMENTO_API_TOKENS` 의 `agent_id`)의 owner 경계를 모든 경로로 넓히는 보안 릴리스입니다. 토큰에 `agent_id` 를 두고 HTTP 모드로 여러 agent 를 나눠 쓰는 운영자는 업그레이드하십시오. 바인딩 없는 토큰만 쓰는 설치는 동작이 바뀌지 않습니다.

### Security

- **server**: agent 가 묶인 API 토큰으로 호출하면 기억 id 를 받는 도구가 그 agent 의 기억만 다룹니다. 이전에는 `pin`·`unpin`·`feedback`·`get_memory_neighbors`·`procedural_rollback`·`set_anchor`·`get_relations`·`visualize_relations`·`extract_relations`·`get_meta_memory_stats` 가 다른 owner 의 기억 id 를 그대로 받았습니다. 남의 기억은 없는 기억과 같은 응답을 돌려줘 id 존재 여부도 드러나지 않습니다. 이웃·관계·국소 검색(`search_local`) 결과에서도 남의 기억을 뺍니다. 앵커 도구와 `recall` 의 앵커, `remember` 의 `owner_id` 는 묶인 agent 로 고정됩니다. `X-Memento-Agent-Id` 헤더나 `MEMENTO_HTTP_DEFAULT_AGENT_ID` 로 정한 agent 는 바인딩이 아니므로 동작이 바뀌지 않습니다. agent 바인딩 토큰을 쓰지 않는 설치는 영향이 없습니다 (#1285)
- **server**: 같은 경계를 `procedural_diff`·`add_relation`·`remove_relation` 과 `/api/v1/agent` 에도 겁니다. agent 가 묶인 토큰은 다른 owner 의 세션을 없는 세션처럼 보고(조회·export·삭제·이벤트 추가), 요청의 `owner_id`·이벤트 `scope.owner_id` 는 묶인 agent 로 고정되며 다른 값이면 403 입니다. 모든 agent 에 걸친 운영 경로(`/sessions/aggregate`·`/operations/status`·`/injections/metrics`·`/transcripts/import`·`/provenance`·`/memory/promotion-candidates`·`/retention:enforce`)는 바인딩 토큰에 403 을 돌려주고, `GET /sessions` 는 전체 합계 `aggregate` 를 빼고 자기 세션만 돌려줍니다. 바인딩 없는 토큰은 영향이 없습니다 (#1287)

### Changed

- **ci**: `Security Check` 의 SQL injection·PII 마스킹·경로 탐색 검사가 `src/` 만 보고 검사 파일 0개로 통과하던 것을 `packages/` 전체로 바꿨습니다. 검사 파일이 0개면 이제 실패합니다. SQL 검사는 검토를 마친 기존 탐지를 `scripts/sql-injection-baseline.json` 에 두고 새 탐지만 실패시킵니다(`--update-baseline` 으로 갱신). PII 검사는 core 마스킹 logger 를 쓰지 않는 독립 배포 패키지 `memento-client`·`memento-assistant` 를 제외합니다 (#1288)
- **memory**: `forget` 의 owner 경계도 같은 기준(agent 가 묶인 토큰)을 씁니다. 이전에는 `X-Memento-Agent-Id` 헤더나 `MEMENTO_HTTP_DEFAULT_AGENT_ID` 로 정한 agent 에도 경계가 걸려, 그 클라이언트는 owner 가 비어 있는 기억이나 다른 owner 의 기억을 지울 수 없었습니다. 이제 헤더만 보내는 클라이언트는 다른 도구와 마찬가지로 경계 없이 동작하고, 토큰에 `agent_id` 를 둔 클라이언트만 자기 기억으로 한정됩니다. agent 별 삭제 경계가 필요하면 토큰에 `agent_id` 를 설정하십시오 (#1286)

### Added

- **ci**: 2단계 리뷰 파이프라인 (#1284). `npm run hooks:install` 로 까는 `pre-push` 훅이 push 전에 `lint`·`type-check` 를 돌립니다(Claude Code 외 Codex·Cursor·수동 push 도 포함). PR 에는 `PR Risk` 워크플로가 0–100 위험 점수(보안·범위·파괴적 변경·테스트 누락·DB 마이그레이션)로 `risk:low|medium|high` 라벨과 코멘트를 답니다. 머지를 막지 않는 참고 신호입니다

## [2.0.1] - 2026-10-09

MCP HTTP 인증 우회를 막는 보안 릴리스입니다. HTTP 모드(`/mcp`)를 쓰는 모든 운영자는 업그레이드하십시오.

### Security

- **server**: `/mcp`·`/messages` 의 토큰 인증이 경로 대소문자에 관계없이 적용됩니다. 이전에는 인증 대상을 대소문자를 구분하는 정규식으로 골라, Express 라우터가 그대로 받아 주는 `/MCP` 같은 경로가 토큰 없이 MCP 도구를 호출할 수 있었고 감사 로그에도 남지 않았습니다 (#1280). 토큰이 새는 문제는 아니므로 교체는 필요 없습니다. 2.0.0 이하를 HTTP 모드로 노출해 운영했다면 `audit_log` 에서 `actor_id` 가 없는 `mcp_http` 의 read·write·delete 기록이 있는지 확인하십시오
- **server**: `/mcp`·`/messages` 는 브라우저 `Origin` 이 루프백(`localhost`·`127.0.0.1`·`[::1]`)이거나 `CORS_ALLOWED_ORIGINS` 에 있을 때만 받습니다 (DNS rebinding 방어). `Origin` 을 보내지 않는 CLI·에이전트 클라이언트는 영향이 없습니다. 루프백이 아닌 주소의 브라우저 클라이언트는 그 Origin 을 `CORS_ALLOWED_ORIGINS` 에 추가해야 합니다 (#1280)

### Fixed

- **memory**: `remember` 의 `memory_id` 갱신이 `project_id` 를 명시하지 않으면 대상 기억의 `project_id` 를 그대로 잇습니다. 이전에는 `X-Memento-Project-Id` 헤더로 저장한 기억을 갱신하면 `memory_id의 project_id가 요청과 다릅니다` 로 거부됐고, MCP 스키마에 `project_id` 가 없는 클라이언트는 갱신할 방법이 없었습니다. `project_id` 를 명시하면 지금처럼 일치를 검증합니다 (#1281)

## [2.0.0] - 2026-10-08

꺼져 있거나 기본값 0 으로 쓰이지 않던 기능과 호환 경로를 한꺼번에 걷어 낸 메이저 릴리스입니다 (#1246). 운영 검색 결과는 바뀌지 않습니다 — 제거한 랭킹 항은 모두 이미 가중치 0 이었고, 제거한 쓰기 경로는 플래그로 꺼져 있었습니다.

### BREAKING

- **auth**: programmatic HTTP(`/tools`, `/mcp`, `/messages`, `/api/v1/*`)는 `MEMENTO_API_TOKENS` 로만 인증합니다. `MEMENTO_API_TOKENS` 없이 `ADMIN_API_KEY` 만 두면 이 표면은 401 이고 기동 로그에 `#1241` 오류가 남습니다. `ADMIN_API_KEY` 는 대시보드 `/auth/session` 로그인 키로만 남습니다 (#1241, #1249). CLI·Claude Code·Codex 훅은 `MEMENTO_API_KEY` 를 먼저 읽습니다 (#1253)
- **memory**: `MEMENTO_TYPE_PARAM_MODE` 와 `warn`/`deprecate` 모드를 제거했습니다. `remember`/`recall` 은 `type` 이 항상 필수이고, recall 결과 `origin_source` 에서 `type_param_mode`·`type_was_defaulted` 가 빠졌습니다. `@jee1/memento-assistant` 0.1.3 은 type 없이 recall 하던 호출을 `memory_types` 로 보내고, `@jee1/memento-client` 0.1.3 의 `RecallCallOptions` 에 `memory_types` 가 추가됐습니다 (#1242, #1252)
- **memory**: `remember` 의 `enable_triple_extraction` 을 받지 않습니다. strict schema 가 거절합니다 (#1240, #1247)
- **ranking**: ζ `relation_weight` 항과 `[ranking_weights].zeta`·`[relation_weights]` 를 제거했습니다 (#1185 이후 기본 0). 남은 TOML 키는 무시합니다 (#1245, #1250)
- **ranking**: consolidation 랭킹 블렌드와 `[ranking_weights].consolidation` 을 제거했습니다 (#1184 이후 기본 0). 검색·recall 결과의 `consolidation_score` 필드가 빠졌습니다 (#1244, #1251)
- **memory**: `ConsolidationScoreService`·워커·`WriteCoalescingManager`, 배치 잡 `consolidation_score_incremental`·`consolidation_score_full_sweep`, `CONSOLIDATION_SCORE_ENABLED` 를 제거했습니다 (#1189 이후 꺼져 있던 경로) (#1244, #1254)
- **db**: migration `051-drop-consolidation-score-columns` 가 `memory_item.consolidation_score`·`g_value` 와 두 인덱스를 DROP 합니다. `recall_count`·`last_accessed_at` 은 그대로입니다. down 은 지원하지 않습니다 (#1244, #1255)
- **quality**: 품질 지표 `consolidation` namespace, `test:vector-search-quality(:ci)`·`benchmark:consolidation-quality` 스크립트, `CONSOLIDATION_TEST_*` env 를 제거했습니다 (#1244, #1256)
- **search**: 운영 경로가 없던 relation recall candidate expansion 과 `quality` relation-recall PoC 명령을 제거했습니다 (#1243, #1248)
- **core**: 소비자가 없던 `event_outbox` 를 제거했습니다. migration 052 가 테이블을 DROP 하고(되돌릴 수 없음), `EventOutboxService`·`ConsolidationOutboxWorker`·`MEMENTO_EVENT_OUTBOX_ENABLED` 가 사라졌습니다. 운영에서 `publishPending()` 을 부르는 곳이 없어 켜도 쌓이기만 했습니다 (#1259)

### 업그레이드

1. `MEMENTO_API_TOKENS` 에 토큰을 만드세요. 기존 `ADMIN_API_KEY` 값으로 programmatic 호출을 하던 클라이언트가 있다면 같은 secret 으로 `{"id":"…","secret":"<그 값>","scopes":["tools:invoke","admin:destructive"]}` 를 넣으면 그대로 동작합니다. CLI·훅 셸에는 `MEMENTO_API_KEY` 를 설정하세요.
2. `.env` 에서 `CONSOLIDATION_SCORE_ENABLED`, `MEMENTO_TYPE_PARAM_MODE`, `CONSOLIDATION_TEST_*` 를 지우세요 (남아 있어도 무시됩니다).
3. 배포 전 `npm run db:pre-docker-deploy` 로 백업하세요. 051·052 는 컬럼·테이블을 지우며 되돌릴 수 없습니다.
4. `.env` 에서 `MEMENTO_EVENT_OUTBOX_ENABLED` 를 지우세요. 에이전트마다 토큰을 나눴다면 각 항목에 `agent_id` 를 더해 헤더 사칭을 막을 수 있습니다 (선택).
5. WebSocket 으로 붙는 클라이언트는 `Authorization: Bearer <tools:invoke 토큰>` 또는 `X-API-Key` 를 보내야 합니다. 대시보드는 그대로 동작합니다.

### Security

- **server**: WebSocket 연결도 HTTP 와 같은 인증을 거칩니다 — `tools:invoke` API 토큰(`Authorization` 또는 `X-API-Key`), 또는 대시보드 세션 쿠키와 이 서버·`CORS_ALLOWED_ORIGINS` 의 Origin. 토큰 없이 WebSocket 으로 붙던 클라이언트는 헤더를 보내야 합니다
- **server**: agent 에 묶인 API 토큰은 `owner_id`·`agent_id` 인자로 다른 agent 를 지정할 수 없고(400), `owner_id` 를 비운 `recall`·`memory_injection`·`export_memories` 는 자기 기억만 읽습니다. REST·`/mcp`·WebSocket 공통
- **server**: 대시보드 로그인(`POST /auth/session`)에 admin rate limit 을 걸고 키를 상수 시간으로 비교합니다

### Added

- **cli**: `memento connect project` — 현재 저장소의 Claude Code(local scope)·Codex·Cursor MCP 설정에 `X-Memento-Project-Id` 헤더를 씁니다. 프로젝트 이름은 `--project-id` → `MEMENTO_PROJECT_ID` → 저장소 폴더명. API key 가 든 저장소 파일은 `.git/info/exclude` 에 올립니다 (#1270)
- **auth**: `MEMENTO_API_TOKENS` 항목에 선택 필드 `agent_id` 를 둘 수 있습니다. 묶인 토큰의 요청은 그 값을 agent 신원으로 쓰고(`/tools`·`/mcp`·감사 로그), `X-Memento-Agent-Id`·`X-Agent-Id` 가 다르면 403 `AGENT_ID_MISMATCH` 입니다. 지금까지는 헤더만 바꾸면 다른 agent 의 forget owner scope·strict recall 필터를 통과했습니다. `agent_id` 가 없는 토큰은 동작이 같습니다 (#1258)
- **mcp**: `X-Memento-Project-Id` 요청 헤더가 `remember` 신규 저장의 기본 `project_id` 가 됩니다. 명시 인자가 우선하고, `memory_id`·`update_mode` 갱신과 recall 필터에는 쓰지 않습니다. 헤더가 없으면 동작이 같습니다 (#1270)
- **mcp**: `memory_injection` 에 `include_project_brief`(기본 `false`)를 추가했습니다. `true` 면 프로젝트(`project_id` 인자 → `X-Memento-Project-Id`)의 최신 브리프(semantic, tag `project-brief`) 전문을 질의와 무관하게 결과 맨 앞에 싣고 `token_budget` 과 별도로 셉니다. `false` 면 브리프가 있을 때 포인터 한 줄만 붙습니다. 검색 결과와 프로젝트를 알 수 없는 호출은 동작이 같습니다 (#1271)
- **consolidation**: optional judge (`CONSOLIDATION_JUDGE=typesafe`, Jev) verifies each cluster member against the seed and each merge into an existing semantic; members it rejects or cannot judge stay unconsolidated (#1225)
- **dashboard**: `GET /admin/memory/search` — admin hybrid memory search (preview list, no recall side effects) for the 기억 찾기 tab (#1118)

### Fixed

- **consolidation**: merge targets are limited to consolidation semantics (triple-extraction semantics were overwritten and their existing \`extracted_from\` relation aborted the merge every hour); an already existing relation no longer fails a cluster (#1231)
- **consolidation**: clustering compares template-format episodics without the 5-line record labels (결정/근거/버린 대안/안 통한 것/다음 걸림돌), which alone pushed unrelated records over the 0.65 threshold (#1225)
- **consolidation**: sleep consolidation compares whole-document (`native`) vectors of the current provider; it no longer clusters ~25% of long episodics by an arbitrary `window:N` chunk vector (#1226)
- **embedding**: `lightweight` provider dimension metadata now reports 512 (it is a runtime alias of `tfidf`), so an empty `EMBEDDING_DIMENSIONS` no longer resolves to 384 and a correct 512 no longer triggers `EMBEDDING_DIMENSIONS_MISMATCH` (#1221)

### Changed

- **문서를 전수 재조사해 정리했습니다** (#1159): 레거시 `tasks/` PRD, 이슈 단위 설계·태스크, 시점 스냅샷 보고서 등 72개를 지워 tracked 마크다운이 672개에서 600개로 줄었습니다. 지운 문서는 불변 기준선 `9f6e013` 에 남아 있습니다. LLM 가이드에 `LLM_PROVIDER_CONSOLIDATION` 을 추가했고, `operations/` 루트에 있던 Docker 설정 가이드와 환경변수 체크리스트를 `operations/ko/` 로 옮겼으며, 포털 운영 표에 빠져 있던 문서 9개를 넣었습니다.

### Removed

- **triple** (#1237): removed `extract_triples`, `triple_extraction_batch`, `TripleExtractionService`, `KgTripleRepository`, episodic→semantic convert tool/admin route and triple env keys; migration `050-drop-triple-schema` drops `kg_triple` plus `memory_item.triple_extracted*` columns; no replacement extraction path (#1230, #1235). The interim `enable_triple_extraction` compatibility (#1238) is removed in this release (see BREAKING)

## [1.36.0] - 2026-10-03

### Added

- **대시보드 배치 작업 탭: 스케줄 테이블과 상세 drawer** (#1152): 잡별 카드와 실행 이력 표를 스케줄 테이블 하나로 합쳤습니다. 행마다 상태 배지와 `⋯` 메뉴(일시정지·재개·지금 실행)가 있고, 행을 고르면 오른쪽 drawer 에 실행·로그·이력 탭이 열립니다. 위쪽 KPI 타일 3개는 지금 실행 중인 잡 수와 최근 30일 실패 실행·배치 영향 시간입니다. 30일 수치는 `/admin/status` 의 `batchImpact` 를 쓰고, 그 요청이 실패해도 두 타일만 비고 나머지 화면은 그대로 그립니다. 읽기 전용 모드(`/admin/batch/stats` 의 `readOnly`)에서는 조작 메뉴와 재시도 버튼을 숨깁니다.

- **대시보드 에이전트 세션 탭: 3열 작업 공간** (#1153): 세션 목록 · 관찰 타임라인 · 상세를 한 화면에 나란히 둡니다(80rem 아래 2열, 48rem 아래 1열). 상세는 개요 · 주입 결정 · 출처 탐색 탭으로 나뉘고, 출처를 추적하면 출처 탭으로 넘어갑니다. 집계는 `.m-stat` 타일 5개이며 가려짐 · 드롭 · 저하됨은 0 보다 크면 각각 정보 · 경고 · 위험 배지로 표시합니다. 두 필터가 같은 "상태" 라벨을 쓰던 것을 "세션 상태" · "관찰 상태" 로 나눴습니다. 하위 탭 `.m-subtabs` 는 공용 컴포넌트라 배치 작업 drawer 도 같이 씁니다.

- **대시보드 브레이크포인트 3개 일원화와 390px 폰 레이아웃** (#1147): `dashboard.css` 에 흩어져 있던 브레이크포인트 8종(`768px`·`480px`·`56rem`·`720px`·`900px`·`30rem`·`1280px`·`1279px`)을 `80rem`(레일 ↔ 탭바)·`48rem`(여러 열을 쌓음)·`30rem`(폰) 세 값으로 줄이고 `tokens.css` 에 `--bp-lg|md|sm` 로 적었습니다. `@media` 안에서는 `var()` 를 쓸 수 없으므로 계약 테스트가 이 세 값 밖의 `@media` 를 거부합니다. 900px 를 48rem 으로 흡수하면 768~900px 에서 에이전트 세션의 근거 조회 버튼이 잘려서, 그 그리드는 브레이크포인트 대신 `auto-fit` 으로 폭에 따라 쌓이게 했습니다. 폭 30rem 이하에서는 탭 목록이 메뉴 버튼 뒤로 접히고 공간·운영·학습 그룹 칩으로 각 그룹의 첫 탭에 바로 갑니다. 표는 열 이름을 붙인 카드 행이 되고(검토 대기열 표는 체크박스 때문에 기존 가로 스크롤 유지), KPI 타일은 2열, 운영 개요 목록 행은 44px 이상의 두 줄입니다. 버튼·선택 상자·입력·체크박스 라벨은 모두 44px 이상입니다.

- **대시보드 상태 탭 행 지표** (#1146): `상태` 탭의 `dl` 13줄을 심각도 → 라벨 → 값 → 추세 → 조치 링크 행으로 바꿨습니다. 심각도는 `.m-badge` 의 모양과 텍스트(정상·주의·위험·참고·확인 불가)로도 구분됩니다. 마지막 실패가 24시간 이내면 위험, 그보다 오래면 주의입니다. 조치 링크는 주의·위험일 때만 보이며 배치 작업·검토 대기열·임베딩 상태 탭으로 이동합니다. 배치 영향 시간과 순유입 (1h) 에는 90×20 스파크라인을 그립니다. 이를 위해 `GET /admin/status` 에 `batchImpact.dailyDurationMs`(최근 30일 UTC 일별 실패 소요 시간 합)와 `review.netFlow1hHistory`(검토 대기열 스냅샷 최근 24개)를 추가했습니다. 임베딩 문제는 이력이 저장되지 않아 스파크라인을 그리지 않습니다. #1048 에서 합의한 가동 시간·영향 시간 문구와 툴팁은 그대로입니다.

- **대시보드 운영 개요 탭** (#1145): 레일의 운영 그룹 맨 앞에 `운영 개요` 를 추가했습니다. 지금 무엇이 나쁜지 한 화면에서 봅니다. KPI 타일 4개(검토 대기와 최근 1시간 순유입, 최근 30일 배치 실패와 영향 시간, 임베딩 결손률, 기억 총계와 유형 구성 막대), 슬롯 A 앵커 미리보기, 검토 대기열 상위 5건, 배치 작업 3행을 보여 줍니다. 검토 후보의 심각도는 기한(`due_at`)으로 정합니다: 기한 지남 / 24시간 내 / 대기. 배치 작업은 다음 실행이 가까운 순서로 보여 줍니다. 모든 데이터는 기존 관리 API 를 그대로 읽고 새 API 는 없습니다. 기본 랜딩 탭은 앵커 맵 그대로입니다.

- **대시보드 좌측 nav rail** (#1144): 폭 1280px 이상에서는 상단 탭바 대신 왼쪽 232px 레일에 공간·운영·학습 그룹을 세로로 둡니다. 선택된 항목은 채운 pill 로 표시합니다. 로그인 상태 표시와 로그아웃은 레일 하단의 세션 칩으로 옮겼고, 헤더의 인증 패널은 로그아웃 상태이거나 인증 메시지가 있을 때만 보입니다. 키보드는 위/아래 화살표로도 이동합니다. 탭 의미(`role="tab"`·`aria-selected`·`aria-controls`)와 탭 id 는 그대로입니다. 1280px 미만에서는 기존처럼 가로로 스크롤되는 탭바를 쓰고, 480px 이하에서는 세션 칩이 탭 아래 줄로 내려갑니다. 헤드리스 브라우저 실측으로 앵커 맵 높이는 1280·1440px 에서 656 → 741px, 1024px 에서 656 → 690px 로 늘었습니다. 1280px 이상에서는 그 대가로 맵 폭이 232px 줄어듭니다.

- **대시보드 KPI 타일 `.m-stat` 과 스파크라인 `.m-sparkline`** (#1143): 기존 `.m-metric` 은 값이 16px 이라 라벨·본문과 크기가 같아 KPI 로 쓸 수 없었습니다. `.m-stat` 은 값을 `--font-size-3xl` 과 `--font-numeric` 으로 크게 보여 주고, `.m-stat__delta--good|--bad` 로 증감이 좋은지 나쁜지를 호출부에서 정합니다. `.m-sparkline` 은 D3 없이 인라인 SVG 로 추세를 그립니다. 임베딩 상태 패널의 요약·문제 카드를 `.m-stat` 으로 옮겼고, 진단 시각은 큰 숫자가 아니라 작은 주석으로 보여 줍니다. `.m-metric` 은 조밀한 표 안에서 계속 씁니다.

- **대시보드 디자인 토큰: 타입 스케일 상단·숫자 스택·상태 쌍** (#1141, #1142): `--font-size-2xl`(1.75rem)·`--font-size-3xl`(2.125rem), 숫자 전용 `--font-numeric`, `--line-height-tight`·`--line-height-base` 를 추가했습니다. 표 숫자 칸·리뷰 일괄 선택 개수·기억 통계 칩 값은 이제 `--font-numeric` 과 `tabular-nums` 를 함께 씁니다. 상태 배경·전경 쌍 `--color-state-{ok,warn,crit,idle}-{bg,text}` 는 모든 쌍이 7:1 이상입니다. `.m-badge--ok|--warn|--crit|--idle` 은 색에 더해 원·사각·삼각·빈 원 모양으로 상태를 구분합니다. 기존 `--color-status-error-bg/text` 는 `crit` 쌍의 별칭이 되어 `.m-error` 의 글자색이 조금 진해집니다(대비 4.92 → 8.20).

### Changed

- **운영자 화면에서 이슈 번호를 빼고 탭 소개를 접습니다** (#1151): 패널 문구에 남아 있던 `#834` 같은 이슈 번호 4곳을 지웠습니다. 다섯 탭 머리의 긴 설명은 "이건 뭔가요" 디스클로저로 접어 기본으로 닫혀 있습니다. 배치 작업 탭의 "데이터 출처" 목록은 한 곳으로 모았습니다.

- **패널 상태 표시와 패널 틀을 공용 클래스로 옮겼습니다** (#1149, #1150): 패널마다 따로 있던 로딩 · 빈 상태 · 오류 클래스 8종(15개 영역)을 `.m-loading` · `.m-empty` · `.m-error` 로, 상태 패널 틀을 `.m-panel` · `.m-code-inline` 으로 바꿨습니다. 계산된 스타일이 이전과 같은 것을 확인했습니다. 화면은 바뀌지 않습니다.

### Fixed

- **운영 개요의 "검토 대기열 상위 5건" 카드가 HTTP 400 을 보이지 않습니다** (#1218): 카드가 `page_size=5` 로 요청했는데 `GET /admin/memory/review-candidates` 는 `page_size` 25 · 50 만 받아 항상 오류였습니다. 25건을 받아 앞 5건만 그립니다. 라우트 테스트가 패널이 실제로 보내는 주소를 그대로 요청하므로 둘이 다시 어긋나면 실패합니다.

- **대시보드 e2e 가 CI 에서 돕니다** (#1211): 개편 뒤 깨진 Playwright 테스트 9개를 id 기반 선택자로 고치고, 그래프 고정 테스트의 간헐 실패(d3 tick 전에 좌표를 읽어 `NaN`)를 `expect.poll` 로 없앴습니다. CI 에 `test-e2e-dashboard` job 을 추가했습니다.

- **코드가 읽는 환경변수가 `env.example` 에서 빠지면 테스트가 실패합니다** (#1136): #1133 이 `env.example` → compose 방향만 막아서, 코드가 읽는데 문서화되지 않은 키 88개는 컨테이너에 도달하는지조차 검사되지 않았습니다. 새 가드 `tests/code-env-keys-documented.spec.ts` 가 서버 소스에서 키를 파싱해 대조합니다. 운영 튜닝 키 64개를 `env.example` «운영 튜닝 키» 절에 코드 기본값으로 문서화하고 `docker-compose.base.yml` 에도 주입했습니다. 이제 이 키들을 `.env` 에 적으면 컨테이너까지 도달합니다. 나머지 23개는 이유와 함께 `NOT_DOCUMENTED` 에 둡니다. 기본값은 바뀌지 않습니다.

- **에이전트 통합 숫자 설정이 빈 문자열에서 0 이 되지 않습니다** (#1136): `MEMENTO_AGENT_INJECTION_TIMEOUT_MS`·`MEMENTO_AGENT_OBSERVATION_RETENTION_DAYS`·`MEMENTO_AGENT_SESSION_ABANDONED_TTL_MS`·`MEMENTO_AGENT_INITIAL_INJECTION_TOKEN_BUDGET` 을 `Number()` 로 읽어서, compose 가 미설정 키를 `''` 로 넘기면 0 이 됐습니다. 빈 값은 이제 미설정으로 읽습니다.

## [1.35.0] - 2026-10-01

### Added

- **`recall` 응답이 기각 게이트 판정을 `metadata.rejection_gate` 로 싣습니다** (#1191): `{ verdict, top_score, unscored }` 이고 `verdict` 는 `rejected`·`passed`·`fail_open`·`off` 입니다. 정상 통과, 게이트가 채점하지 못하고 통과시킨 fail-open, 기각에 따른 0건을 이제 응답만 보고 구분할 수 있습니다. 검색 동작은 바뀌지 않습니다. 후보가 0건이면 게이트를 타지 않으므로 필드가 없습니다.

- **기각 게이트가 통과시킨 질의의 점수도 로그로 남깁니다** (#922): 지금까지는 기각할 때만 `topScore` 를 남겨서, 무관 질의가 통과해도 무엇이 임계값을 넘겼는지 알 수 없었습니다. 통과 경로에도 후보별 점수를 남겨 임계값을 교정할 수 있는 분포를 얻습니다.

### Fixed

- **relation 가중치가 관계 수에 단조로 커지고, 기본 ζ 는 0 입니다** (#1185): `calculateRelationWeight` 가 confidence 평균을 `min(n, max_relations)` 로 **나눠서**, 관계가 적을수록 가중치가 컸습니다. 이제 평균에 `min(n, max_relations) / max_relations` 를 곱하는 커버리지 비율 식이라 관계 수에 단조 증가하고 `max_relations` 이상에서 포화합니다. `[ranking_weights].zeta` 기본값은 0.15 → 0 입니다. 운영 질의 `고성 왕곡마을 클리핑` 에서 관계 12개짜리 비정답이 4위였는데, 배포 후 정답이 1~4위입니다. **검색 순위가 바뀝니다.**

- **융합 relevance 신호의 폭을 넓혀 관련성이 composite 을 정합니다** (#1180): 융합 레인 relevance 가 좁은 폭에 몰려 `β·recency + γ·importance` 합이 관련성 순서를 뒤집었습니다. `config/ranking-weights.toml` 에 `[relevance_signal].scale`(기본 `2.0`)을 두고 `0.5 + (raw − 0.5) × scale` 로 넓힙니다. 2.5 부터는 관련 후보가 상한 1.0 에 붙어 동점이 되며 `benchmark-v3 incident_ops` 가 무너집니다(2.5 → 0.5918, 3.0 → 0.3954). 운영 재현 질의는 0/5 → 4/5 입니다. **검색 순위가 바뀝니다.**

- **융합 레인 usage 가 접근 시각을 읽지 않습니다** (#1181): 융합 레인 `usage` 는 사용 빈도가 아니라 `last_accessed` 를 읽고 있었습니다. 그 값은 망각 리뷰 배치가 한 번에 수천 건씩 찍은 시각이거나, `recall`·`memory_injection` 이 반환한 후보마다 now 로 갱신한 시각이었습니다. 그래서 검색할 때마다 같은 결과가 더 올라가는 자기강화가 생겼습니다. 텍스트 레인과 같은 상수로 맞춥니다. **검색 순위가 바뀝니다.**

- **`consolidation_score` 블렌드를 기본으로 끕니다** (#1184): relevance 에 `0.2 × consolidation_score` 를 섞는 코드 상수가 있었는데, 그 점수를 `recall`·주입 경로가 검색할 때마다 갱신해 자기강화 루프가 됐습니다. 가중치를 `[ranking_weights].consolidation`(기본 0, 상한 0.4)으로 TOML 에 올리고 기본값을 0 으로 했습니다. 텍스트·융합 두 레인 공통입니다.

- **recency 반감기가 두 레인에서 30일 하나입니다** (#1178): 텍스트 레인은 타입별 반감기(working 2 / episodic 30 / semantic 180 / procedural 90일)였고 융합 레인은 30일 고정이었습니다. `RECENCY_HALF_LIFE_DAYS = 30` 한 곳으로 통일하고 융합 레인은 `SearchRanking.calculateRecency` 에 위임합니다. 타입별 반감기를 융합에 넣으면 `benchmark-v3 incident_ops` MRR 이 0.7143 → 0.3741 로 게이트를 깹니다. 망각 정책의 반감기는 별개입니다.

- **길이 감쇠가 포화 길이 이상에서 1 이 됩니다** (#921): `len/(len+k)` 곡선이 어디서도 1 에 닿지 않아, 임베딩 아티팩트가 없는 40~200자 문서까지 계속 벌점을 받았습니다. 운영에서 FTS 상위 1~5위가 전부 정답(49~70자)인 질의가 최종 0건이 된 원인입니다. `[vector_length_decay].saturation_length`(기본 80)를 두고 `min(1, base/norm)` 으로 이 길이 이상을 감쇠 없이 둡니다. **검색 순위가 바뀝니다.**

- **`recall` 에 `type` 없이 `memory_types` 만 주면 그 타입들로 검색합니다** (#1188): 지금까지는 `episodic` 으로 강제되고 `memory_types` 는 버려졌습니다. `type` 과 `memory_types` 를 함께 주면 지금처럼 `type` 이 우선합니다.

- **`job_run` 성공 실행을 잡별 최신 3000건만 남깁니다** (#1199): 30·60초 주기 하트비트 잡 3종이 운영 `job_run` 161,336행의 87% 를 차지했고, 90일 보존 규칙은 테이블이 25일 차라 한 번도 지운 적이 없었습니다. `job_run_cleanup_batch` 가 90일 보존 뒤에 잡별 성공 실행 상한을 한 번 더 적용합니다. 실패 실행은 90일 규칙만 따르고, `job_run_log` 는 FK cascade 로 같이 지워집니다.

- **`@jee1/memento-client` 0.1.2 — `ContextInjector` 가 서버 순서를 뒤집지 않습니다** (#1182): `compressMemories` 가 `(scoreB + a.importance) − (scoreA + b.importance)` 라는 비추이적 비교자로 재정렬해, 서버가 `finalScore` 순으로 보낸 결과를 raw importance 로 다시 덮었습니다. 호출자 배열도 제자리에서 바꿨습니다. 정렬을 없애고 서버 순서 그대로 토큰 예산만 자릅니다. #1177 과 같은 선택입니다. `@jee1/memento-assistant` 도 0.1.2 로 올려 이 client(`^0.1.2`)를 하한으로 씁니다.

- **`memory_injection` 이 엔진 순위를 raw importance 로 뒤집지 않습니다** (#1177): `knowledge-context-bundle-builder` 가 하이브리드 엔진의 `finalScore` 위에 raw `importance` 컬럼을 계수 1.0 으로 더해 **재정렬**하고 있었습니다. 운영 코퍼스 10,535건·질의 `고성 왕곡마을 클리핑` 실측에서 `finalScore` 실현 폭은 0.068 인데 raw `importance` 폭은 0.55 로 **8배**여서, 순서를 importance 가 정하고 `finalScore` 는 타이브레이커로 전락합니다. `finalScore` 는 이미 `γ·importance` 를 포함하고 #1082 가 `[importance_signal].scale = 0.35` 로 그 기여를 최대 `0.20 × 0.35 = 0.07` 로 눌러 놨으므로, 공식 바깥의 이 덧셈은 **이중 계산이면서 압축을 무효화**합니다. 요약 단계의 재정렬을 없애고 엔진 순위를 그대로 쓰며, 중복 그룹의 대표 선택(`#1137`)도 같은 기준으로 `finalScore` 비교로 맞췄습니다. 동일 후보 풀에서 정렬 키만 바꿔 잰 결과 정답은 **2/5(4·5위, topMemoryId 비정답) → 5/5(1~5위, topMemoryId 정답)** 입니다. `tests/fixtures/agent-memory-benchmark` 의 injection 벤치는 이 결함에 무감합니다(`fixed_item`/`fixed_token` gold fraction 0.75/0.75 로 before·after 동일) — 회귀 감시용으로만 씁니다. **주입 응답의 순서와 선택이 바뀝니다.**

- **융합 랭킹에서 recency 가 relevance 를 덮지 않습니다** (#1175): `β·recency` 는 `[0,1]` 전 구간을 쓰는데 융합 `relevance` 는 좁은 폭에 머물러, 텍스트 레인이 1~5위로 올린 정답이 최종 top-10 에서 전멸했습니다. 운영 코퍼스 10,535건·질의 `고성 왕곡마을 클리핑` 실측에서 정답 5건은 fusion relevance 0.675~0.775 / recency **0.0196** 인데 생존 문서는 relevance 0.44~0.52 / recency 0.56~0.88 이라, α 우위 0.1215 를 β 열세 0.152 가 덮었습니다. 텍스트 점수가 **0.0000** 인 문서(fusion relevance 0.1620)가 0.7071 인 정답을 이기는 행도 같은 표에 4개 있습니다. #1082 가 `γ·importance` 에 쓴 방식 그대로 `config/ranking-weights.toml` 에 `[recency_signal].scale` 을 두고 `calculateRecency` 이후 `0.5 + (raw − 0.5) × scale` 을 적용합니다. 압축은 텍스트 레인과 융합 레인 **양쪽**에 겁니다 — 융합 레인은 `SearchRanking` 을 거치지 않는 자체 구현이라 한쪽만 고치면 효과가 없습니다. 기본값 `0.30` 은 운영 재현 질의에서 정답 5/5 를 회복하는 구간(0.20–0.45 평탄부)의 중앙값이지 argmax 가 아닙니다. `benchmark-v3` macro 게이트는 4/4 PASS 를 유지합니다(incident_ops 0.7143 동일, procedural MRR 1.0000 동일, conceptual 0.9000 동일, tag_filter 0.6528 → 0.6389). scale 이 `getRankingVersion()` 해시 입력에 들어갑니다. **검색 순위가 바뀝니다.**

- **재색인 스크립트가 결과를 출력한 뒤 실제로 종료합니다** (#1165): #1155 가 붙인 `shutdownServices` 는 동작하지만, 임베딩 런타임(onnxruntime-node)이 JS 에 보고되지 않는 libuv 핸들을 남겨 프로세스가 그대로 살아 CPU 를 씁니다. 호스트 격리 DB **50건**에서 3/3 재현했습니다 — 결과 JSON 과 `데이터베이스 락 모니터 중지됨` 이 나온 뒤 25초 타임아웃까지 끝나지 않습니다. 이슈가 적었던 「개발 규모(77건)에서는 재현되지 않는다」는 **틀렸습니다**: 1·5·6·9건은 끝나고 8·10·20·30·50건은 안 끝나, 규모 임계가 아니라 경쟁 조건입니다. 유력한 원인 후보였던 onnxruntime 단독은 무혐의입니다 — 같은 모델을 `pipeline()` 으로 올려 60회 추론한 프로세스는 948% CPU 를 쓰고도 1초 만에 정상 종료합니다. 종료 시점 계측에서 `process._getActiveHandles()` 는 stdio 소켓 3개뿐이고 `_getActiveRequests()` 는 비어 있는데 `beforeExit` 이 한 번도 발생하지 않습니다 — JS 에 보이지 않는 네이티브 핸들이 루프를 잡고 있다는 뜻입니다. `@huggingface/transformers` 4.2 는 세션 해제 API 를 노출하지 않아 JS 에서 이 핸들을 내릴 방법이 없으므로, 두 진입점(`packages/memento-server/src/scripts/reindex-embeddings.ts`, `scripts/reindex-embeddings.ts`)이 결과를 문자열로 모아 두었다가 `shutdownServices`·`db.close()` 뒤에 출력하고 **`process.stdout.write` 콜백을 기다린 다음** 명시적으로 종료합니다 — 파이프로 리다이렉트된 결과 한 줄이 잘리지 않게 하기 위해서입니다. 예외를 삼키지 않도록 `finally` 밖에서 부릅니다. 정적 단언만 있던 가드 대신, 해제 불가 핸들을 `--import` 로 심어 두고도 프로세스가 끝나고 결과 JSON 이 온전한지 자식 프로세스로 재는 테스트를 추가했습니다.

- **기각 게이트가 점수를 못 얻고 통과시킨 질의를 로그로 남깁니다** (#1125): 게이트는 기각할 때만 로그를 남겨서, 유효 점수를 하나도 얻지 못해 기본 정책(`SEARCH_REJECTION_GATE_ON_ERROR=open`)으로 통과시킨 질의는 아무 흔적도 남기지 않았습니다 — 무관 질의가 통과해도 사후에 알 방법이 없었고, 통과 원인이 판정(점수 ≥ 임계값)인지 게이트 장애(fail-open)인지도 구분할 수 없었습니다. 이제 그 경로에도 검색 단계 로그 `기각 게이트: 점수 없음 통과 (fail-open)` 를 남기고 `threshold`·`unscored`·`candidates` 를 함께 적어, `searchId` 로 질의 원문 로그와 이어 볼 수 있습니다. 함께 이 이슈의 원인이던 Cloudflare WAF 룰을 **2026-09-28 에 재실측했습니다**: 이슈가 403 으로 기록한 페이로드(언어 태그 없는 코드펜스 뒤의 `curl -s`·`curl -sL`·`wget -q`, `cat /etc/passwd` 단독)와 공격적 변종·운영형 배치 10건까지 **20/20 이 200** 입니다 — 벤더가 룰을 완화했습니다. #1132 의 펜스 정규화 1회 재시도는 룰이 다시 조여질 때를 위해 그대로 둡니다. 운영 e2e 재측정에서는 무관 질의 4건 중 3건이 `topScore` 0.01·0.06·0.02 로 기각됐고(`unscored: 0`), 나머지 1건은 WAF 차단 흔적 없이 통과해 판정 품질 문제로 남습니다 (#922).

- **`049` 마이그레이션이 손상된 triple 문장을 배포판 사용자의 DB 에서도 복구합니다** (#1156): 옛 템플릿 `${subject}는 ${object}를 ${predicate}합니다` 가 만든 `정의됨합니다` 류 문장을 고칠 수단이 `scripts/repair-triple-sentence-memories.ts` 하나뿐이었는데, `package.json` 의 `files` 가 싣는 scripts 는 `auto-setup.js`·`lib/cli-runtime.js`·`lib/postinstall-db-init.js` **3개뿐**이고 `tsx` 도 devDependency 라 설치해서 쓰는 사용자에게 닿지 않았습니다 — 업그레이드해도 **새 손상은 안 생기지만 이미 손상된 문장은 영구히 남았습니다**. #1139 가 048 로 세운 선례대로, 판정 로직 `buildRepairPlan` 을 `@memento/core` 로 옮겨 마이그레이션과 스크립트가 **한 출처**를 공유하게 하고 마이그레이션은 그 결과를 적용만 합니다. postinstall 과 서버 시작 양쪽에서 자동으로 돕니다. 개발 DB 사본 실측: 손상 문장 **37건 복구**, `unrenderable 0`·`missingComponents 0`. 후보 SQL 이 옛 템플릿과의 정확한 문자열 일치로만 고르므로 048 과 달리 반복 패스 없이 1회에 수렴합니다.

- **배포판 사용자가 `048`·`049` 가 남긴 stale 임베딩을 갱신할 수 있습니다** (#1155): 두 마이그레이션은 `memory_item.content` 를 고치지만 임베딩은 다시 만들지 않습니다 — 임베딩 모델을 마이그레이션 트랜잭션 안에서 로드하면 서버 시작이 블록되고 쓰기 락이 길게 잡히기 때문입니다. 그런데 갱신 수단인 `npm run reindex-embeddings`(tsx)·`regenerate:embeddings`(`scripts/regenerate-embeddings.js`)가 **둘 다 발행 tarball 밖**이라, 그 행들은 옛 본문 기준으로 벡터 검색에 걸린 채 남았습니다(FTS 는 트리거로 갱신돼 정확합니다). 이제 진입점이 `packages/memento-server/src/scripts/reindex-embeddings.ts` 로 들어가 `dist/scripts/reindex-embeddings.js` 로 배포됩니다 — `dist` 는 이미 `files` 에 있으므로 `node dist/scripts/reindex-embeddings.js` 로 실행할 수 있습니다(`check-migration-status` 와 같은 방식). 컨테이너에서는 `packages/memento-server/dist/scripts/reindex-embeddings.js` 입니다. `tests/shipped-embedding-reindex.spec.ts` 가 배포 도달과 두 마이그레이션의 임베딩 비의존을 고정합니다.

- **재색인 스크립트가 끝나면 서비스를 내립니다** (#1155): `createMementoCore` 가 띄운 배치 스케줄러·reflexion 워커를 아무도 멈추지 않아, 재색인이 정상 완료한 뒤에도 프로세스가 살아남아 이미 닫힌 DB 에 매분 붙었습니다(`job_run append failed (soft-fail) … "error": "The database connection is not open"`). 실측에서 재색인 자체는 끝났는데 540초 timeout 으로 강제 종료됐습니다. 이미 export 돼 있던 `shutdownServices` 를 `finally` 에서 호출합니다. 개발 DB 사본(77건) 실측: `exit=0`, 308초, 닫힌 DB 접근 로그 **0건**. 저장소용 `scripts/reindex-embeddings.ts` 에도 같은 결함이 있어 함께 고쳤습니다. **서비스가 내려간 뒤에도 프로세스가 남는 별도 원인이 있습니다 — #1165 에서 다룹니다.** 이 항목이 그 원인을 「운영 규모에서만 난다」고 적었던 것은 #1165 재측정에서 틀린 것으로 드러났습니다 — 50건에서도 납니다.

### Security

- **`@jee1/memento-client` 의 `axios` 하한을 `^1.20.0` 으로 올립니다** (#1197): 1.0.0–1.19.0 범위의 권고 12건(GHSA-vh66-26gq-q6x8 외)입니다. SDK 의 HTTP 전송(`http-transport.ts`)이 axios 를 써서 실제 도달 경로이므로, lockfile 만이 아니라 하한을 올려 설치하는 사용자도 패치본을 받게 했습니다.

- **`ip-address` 를 권고 패치본으로 올립니다** (#1171): 권고가 지목한 `Address6.isLinkLocal()`·NAT64 분류기는 이 저장소의 코드 경로에 없어 노출은 없습니다. `Security Check` 게이트를 정책대로 되돌리는 범프입니다.

## [1.34.0] - 2026-09-28

### Fixed

- **`/admin` rate limit 예산이 클라이언트별로 갈립니다** (#1161): `express-rate-limit` 기본 키가 `req.ip` 하나라, Docker 포트 퍼블리싱(`127.0.0.1:9001->9001`) 뒤에서는 브라우저·탭·기기·호스트 `curl` 이 모두 같은 출발지로 보여 **서버 전체가 버킷 1개**였습니다. 실측에서 호스트 `curl` 의 첫 요청이 `RateLimit-Remaining: 4` 였습니다 — 대시보드가 같은 창에서 쓴 26건을 같은 카운터에서 보고 있었습니다. #1158 이 조회·쓰기를 나눴지만 그 예산을 **누가** 쓰는지 구분하는 키가 없었습니다. 이제 키는 API 키(`Authorization: Bearer`·`X-API-Key` 해시) → 대시보드 세션 id 해시 → IP 순으로 정해집니다. 서로 다른 세션은 독립 예산을 갖고, 같은 세션의 여러 탭은 한 예산을 공유하며, 자격증명·세션 id 는 해시만 씁니다.

- **`MEMENTO_TRUST_PROXY` 로 프록시 뒤 클라이언트 IP 를 명시적으로 신뢰합니다** (#1161): `app.set('trust proxy', …)` 가 어디에도 없어 Express 기본값 `false` 였고, `nginx.conf` 가 채워 보내는 `X-Forwarded-For` 를 켜는 순간 모든 클라이언트의 `req.ip` 가 nginx 컨테이너 IP 하나로 합쳐질 상태였습니다 — 한 사람이 한도를 채우면 전원 429. 반대로 무조건 `true` 로 켜면 헤더 위조로 한도를 우회할 수 있어 **기본으로 켜지 않습니다**. 미설정이면 `X-Forwarded-For` 를 무시하고(스펙으로 고정), 설정 시 홉 수·`loopback`/`linklocal`/`uniquelocal`·IP·CIDR 목록을 받습니다. `true` 는 경고를 남기고, 해석 불가한 값은 경고 후 무시해 헤더 미신뢰를 유지합니다.

- **대시보드 정상 사용이 `/admin` rate limit 을 소진해 429 로 막히지 않습니다** (#1158): `/admin/*` 전체가 15분당 30회 한 bucket 을 공유해, 대시보드 한 번 열기(패널마다 `/admin/status`·`/admin/batch/*`·`/admin/memory/review-candidates*`·`/admin/graph`·`/admin/embedding-map` 조회)와 배치 탭 조작 몇 번이면 예산이 바닥났습니다. 배치 새로고침 1회가 GET 3건, `지금 실행` 1회가 POST + 새로고침으로 4~5건을 씁니다. 조회가 예산을 먹으면 **쓰기까지 같이 막혀** 운영자가 잡을 실행할 수 없었습니다(`지금 실행 consolidation_score_full_sweep 실패` / `Too Many Requests`). 이제 `/admin/*` 는 조회(`GET`·`HEAD`·`OPTIONS`, 기본 300회/15분, `MEMENTO_HTTP_RATE_LIMIT_ADMIN_READ`)와 쓰기(그 외 메서드, 기본 30회/15분, `MEMENTO_HTTP_RATE_LIMIT_ADMIN`)가 독립 bucket 을 씁니다 — 조회가 한도에 걸려도 쓰기 예산은 남습니다.

- **배치 작업 탭이 429 를 재시도 안내로 보여줍니다** (#1158): 조회 실패는 `HTTP 429 for /admin/batch/runs?job=…&limit=50` 원문을, 쓰기 실패는 `Too Many Requests` 만 노출해 언제 다시 시도할지 알 수 없었습니다. 서버가 이미 주던 `Retry-After` 헤더와 본문 `retry_after_seconds` 를 읽어 `요청이 너무 많습니다 — N초 후 다시 시도하세요.` 로 표시합니다.

- **쓰기 후 갱신이 실패하면 상태줄이 «완료» 라고 하지 않습니다** (#1158): `writeThenRefresh` 가 `refresh()` 결과와 무관하게 `… 완료` 로 덮어써, 오류 배너에 429 가 떠 있는데 상태줄은 `지금 실행 weekly_relation_validation 완료` 인 모순이 생겼습니다. 이제 `refresh()` 가 `ok`·`failed`·`superseded` 를 돌려주고, 갱신 실패 시 `… 완료 — 화면 갱신 실패, 새로고침하세요` 로 실행과 갱신을 구분해 알립니다. 같은 변경으로 선택된 실행이 있을 때 `loadLogs` 가 generation 을 올려 로딩 표시가 꺼지지 않던 문제도 함께 해소됩니다.

## [1.33.0] - 2026-09-24

### Fixed

- **`048` 마이그레이션이 중복 본문 semantic 을 배포판 사용자의 DB 에서도 정리합니다** (#1139): #1137 이 만든 정리 스크립트 `scripts/repair-duplicate-semantic-content.ts` 는 **npm tarball 의 `files` 밖**이라 저장소를 clone 한 사용자에게만 닿았습니다. 결정 로직 `buildDuplicatePlan` 을 `@memento/core` 로 옮겨 마이그레이션과 스크립트가 **한 출처**를 공유하게 하고, 스크립트는 계획을 적용하는 일만 남겼습니다 — SQL·그룹 키·렌더 규칙은 그대로라 동작 변화는 없습니다. 기동 시 자동 적용되므로 중복 본문이 쌓인 기존 DB 도 업그레이드만으로 정리됩니다. 운영 DB 실측(수동 선적용분): 중복 그룹 228 → 16, 중복 행 1,566 → 96, 그중 triple 을 가진 행 1,449 → **0**, 소요 16초. 이미 정리된 DB 에서는 `{rerendered:0, deleted:0, passes:0}` 로 멱등하게 통과합니다. 048 은 임베딩을 다시 만들지 않습니다 — 재렌더된 본문의 stale 임베딩 갱신 수단은 #1155 에서 다룹니다.

- **triple 재조립 실패가 같은 본문의 semantic 사본을 만들지 않습니다** (#1137): 재조립할 수 없는 triple 의 content 를 원본 episodic 본문으로 폴백하던 #768 경로는 **폴백 값이 triple 에 의존하지 않아서**, 한 episodic 에서 뽑은 triple k개가 모두 실패하면 글자까지 동일한 semantic 행 k개를 만들었습니다. 중복 차단 가드는 subject/predicate/object 만 비교하므로 triple 이 다르면 그대로 통과했습니다. 이제 content 를 triple 에만 종속시켜(`s · p · o`) 사본이 구조적으로 불가능해집니다 — 원문은 episodic 행과 `origin_source.context.source_episodic_id` 로 추적됩니다. 형태(2) 가 쓰기 경로에서 0이 되어 #813 SC-006(라이브 신규 형태(2) < 1%)을 구조적으로 만족합니다. 쓰기 측 유입 자체는 #813 게이트(2026-09-05) 로 이미 멈춰 있었습니다 — 게이트 이후 생성된 semantic 832행 중 중복 본문은 0건이고, 영문 predicate semantic 의 마지막 생성은 2026-09-04 입니다.

- **`memory_injection` 이 사본으로 토큰 예산을 채우지 않습니다** (#1137): 같은 본문 사본 5건이 예산 713을 전부 먹고 정작 찾던 기억이 반환되지 않는 일이 있었습니다. 이제 overfetch 루프 **안에서** content 프리픽스(앞 200자, 말미 `…` 제거) 기준으로 중복을 제거하므로, 사본이 걷힌 만큼 `searchLimit` 이 확장돼 예산이 굶지 않습니다. 500자로 잘린 사본과 원문 행도 같은 그룹으로 묶입니다. 그룹 대표는 `summarizeMemories` 와 같은 `finalScore + importance` 정렬 키로 고르고, 탈락한 사본은 `recall_count` 도 올리지 않습니다.

- **영문 predicate 변형이 canonical 로 연결됩니다** (#1137): 사전에는 `use`·`include` 원형만 있어 LLM 이 뱉는 `uses`·`includes` 가 canonicalize 에 실패했고, 실패한 predicate 는 #813 게이트에서 전량 drop 됐습니다. `-s`/`-es`/`-ies`/`-ed`/`-ing` 어간 재시도를 붙이고 실측 상위 동사를 **능동 ㅁ형** canonical 5종(`해결함`·`실행함`·`종료함`·`통과함`·`추가함`)으로 등재했습니다. 피동 `됨` 형은 문장 템플릿의 목적격 조사와 맞지 않아(`A은 B를 해결됩니다`) 제외했습니다.

- **추출 프롬프트가 predicate 형태를 강제합니다** (#1137): 프롬프트가 predicate 어휘를 전혀 제약하지 않아 gpt-4o-mini 가 `stores`·`status` 같은 영문·속성 라벨을 뱉었습니다. 게이트의 실질 통과 조건인 「공백 없는 한글 종결 단일 토큰」을 명시하고 canonical 26종 목록과 대조 예시를 넣었습니다. 계약 테스트가 사전과 프롬프트 목록의 동기화를 강제하므로 canonical 을 추가하고 프롬프트를 잊으면 실패합니다.

- **compose env 화이트리스트 누락을 테스트가 잡습니다** (#1133): compose 는 컨테이너에 넘길 환경변수를 명시 화이트리스트로 관리하는데, 목록에 없는 키는 `.env` 에 적어도 컨테이너에 도달하지 않고 서버가 코드 기본값으로 조용히 폴백합니다 — 기동도 헬스체크도 성공해 증상이 없습니다. 같은 누락이 #1115 → #1095 → #1129 → #1125 로 네 번 반복됐고, 가드 자신이 검사 목록을 손으로 들고 있어 **목록 갱신을 잊으면 테스트가 통과**했습니다. 이제 `env.example` 에서 키를 파싱해 두 compose 파일과 대조하며, 문서화됐는데 주입도 제외도 안 된 키가 있으면 **실패**합니다. 제외는 이유 문자열이 붙은 명시 목록으로만 허용하고, 그 목록이 썩는 것(문서화가 사라졌거나 이미 주입된 키가 남아 있는 것)도 함께 검사합니다. 실제로 **문서화됐고 코어가 읽는데 도달하지 않던 키가 30개** 있었습니다 — `OLLAMA_BASE_URL`·`ENABLE_PII_MASKING`·`MEMENTO_OWNER_SCOPE_MODE`·`CORS_ALLOWED_ORIGINS`·`MEMENTO_TOOLSET`·rate limit·`PERF_*`·`BATCH_*` 등입니다. 이들을 포함해 50개를 `${KEY:-}` 로 주입합니다. `NODE_ENV`(컨테이너는 `production` 고정)와 `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN`(기본 `false`)은 기본값이 안전한 쪽이라는 것을 테스트로 고정했고, `DB_PATH`·`MEMENTO_HTTP_BIND_HOST` 는 호스트 값을 받지 않는 리터럴이어야 한다는 것도 함께 고정했습니다. `env_file: .env` 로 통째 넘기는 방법은 `.env` 의 `GITHUB_TOKEN` 같은 무관한 자격증명이 컨테이너에 들어가므로 쓰지 않습니다.

- **빈 환경변수를 «미설정» 으로 읽습니다** (#1133): compose 가 `KEY: ${KEY:-}` 로 넘기면 `.env` 에 없는 키가 **빈 문자열**로 컨테이너에 들어옵니다. `resolveEnv` 는 빈 값을 건너뛰지만 두 곳이 그렇지 않았습니다. `resolveValidatedNumber` 는 `??` 로 받아 `parseInt('')` = NaN → 호출처 22곳에서 기동마다 경고가 났고, `pii-masker` 는 `=== undefined` 만 검사해 **빈 값이면 PII 마스킹이 꺼졌습니다** — 기본값이 안전한 쪽에서 위험한 쪽으로 조용히 뒤집힙니다.

- **기각 게이트가 WAF 차단 배치를 재시도합니다** (#1125): Cloudflare WAF 가 코드펜스 뒤의 `curl -s`·`curl -sL`·`wget -q` 가 든 요청 본문을 403 으로 막는데, 후보 1건만 걸려도 배치 10건 전체가 점수를 얻지 못해 그 질의가 fail-open 으로 통과했습니다. 이제 WAF 차단(본문 없는 403)일 때만 코드펜스 마커를 걷어 **1회** 재시도합니다. 1차 호출은 원문 그대로 보내므로 임계값 0.5 교정은 그대로입니다. 인증 403·500·타임아웃·네트워크 실패는 재시도하지 않습니다. 함께 `SEARCH_REJECTION_GATE_ON_ERROR=open|closed` 를 추가해 게이트가 점수를 하나도 얻지 못했을 때의 동작을 설정으로 고정할 수 있습니다 — **기본값은 `open`**(기각하지 않음)이며, `closed` 를 기본으로 두면 WAF 가 막는 본문을 가진 기억이 자기 자신을 찾는 질의에서 영구히 0건이 되기 때문입니다.

- **`MEMENTO_MCP_ERA` 가 컨테이너에 도달하지 못하던 문제** (#1129): #840 이 HTTP MCP dual-era 의 롤백 게이트로 만든 키인데 `docker-compose.base.yml` 의 env 화이트리스트에 없었습니다. `.env` 에 `legacy` 를 적어도 컨테이너 안에서는 계속 `dual` 이라 **롤백 수단이 존재하지 않았습니다.** 2026-09-23 에 실제로 이 상태였습니다 — 모던 era 가 SEP-2549 필수 캐시 필드를 빠뜨려 MCP 클라이언트가 죽었을 때 `legacy` 로 내려 회피할 수 없었고 코드 수정 PR 을 만들어야 했습니다. 이제 compose 가 호스트 값을 그대로 넘기고, 기본값은 코드와 같은 `dual` 입니다. `env.example` 에도 키를 문서화했습니다. #1115(`MEMENTO_API_TOKENS`)·#1095(기각 게이트)와 같은 부류이며, 가드 테스트(`tests/env-auth-vars-reach-compose.spec.ts`)에 세 번째 블록으로 추가했습니다. 운영 반영에는 `docker compose up -d --force-recreate` 가 필요합니다.

- **HTTP 모던 era 가 2026-07-28 의 필수 캐시 필드를 빠뜨리던 문제** (#1129): 서버가 `server/discover` 로 `2026-07-28` 을 맨 앞에 광고하면서 그 개정판을 실제로는 지키지 않았습니다. SEP-2549 는 cacheable result(`tools/list`·`prompts/list`·`resources/list`·`resources/templates/list`·`resources/read`·`server/discover`)에 `ttlMs`·`cacheScope` 를 **요구**하는데, stdio 는 `@modelcontextprotocol/server@2.0.0` 의 2026 코덱(`encodeResult`)이 채워 주는 반면 HTTP `/mcp` 는 JSON-RPC 응답을 손으로 만들어(`message-processor.ts`) 채우는 곳이 없었습니다. 클라이언트는 `connected · tools fetch failed` 로 멈추고 도구를 하나도 받지 못합니다 — `MEMENTO_MCP_ERA` 기본값이 `dual` 이라 기본 배포가 전부 이 경로를 탑니다. `applyModernSuccessEnvelope` 가 이제 `method` 를 받아 닫힌 목록에 속할 때만 두 필드를 채웁니다. 핸들러가 넣은 유효한 값이 이기고, 아니면 보수적 기본값 `{ ttlMs: 0, cacheScope: 'private' }` 입니다. 목록에 없는 메서드에는 붙이지 않습니다 — 목록이 닫혀 있어 규정에 없는 필드를 얹는 것도 위반이기 때문입니다. legacy era 와 stdio 는 바이트 단위로 그대로입니다. 알려진 곁가지: 회피책이었을 `MEMENTO_MCP_ERA=legacy` 는 이 키가 compose env 화이트리스트에 없어 컨테이너에 도달하지 않습니다.

- **`MEMENTO_API_TOKENS` 가 컨테이너에 도달하지 못하던 문제** (#1115): `docker-compose.base.yml` 이 legacy `ADMIN_API_KEY` 만 전달해서, `.env` 에 스코프 토큰을 넣어도 값이 서버 프로세스에 닿지 않고 **조용히 legacy 키로 폴백**했습니다. `env.example` 이 JSON 배열 형식까지 정확히 안내하고 있어 더 나빴습니다 — 문서를 정확히 따른 운영자가 아무 효과도 경고도 얻지 못합니다. 그 상태에서 "이전했으니 legacy 키 삭제" 순서를 밟으면 토큰이 0개가 되어 `/tools`·`/mcp`·`/messages`·`/api/v1/*` 가 전부 401 로 fail-closed 됩니다. 이제 compose 가 호스트 값을 그대로 넘기고, `MEMENTO_API_TOKENS` 가 설정됐는데 유효 토큰이 0개라 legacy 로 내려가는 상태를 `error` 로 남깁니다 (미설정 시에는 찍히지 않습니다). 운영 반영에는 `docker compose up -d --force-recreate` 가 필요합니다 — `up -d` 만으로는 `.env` 변경이 반영되지 않습니다.

- **그래프 배지의 라이브 리전 announce 가 건너뛰어지던 문제** (#955): `requestAnimationFrame` 콜백은 그 프레임의 **페인트 이전**에 실행되므로, 한 번만 감싸면 `display` 전환과 텍스트 주입이 브라우저 입장에서 같은 페인트로 합쳐질 수 있습니다. 그러면 라이브 리전 변경이 "갱신 시점에 숨어 있던 요소"로 보여 announce 가 건너뛰어집니다 — #950 이 애초에 막으려던 상황 그대로입니다. `ns.nextFrame` 을 이중 rAF 로 바꿨습니다. 실제 스크린리더 확인은 #955 에 남아 있습니다.

- **벤치마크 시드가 윈도 행 없이 조용히 만들어지던 문제** (#1103): `scripts/lib/benchmark-search-database.ts` 는 `MemoryEmbeddingService` 를 `@memento/core` 에서 import 하는데 그 specifier 가 **dist 로 해석됩니다** — `vitest.config.ts` 의 src alias 는 vitest 에만 적용되고 `npx tsx scripts/seed-benchmark-db.ts` 에는 적용되지 않습니다. dist 가 #1112 이전이면 `storeWindowEmbeddings` 가 아예 없어 `window:N` 행이 0개로 시드되고, **에러도 경고도 없이 측정값만 달라집니다.** 같은 커밋에서 문서화된 재현 절차가 8 failed 대신 10 failed 를 냈던 원인입니다. 이제 윈도 행 없이 시드되면 `npm run build -w @memento/core` 를 안내하며 실패합니다. `WINDOW_CANDIDATE_MIN_CHARS` 는 다른 윈도 상수들이 있는 `window-embedding-write.ts` 로 옮겨 단일 출처가 됐습니다. CI 는 영향이 없었습니다 — `nightly-tests.yml` 이 시드 직전에 core 를 빌드합니다.

### Added

- **검색 기각 게이트** (#1095, #922): 무관한 질의에 검색 결과를 0건으로 기각합니다. `SEARCH_REJECTION_GATE=off|typesafe|ollama` 로 켜고 끄며 **기본값은 `off`** 이라 켜기 전까지 검색 동작은 그대로입니다. `typesafe` 는 TypeSafe Jev(System One) 의 보정 확률을 임계값 `SEARCH_REJECTION_GATE_THRESHOLD`(기본 0.5)와 비교합니다. 운영 DB 9,470건 실측에서 무관 질의 12건을 전부 차단하면서 재랭킹 p50 260ms 였습니다 — 같은 조건의 로컬 cross-encoder(`bge-reranker-base` q8)는 무관 4/12 를 통과시켰고 1257ms·메모리 +465MB 였습니다. 임계값이 코퍼스에 독립인 것이 결정적 차이입니다(raw logit 이 아니라 보정 확률이라서). 게이트가 점수를 얻지 못하면(WAF 차단·타임아웃·네트워크 실패) **기각하지 않습니다** — 게이트 장애가 검색 실패로 번지면 안 되기 때문입니다. #1125 부터 `SEARCH_REJECTION_GATE_ON_ERROR=closed` 로 뒤집을 수 있습니다. `ollama` 는 향후 내부 모듈 교체 자리이며 아직 구현이 없습니다. 알려진 한계였던 Cloudflare WAF 차단(코드펜스 뒤의 `curl -s`·`curl -sL`·`wget -q`)은 #1125 에서 펜스 정규화 1회 재시도로 완화했습니다.

- **MCP HTTP modern era(`2026-07-28`) POST 디스패치** (#840, Phase 1b): `params._meta.protocolVersion` 으로 era 를 라우팅하고, modern 응답에만 전용 검증 경계와 HTTP status 매핑을 적용합니다. legacy 경로는 바이트·상태 parity 를 그대로 유지합니다. `MEMENTO_MCP_ERA` 로 롤백할 수 있고, 활성화되면 `server/discover` 가 `2026-07-28` 을 광고합니다. modern CORS preflight 는 `MCP-Protocol-Version`·`Mcp-Method`·`Mcp-Name` 을 허용하고, modern GET/DELETE 의 405 에 `Allow: POST` 를 붙입니다.

- **stdio dual-era** (#840 Phase 2, #1110): stdio 는 저장소에 남은 마지막 legacy 전용 표면이었습니다 — `@modelcontextprotocol/sdk@1.29` 의 `LATEST_PROTOCOL_VERSION` 이 `2025-11-25` 라 stdio 클라이언트는 `2026-07-28` 에 도달할 방법이 없었습니다. `@modelcontextprotocol/server@2.0.0` 을 v1 **옆에** 추가해(교체가 아닙니다) `serveStdio` 로 서빙합니다. `MEMENTO_MCP_ERA=legacy` 는 기존 v1 `Server` + `StdioServerTransport` 경로를 그대로 탑니다 — 새 코드로 되돌아가는 것은 롤백이 아니기 때문입니다.

- **`remember` 의 `expected_version` compare-and-swap** (#1093, Phase 1): 여러 에이전트가 같은 기억을 동시에 고칠 때 마지막 쓰기가 조용히 이기지 않도록, `persistMemoryItem` 단일 변이 경계에서 CAS 를 수행하고 `owner_id`·`project_id` 가드를 함께 검사합니다. `expected_version` 을 주지 않는 기존 호출자는 동작이 바뀌지 않고 스키마 마이그레이션도 없습니다. `version` 이 NULL 이면 CAS 계산에서만 1 로 읽습니다.

- **검토 큐의 서버 필터·페이지네이션** (#897): `GET /admin/memory/review-candidates` 가 importance·미사용 기간·memory type·후보 사유 필터와 25/50 서버 페이지를 받습니다. 전에는 대기 후보 500행을 한 덩어리로 스크롤할 수밖에 없어 "중요도 높은 오래된 semantic 기억부터" 보는 것이 불가능했습니다. 확장 쿼리가 하나라도 있을 때만 적용되므로 status 만 주는 기존 호출은 계약이 그대로입니다. 잘못된 숫자 파라미터는 `parseInt` 절단 없이 거부합니다 — `25abc`·`10days` 는 통과하지 못합니다.

- **무관 질의 거부 기준선 하네스** (#922): 재랭킹 방식을 고르기 전에, 지금 검색기가 무관 질의에 어떻게 반응하는지 재현 가능하게 재는 오프라인 측정기입니다 (`scripts/quality-benchmark-rejection-baseline.ts`). 게이트는 넣지 않습니다. 기준선이 기록한 것은 **무관 질의 6/6 에 여전히 결과를 돌려준다**는 현재 동작이고, 앞으로 리랭커를 비교할 때 이 JSON 과 대조합니다.

- **max-sim 대 mean-pooling 오프라인 측정 하네스** (#1107, Phase 1): 윈도별 벡터를 꺼내는 public seam `generateWindowEmbeddings` 와 `npm run quality benchmark:maxsim` 리포트를 추가합니다. 측정은 하이브리드 엔진을 거치지 않습니다 — FTS 채널과 `characteristic_length` 감쇠가 섞이면 임베딩 레이어의 효과가 보이지 않기 때문입니다. benchmark-v3 3,461건에서 recall@50 0.5172 → 0.5862, recall@100 0.5862 → 0.6552 로 효과가 크지만 **상위 20위에서는 보이지 않습니다** (MRR@20 0.2619 → 0.2616).

- **관계 기반 recall 후보 확장 PoC** (#959, opt-in): 호출자가 `relationRecallExpansion` 을 `plain` 또는 `weighted` 로 줄 때만, 최종 절단 직전에 `memory_relation` 간선을 따라 후보를 넓힙니다 (seed ≤ 5, hop ≤ 2, 추가 ≤ 30). 탐색은 tenant 경계와 live 행만 보고, 추가분에도 recall 필터 전체가 적용되며, 그래프 실패 시 primary ranking 으로 폴백합니다. 측정은 **채택을 지지하지 않아 기본 활성화를 보류**했습니다 — mean MRR 이 off 0.5476, weighted 0.5417, plain 0.5370 입니다.

- **`*_FILE` Docker secrets 규약 구현** (#1115): `docker/docker-compose.prod.secrets.example.yml` 과 `docs/reference/ko/security.md` 가 `OPENAI_API_KEY_FILE`·`GEMINI_API_KEY_FILE`·`MEMENTO_API_TOKENS_FILE` 을 설명하고 있었지만 **그 코드가 저장소에 없었습니다.** 토큰만의 문제가 아니라, 문서대로 Docker secrets 를 구성하면 OpenAI·Gemini 키까지 전부 로드되지 않았습니다. `scripts/inject-file-secrets.sh` 가 규약을 구현하고 `start-container.sh` 가 이를 source 합니다. **경로가 지정됐는데 읽을 수 없으면 조용히 넘어가지 않고 기동을 중단합니다** — 시크릿 없이 뜬 컨테이너는 모든 programmatic 경로가 401 인 상태라, 조용한 성공보다 즉시 실패가 낫습니다. 값은 로그에 찍지 않습니다.

### Changed

- **장문 디스트랙터 픽스처를 윈도 단위로 재생성** (#1122, #1103 후속): `bench_syn_long_*` 디스트랙터는 질의를 한 문장으로 길게 반복하기만 했고, #973 이 정답키 누출을 걷어낸 뒤에는 8건 중 2건만 벡터 채널에 도달했습니다. 나머지 6건은 `distractorIdx === -1` 트립와이어로 고정돼 있었는데, 그것은 계측기가 죽어 있다는 기록이지 고친 것이 아닙니다. 측정해 보니 막고 있던 것은 문구가 아니라 **윈도 경계**였습니다 — 같은 주제 문단이 패딩과 510토큰 윈도를 공유하면 0.1785, 그 윈도를 혼자 차지하면 0.7668 입니다. 이제 각 본문은 윈도 경계에 맞춘 질의 밀집 문단 하나로 끝나고 그 앞은 무관한 장문 패딩입니다. **8건 중 7건이 top-20 에 도달합니다**(이전 2건). `bench_syn_long_0009` 는 자기 정답(0.5518)보다 아래에 두려고 일부러 남겨 두었고, `bench_syn_long_0010` 은 재생성본이 무관 질의를 오염시켜 원본을 유지합니다. 문서 길이(11,548~14,426자)·importance·`created_at`·태그·`corpus_size` 는 그대로이고 비가시 문자나 공백 패딩은 쓰지 않았습니다. nightly 의 long distractor 스텝은 계속 non-blocking 입니다 — 남은 실패 1건은 0011 의 정답 문서가 아예 검색되지 않는 #1095 결함입니다.

- **`forget` 파괴적 삭제에 신뢰 가능한 `agentId` owner scope 강제** (#1094): `ToolContext.agentId` 가 설정된 호출은 읽기·soft UPDATE·hard DELETE(배치 포함)가 전부 `owner_id IS ?` 로 좁혀집니다. 다른 owner 의 행을 지우려는 시도는 존재 여부를 흘리지 않는 not-found 로 끝나고 행을 건드리지 않습니다. 클라이언트가 보낸 `owner_id`·`project_id`·중첩 context 는 scope 를 켜지 못합니다 — 그것을 신뢰하면 owner spoofing 이 성립하기 때문입니다. **`agentId` 를 보내던 기존 클라이언트는 이제 다른 owner 의 기억을 지울 수 없습니다.** `agentId` 가 없는 레거시 호출자는 동작이 바뀌지 않습니다.

- **max-sim 윈도 벡터 색인과 프리페치 깊이 분리** (#1112, #1107 Phase 2): 윈도가 2개 이상인 MiniLM 문서만 `projection_type = 'window:N'` 행을 추가로 저장하고, 검색이 `MIN(distance) GROUP BY memory_id` 로 집계합니다 — 이것이 정확히 max-sim 입니다. 단일 윈도 문서는 `meanPoolNormalize([v]) === v` 라서 추가 행이 없습니다. 함께 `resolveVectorPrefetchLimit(limit)` = `clamp(limit × 8, 100, 512)` 로 프리페치 깊이를 최종 limit 에서 분리했습니다 — 둘 중 하나만 가면 나머지가 통째로 버려집니다. 벡터 채널 단독(limit=20) 실측은 MRR@20 0.5324 → 0.5830, recall@20 0.8500 → 0.8750 입니다. **검색 결과의 순서가 바뀝니다.** 새 마이그레이션 파일은 없습니다 — `migrate.ts` 가 매 마이그레이션마다 vec 트리거를 재생성하므로 기존 DB 는 자동으로 갱신됩니다. 깊이는 `MEMENTO_VECTOR_PREFETCH_MULTIPLIER` 로 덮어쓸 수 있습니다.

- **importance 랭킹 시그널 압축** (#1082): `γ·importance` 가 `[0,1]` 전 구간을 쓰는 동안 relevance 는 #1079 이후에도 좁은 폭에 머물러, `benchmark-v3` macro 버킷이 `scale=1` 에서 게이트를 통과하지 못했습니다. `config/ranking-weights.toml` 에 `[importance_signal].scale` 을 두고 `calculateImportance` 이후 `0.5 + (raw − 0.5) × scale` 을 적용합니다. 기본값 `0.35` 는 macro MRR ≥ 0.5 게이트 4개를 모두 통과하는 최대값입니다 (0.15–0.35 평탄부에서 고른 값이지 argmax 가 아닙니다). recall p95 는 `scale=1` 530.2ms 에서 342.0ms 로 내려갔습니다. scale 이 `getRankingVersion()` 해시 입력에 들어가므로 이전 점수 스냅샷과 구분됩니다. **검색 순위가 바뀝니다.**

- **벤치마크 `incident_ops` 버킷을 4 → 7질의로 확대** (#1104): 질의가 4건뿐이라 `MRR >= 0.5` 게이트가 이산적으로 튀었습니다 — 정확히 `0.5000` 이던 버킷은 정답 하나가 1위에서 2위로 밀리면 `0.3750` 으로 한 번에 게이트 아래로 떨어집니다. 중간값이 없었습니다. 임계값은 건드리지 않았습니다. 문제는 임계값이 아니라 해상도입니다. 코퍼스도 그대로이고 (`corpus_size` 3,461) 정답은 전부 기존 스냅샷 문서에서 골랐습니다.

- **nightly 의 long distractor 스텝을 진단으로 내림** (#1103): 이 스텝이 실패하며 잡 전체를 죽이는 바람에 뒤따르는 `MiniLM Korean embedding quality`(#889·#928)가 2026-09-20·09-21 두 run 모두 **실행되지 않았습니다** — 한국어 임베딩 품질 회귀가 보이지 않는 상태였습니다. 바로 위의 `Length-decay coefficient sweep` 은 같은 #961 산출물이고 같은 시드를 쓰는데 이미 `continue-on-error: true` 입니다. 진짜 게이트인 `Gate category search quality (MRR >= 0.5)` 는 4/4 통과 중입니다.

- **long distractor 단언을 실패 종류별로 분리** (#1103): (A) 벡터 도달률과 (B) 랭킹 품질을 한 spec 에서 뭉쳐 재고 있어 무엇이 깨졌는지 구분되지 않았습니다. 분리 과정에서 원인이 이슈 본문이 지목한 #973 이 아니라 **#1020** (`d74e736f`, 긴 한국어 기억을 토크나이저 윈도로 임베딩) 이라는 것이 드러났습니다 — 그때부터 본문 전체가 평균 풀링에 들어가므로, `bench_syn_long_0001` 에서 `cos(질의, 앞 1024자)` 0.5087 이 `cos(질의, 전체 12,000자)` 0.0422 로 희석됩니다. 기대값 재기준선은 #1103 에 남아 있습니다.

### Security

- **컨테이너 포트를 기본으로 루프백에만 게시** (#1126): `docker-compose.yml` 이 `"9001:9001"` 로 게시해 `0.0.0.0` 에 바인딩됐습니다. 컨테이너 안 `MEMENTO_HTTP_BIND_HOST` 는 도커 게시가 프로세스에 닿으려면 `0.0.0.0` 이어야 하므로, 외부 노출 여부를 정하는 것은 compose `ports:` 앞자리 하나뿐인데 그게 비어 있었습니다. 결과적으로 LAN 의 누구나 `/tools`·`/mcp`·`/api/v1/*` 에 도달할 수 있었습니다. 이제 기본값이 `127.0.0.1` 이고, LAN·원격 노출이 필요하면 `.env` 에 `MCP_PUBLISH_HOST=0.0.0.0` 을 명시합니다 (그때는 `MEMENTO_API_TOKENS` 를 반드시 함께 설정하십시오). `apps/multi-agent-orchestration/docker-compose.yml` 템플릿도 같이 고쳤습니다 — 복사해 쓰는 배포에 같은 기본값이 퍼지기 때문입니다. 운영 반영에는 `docker compose up -d --force-recreate` 가 필요합니다.

- **환경변수 이름이 값 자리에 들어간 자격증명을 폐기** (#1126): `MEMENTO_API_TOKENS` 와 `ADMIN_API_KEY` 의 값이 "이 프로세스에 실제로 설정된 다른 환경변수의 이름"이면 비밀이 아니라 `.env` 편집 사고이므로 값을 버리고 `error` 를 남깁니다. 2026-09-23 운영에서 두 키가 **동시에** 문자열 `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN` 이었고, 그 문자열이 그대로 인증을 통과해 `admin:destructive` 까지 열려 있었습니다. 둘이 같이 오염돼 사람 눈으로는 대조가 되지 않았습니다. 경고로는 부족합니다 — 당시에도 `MEMENTO_API_TOKENS is not valid JSON` 에러가 로그에 있었지만 아무도 보지 않았습니다. 폐기하면 programmatic 경로가 401 로 fail-closed 되고, 루프백이 아닌 바인딩이면 기동 자체가 막혀 무증상으로 지나가지 않습니다. 판정 기준은 SCREAMING_SNAKE_CASE(밑줄 1개 이상) **이면서** 그 이름의 환경변수가 실제로 설정돼 있을 때뿐이라, 밑줄 없는 대문자 16진수 비밀은 걸리지 않습니다. 폐기 로그에 값 자체는 남기지 않습니다 — 판정이 틀렸다면 그것이 진짜 비밀이기 때문입니다.

## [1.32.0] - 2026-09-20

### Added

- **검토 큐 화면을 결정 중심으로 재작업** (#897): 버튼 옆에 각 동작이 실제로 무엇을 바꾸는지 적었습니다 — dismiss·expire 는 `memory_item` 을 건드리지 않고 후보 행만 옮기며, 다음 배치에서 다시 생성되므로 되돌릴 수 있습니다. "검토"는 메모리의 `last_accessed` 를 갱신해 보존 기간에 영향을 주므로 **보존**으로 개명했습니다. 전체 선택 체크박스는 "보이는 항목"이 아니라 적재된 후보 최대 500행을 선택하므로 문구를 사실에 맞췄습니다. 큐 지표 위에는 `window1h` 로 판정한 상태 배너(`확인 필요`/`처리 없음`/`backlog 증가`/`정상`)를 붙였고, 320px 폭까지 쓸 수 있게 했습니다.

- **`server/discover` 응답** (#840, Phase 1a): 이 서버가 실제로 말하는 프로토콜 버전 목록과 capabilities 를 `initialize` 와 **같은 값**으로 광고합니다. 두 응답이 어긋나면 클라이언트가 무엇을 믿어야 할지 알 수 없습니다.

- **`GET /admin/graph` 의 `exclude_orphans`** (#837): `memory_relation` 에 나타나는 노드만 고릅니다. limit 창을 고립 노드로 낭비하지 않습니다. `relation_types` 가 주어지면 그 타입만 관계로 셉니다 — 아니면 연결된 것으로 뽑혀 놓고 간선이 하나도 안 보이는 노드가 생깁니다. Phase 1 클라이언트 토글(#836)의 View orphan 정의(응답 안에서 degree 0)와는 다른 정의입니다.

- **`quality_measurement_history` 보존 정책** (#908): 다른 보조 테이블에는 전부 있는 정리 작업이 이 테이블에만 없어 측정값이 무한히 쌓였습니다. 측정 배치 안에서 측정 직전에 실행하며, 실패해도 작업을 깨지 않고 경고만 남깁니다. 비교는 `datetime(measured_at)` 으로 정규화합니다 — 저장값은 `T`/`Z` 가 붙은 ISO-8601 이고 `datetime('now', ...)` 는 공백 구분 문자열이라 문자열 비교로는 컷오프가 엉뚱한 곳에 놓입니다. 보조 테이블 전체의 보존 창을 문서에 적었습니다.

- **벤치마크 시더의 relation 적재** (#959): `relations.jsonl` 이 있으면 `benchmark_id → source_memory_id` 로 매핑해 넣고, 모르는 id 는 던집니다. 랭킹 공식의 `ζ·relation_weight` 항은 지금까지 벤치마크에서 항상 0이었습니다.

### Fixed

- **BM25 랭크 → relevance 시그모이드가 텍스트 랭킹 신호를 버리던 문제** (#1079): `1/(1+exp(rank))` 의 온도가 사실상 1로 고정돼 있었습니다. 실측 rank 구간 `-19.756 ~ -2.401` 이 전부 포화 꼬리에 들어가 동적 범위가 **0.083** 으로 뭉개졌고, 최종 점수 기여도가 `α·relevance` 0.022 대 `γ·importance` 0.17 로 **7.7배** 차이가 나 검색 결과가 질의와 무관해졌습니다. `config/ranking-weights.toml` 에 `[fts_relevance].temperature = 10` 을 두고 로더가 읽습니다. T 를 5/8/10/12/15 로 훑어 8~12 구간의 평탄부에서 10을 골랐습니다 — argmax 가 아니라, 질의 26개에 과적합하지 않는 값입니다. `procedural` MRR 0.2154 → 0.6500, `conceptual` 0.4071 → 0.6000.

- **MCP `initialize` 가 실제 버전과 capabilities 를 알리지 않던 문제** (#840, Phase 0): HTTP 레그가 클라이언트 요청과 무관하게 `protocolVersion` 을 항상 `2024-11-05` 로 답해, `2025-11-25` 를 협상하던 클라이언트가 조용히 네 리비전 아래로 끌려 내려갔습니다. 이제 SDK 가 지원하면 요청받은 버전을 되돌려 주고, 아니면 지원 최신 버전으로 떨어집니다. capabilities 도 `tools` 만 알렸는데 같은 파일이 `prompts/*`·`resources/*` 를 처리하고 있어, capabilities 를 존중하는 클라이언트는 그것들을 영영 호출하지 않았습니다. `serverInfo` 는 `memento-memory 0.1.0` 이었습니다.

- **서버 이름·버전이 네 곳에 하드코딩돼 있던 문제** (#1077): `/health` 와 `initialize` 가 실제 발행 버전이 아닌 값을 보고했습니다. 사본은 코드 기본값(`environment.ts`)·`env.example`·운영 `.env`·`docker-compose.base.yml` 의 **네 개**였고, 앞의 셋만 고치면 compose 의 `${MCP_SERVER_NAME:-memento-memory}` 폴백으로 떨어져 오히려 나빠집니다. 이제 `package.json` 이 단일 출처이고, `scripts/check-version-sync.ts` 가 매니페스트 3건의 일치를 CI 에서 강제하며, 릴리스 워크플로는 버전을 **덮어쓰지 않고 태그와 일치하는지 검증**합니다. env 템플릿과 루트 `docker-compose*.yml` 에 버전 핀이 다시 생기면 테스트가 잡습니다.

- **Docker 이미지가 저장소가 아니라 호스트의 빌드 산출물을 실어 나르던 문제** (#1090): 컨테이너 안의 `ranking-weights.toml` md5 가 저장소와 달랐습니다(`a942d244` ≠ `f11d27cc`). `.dockerignore` 의 `dist` 는 컨텍스트 루트만 제외해 `packages/*/dist` 가 그대로 COPY 됐고, Dockerfile 은 루트 `config/` 를 한 번도 복사하지 않았으며, `copy-assets.js` 는 `if (existsSync)` 로 조용히 건너뛰었습니다. `**/dist` 제외 + `COPY config/` 로 고쳤고, config 원본이 없으면 빌드가 죽습니다.

- **벤치마크 메타데이터를 정답지에서 시딩하던 문제** (#973): `seedOneCorpusRow` 가 `ground-truth.json` 에서 만든 `isRelevant` 플래그로 `importance`·`last_accessed_at`·`recall_count` 를 골랐습니다. 두 importance 대역이 겹치지 않아, 검색이 돌기도 전에 정답 31건이 distractor 3,430건을 랭킹 피처 세 개에서 전부 앞섰습니다. 이제 문서 id 만으로 운영 `memory_item` 분포에 맞춰 뽑습니다. 문서마다 PRNG 를 시딩해 순서 의존성도 없앴습니다 — 전에는 문서 하나를 추가하면 그 뒤 문서가 전부 뒤섞였습니다.

- **`vi.mock` 경로 게이트가 `vi.doMock` 과 템플릿 리터럴을 놓치던 문제** (#826): 게이트 정규식이 따옴표 리터럴이 붙은 `vi.mock` 만 잡았습니다. `vi.doMock` 은 경로가 틀리면 똑같이 조용히 아무것도 안 하고, 뒤이은 같은 경로의 동적 import 가 가로채여 결함이 런타임에 드러나지 않습니다. 오래된 baseline 항목에서 종료 코드 1을 내는 `--strict` 를 옵트인으로 추가했습니다(기본은 계약대로 0 유지).

### Changed

- **벤치마크 macro category `episodic_recent` → `incident_ops` 개명** (#1074): 이름이 recency 를 측정한다고 말하지만 그 버킷의 질의는 장애·운영 문서를 찾는 것이고, 코퍼스가 한 시점에 몰려 있어 `β·recency` 항의 실측 범위가 episodic 안에서 **0.0026** 에 불과합니다. 측정할 수 없는 것을 이름이 약속하고 있었습니다. 네 macro category 가 각각 무엇을 재는지 `docs/reference/ko/benchmark-macro-categories.md` 에 적었습니다.

- **`report-comparison.ts` 3,094줄 분할** (#910): 순수 이동, 동작 변경 없음. `measureConsolidationQuality`·`calculateQualityDegradation` 은 모듈 경계를 넘느라 export 로 바뀌었지만 `report-comparison.ts` 에서 재수출하지 않으므로 공개 표면은 그대로입니다.

## [1.31.0] - 2026-09-19

### Added

- **운영 스트립** (#1025): 대시보드 탭 바 아래에 `/admin/status`를 한 번 읽어 임베딩 문제·검토 대기·실패 실행을 요약하는 접이식 스트립(`static/js/ops-strip.js`)을 추가합니다. 폴링하지 않고, 값이 없으면 `—`로 조용히 낮춥니다. 라벨은 상태 탭의 어휘를 그대로 씁니다. 메모리 상세는 사이드바에서 빠져 지도 아래 자체 인스펙터(`<details id="memory-inspector">`)로 옮겼습니다.

- **테이블·지표 프리미티브** (#1024): `components.css`에 `.m-table`/`.m-table--dense`/`.m-table__num`/`.m-metric-grid`를 추가하고, 대시보드에 흩어져 있던 표 3벌과 모노스페이스 선언 5벌을 여기로 접었습니다.

### Fixed

- **npm 설치본에 `static/`이 없어 `/dashboard`가 404** (#1057): 패키지 `files`에 `static`을 추가하고, 정적 루트 해석을 `packages/memento-server/src/server/static-root.ts`로 분리했습니다. 전역 설치된 bin은 사용자 cwd에서 실행되므로 cwd 기준 후보만으로는 자산을 찾지 못했고(`ENOENT … /static/dashboard.html`), 이제 모듈 경로를 위로 5단계까지 거슬러 찾습니다. `MEMENTO_STATIC_ROOT`로 덮어쓸 수 있습니다(`env.example`).

- **실패 실행 점이 30일 누적을 색으로 칠하던 문제** (#1054): 최근 24시간 안에 실패가 있었는지로 판정합니다. 실측 창(79,837 실행 / 실패 1건 / 13일)에서 누적 건수는 오래 전 실패 하나를 무기한 빨강으로 유지했습니다. `batchImpact.status`는 집계 쿼리의 성공 여부만 뜻하므로 점의 근거로 쓰지 않습니다.

### Changed

- **관리 화면 크롬 정리** (#1023): 브랜드 그라디언트를 걷어내고 잉크 톤 + 단일 teal 강조(`--color-brand-primary: #0f766e`)로 통일했습니다. 모노스페이스는 `--font-family-mono` 한 곳에서 옵니다. 에이전트 타임라인은 색으로 이벤트를 가르는 범주형 팔레트라 기존 색을 유지합니다.

- **문서**: `/graph` 다크 · `/dashboard` 라이트 이중 테마를 유지하기로 결정 기록(#1026), `docs/DESIGN.md`를 상태판이 아닌 제안 기록으로 정리(#1056), `specs/065`의 운영자 백업 보존 조항에 supersede 표기(#1052), `CHANGELOG.md`의 누적분을 버전 절로 정리하고 릴리스 직후 절차를 문서화(#1049).

## [1.6.0] – [1.30.2] (일괄) - 2026-09-19

아래 항목은 `1.6.0`부터 `1.30.2`까지 25개 릴리스에 걸쳐 실제로 배포된 것들입니다.
`1.5.0` 이후 버전 절을 만드는 절차가 없어 `[Unreleased]`에 누적됐고, 이 절로 한 번에 옮겼습니다
(이슈 #1049). **어느 항목이 어느 버전에 나갔는지는 이 파일이 아니라
[GitHub Releases](https://github.com/jee1/memento/releases)가 정본입니다** — 릴리스 노트는
`gh release create --notes-file`로 직접 작성되며, 배포 버전은 git 태그에서 옵니다
(`.github/workflows/release.yml`). 여기서 버전별로 쪼개 적으면 없는 근거를 만들어 내는 셈이라 하지 않았습니다.

### Fixed

- **recall 필터 벡터 레인 누출** (#998): `time_from`/`time_to`·`pinned`·`tags`·`privacy_scope`·`has_reflection_notes`·`workflow_name`/`skill_name`·`id` 필터가 벡터 레인 SQL에 없어 recall 결과가 필터 창 밖으로 새 나오던 문제를 수정합니다. `importance_min`/`importance_max` 사문 배선, `created_at` ISO·공백 형식 혼재로 텍스트 레인 시간 필터가 ~24% 행을 놓치던 문제(`julianday` 비교)도 함께 고칩니다. 필터 절은 `buildMemoryFilterSql` 한 곳에서 정의하고 텍스트·벡터 레인이 공유합니다.

- **Docker 배포 게이트 호스트 백업 실패** (#1001): 컨테이너 소유 `~/.memento/data` 에서 WAL `-shm` 사이드카를 호스트 사용자가 만들 수 없어 `SQLITE_READONLY_DIRECTORY` 로 실패하는 경우를 `source-dir-unwritable` 로 분류합니다. `npm run db:backup:docker` (컨테이너 uid 1001 + 호스트 gid) 와 `db:pre-docker-deploy` 자동 폴백을 추가했습니다.

- **remember `update_mode` 명시 타깃** (#1000): `memory_id` 파라미터를 추가해 episodic/semantic 등에서 `replace`·`incremental`·`versioned` 갱신 대상을 지정할 수 있습니다. `RememberSchema`를 `.strict()`로 전환해 미지원 키(`id`, `memoryId` 등)는 조용히 strip되지 않고 `-32602`로 거절됩니다(**호환성 주의**: 오타 키를 쓰던 클라이언트는 실패가 표면화됩니다). 성공 응답에 `updated: true`를 추가해 UPDATE와 INSERT를 구분합니다. `memory_id` 지정 시 near-dup 탐색을 건너뜁니다.

### Changed

- **remember near-duplicate 어휘 가드** (#997): write-path near-dup 후보에 char 3-gram Jaccard 어휘 겹침 게이트를 추가합니다. `MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR`(기본 0.3) 미만 후보는 제외하고, `update_mode=incremental` 자동 병합은 `MEMENTO_REMEMBER_DEDUP_MERGE_LEXICAL_FLOOR`(기본 0.7) 이상일 때만 수행합니다. `similarity_warning.suggestion`은 병합 바닥 통과 시에만 붙이며, 벡터 검색이 8건을 반환하면 `truncated: true`를 표시합니다.

- **`sharp` root 직접 의존 제거** (#993): `package.json`에서 선언 삭제 — `@huggingface/transformers@4.3.0`이 hard dependency로 `sharp@0.35.4`를 유지하므로 배포 산출물 불변. Dockerfile의 no-op `npm rebuild sharp` 제거. `dependency-range.spec.ts`를 lockfile 단일 엔트리·보안 floor 검증으로 재작성.

- **Production dependency audit High 4건 해소** (#989): `sharp` `^0.34.4→^0.35.4` (wanted-only 예외 — `AGENTS.md` deps), lockfile에서 `@huggingface/transformers@4.3.0`·`onnxruntime-node@1.30.0`·`adm-zip@0.6.1` 전이 bump. `security/accepted-audit.json` allowlist 비움. MiniLM 실증 테스트 V1~V6 추가.

- **search-quality length-decay sweep instrumentation** (#961): `CategoryMetricsOptions`로 short-only GT 서브셋·vector-dominant arm을 선택적으로 켜고, `mean_top10_long_doc_ratio`(>2,000자 top-10 점유율)를 리포트에 추가합니다. `npm run quality -- benchmark length-decay-sweep`가 k∈{40,80,160,320}×arm×subset 진단 TSV를 출력합니다(exit 0, 게이트 아님). 장문 near-clone 디스트랙터는 임베딩 지평(앞 1,024자) 안 주제 밀도를 높여 벡터 채널에 진입하도록 픽스처를 재작성했습니다.

### Breaking

- **[BREAKING] MCP `tools/list` 기본 노출을 4개로 축소** (#769): 등록 도구는 22개 그대로지만 `tools/list`는 기본적으로 `recall`·`remember`·`memory_injection`·`feedback`만 반환합니다. 도구 정의는 세션 내내 클라이언트 컨텍스트를 점유하고, Memento는 늘 켜두는 서버라 상시 점유 비용이 큽니다 — 측정 결과 직렬화된 목록이 23,440 → 11,817 바이트(추정 5,860 → 2,954 토큰, **49.6% 감소**)입니다.

  **마이그레이션**: 나머지 18개는 **등록된 채로 남아 `tools/call`로 그대로 호출됩니다** — 목록에서만 빠지므로 도구 이름을 이미 아는 클라이언트·스킬·스크립트는 영향이 없습니다. 영향을 받는 것은 `tools/list` 결과만 보고 도구를 고르는 에이전트입니다. 이전처럼 22개를 전부 나열하려면 MCP 호스트 설정에 `MEMENTO_TOOLSET=full`을 추가하세요(stdio·HTTP·WebSocket 모두 동일). 잘못된 값은 경고 후 `core`로 폴백합니다. 측정 재현: `npm run mcp:tool-surface`.

- **CLI bin alias `memento-mcp` removed** (#766): use `memento-mcp-server` only (same stdio entrypoint). The short alias collided with the unrelated npm/GitHub project `gannonh/memento-mcp`. Update MCP host configs and scripts that invoked `memento-mcp`. npm package name remains `memento-mcp-server`.

### Changed

- **수용 audit 목록 게이트화** (#942): upstream-blocked(고칠 수 없는) High/Critical 을 `security/accepted-audit.json` 에 고정하고, 목록에 없는 항목이 나타나면 production·`--include-dev` 두 레인 모두 실패합니다(이전에는 stdout 로그만 남기고 통과). 목록과 `docs/reference/{ko,en}/security.md` Upstream-blocked 표의 동기화는 `scripts/lib/accepted-audit-allowlist.spec.ts` 가 집합 동일성으로 검증합니다.
- **Migration run-scoped backup** (#851): `runMigrations` creates at most one pre-run DB snapshot for the whole batch (not one per version). Direct `runMigration` still backs up once per call. Retention cleanup runs once after that create. Fail-closed if the run backup fails before any `up`.
- **log_rotation family expansion** (#852): batch job now cleans migration (`keepCount` default 500), docker-diagnostics (256 MiB budget), log-issue-monitor (trim jsonl / keep `state.json`), and triple-extraction (30d age). Env overrides: `LOG_ROTATION_*`. Job `details` additive; reports avoid absolute paths.
- **Admin Jobs Dashboard Phase 3** (#834): `POST /admin/batch/run`의 `jobType` 허용 범위를 등록된 전 schedule job 이름으로 확대합니다(기존 3종 whitelist → runner registry 전체). 동일 job이 이미 실행 중이면 **409 Conflict**(`job already running`). `GET /admin/batch/runs/:runId/logs`, `POST /admin/batch/pause`, `POST /admin/batch/resume` 추가. `ADMIN_JOBS_READ_ONLY=true`면 쓰기 POST는 **403**, GET은 허용.
- **memory_embedding Float32 BLOB storage** (#809): `embedding` 컬럼을 JSON TEXT에서 little-endian Float32 BLOB로 전환합니다. 마이그레이션 043이 원자적으로 변환하고, 쓰기/읽기 경로는 `encodeFloat32Embedding` / `embeddingColumnToNumbers`를 사용합니다. MCP recall 응답 스키마는 불변입니다.
- **규칙 기반 폴백 로그 사유 구분** (#819): 폴백 로그에 `reason` 필드가 붙습니다. 하이브리드 폴백은 LLM 미가용(`llm_unavailable`)과 LLM 호출 실패(`llm_call_failed`)를 구분하고, 초기화가 예외로 끝난 경우는 생성자 로그가 `init_failed`로 남깁니다. 미가용의 구체적 원인(키 부재 / 연결 점검 실패)은 `LLMClientInitializer`가 모두 warning으로 흡수하므로 폴백 지점에서는 알 수 없고, 초기화 시점의 `LLM 초기화 경고` 로그에 남습니다. 값은 세 개로 고정이며 기존 로그 문구는 그대로입니다.
- **`LLMBasedRelationExtractor.extractRelations` 직접 호출 시 동작 변경** (#819): 초기화 완료 전 조기 throw를 제거하면서 이 클래스를 **직접** 호출하는 경우 두 가지가 달라졌습니다 — 미가용 시 예외 문구가 `'LLM 서비스를 사용할 수 없습니다. OPENAI_API_KEY 또는 …'`로 통일되고, `existingMemories`가 빈 배열이면 예외 대신 `[]`를 반환합니다. production 호출자는 `RelationExtractor` 하나뿐이며 그쪽 문구와 빈 배열 처리는 변경 없습니다.
- **Recall latency** (#735): `include_metadata` 경로의 고정 150ms 대기를 제거하고, pending `recordRecall` 통계를 `getStats`/`getStatsById`에서 즉시 읽는다. hybrid search는 FTS와 vector 분기를 `Promise.all`로 동시에 시작한다. ranking weight·score breakdown은 그대로다.

### Fixed

- **의존성 경계 검사가 동적 import를 검출** (#926): `dependency-boundaries.spec.ts`의 줄 단위 정규식을 TypeScript AST 수집기로 교체했습니다. 정적 import뿐 아니라 동적 `import()`·`export ... from` 재수출·다중행 import·side-effect import가 모두 경계 검사에 포함됩니다. 그동안 누락돼 있던 domain→infrastructure 의존 1건(`domains/memory/remember/remember-tool-core.ts`)이 새로 검출되어 rationale과 함께 allowlist에 등재됐고, `FROZEN_DOMAIN_TO_INFRA_ALLOWLIST_SIZE`는 18 → 19가 됐습니다. 프로덕션 동작 변경·신규 의존성 추가는 없습니다.
- **search-quality category-report coverage when a macro has zero scored queries** (#934): empty scored buckets still emit `query_count: 0` with full `authored_query_count` so coverage cannot read `1.000` while authored queries are missing. Adds unit coverage for `meanTop10ContentLength` and near-clone long distractors for the length-bias instrument (k-sweep MRR direction still not reproduced — see `sweep-934` artifact).
- **search-quality 벤치마크 길이 편향 관측 가능화** (#934): `benchmark-v3` 코퍼스에 5,000자 초과 합성 문서 13건을 포함한 21건을 추가하고(스냅샷 3,440건은 동결), 미채점이던 7개 쿼리의 ground truth를 작성했다. `category-report`가 `queries_authored`/`queries_scored`/`coverage`와 macro별 `scored/authored`·top-10 평균 길이를 출력하며, 커버리지가 100% 미만이면 exit 1이다. 랭킹 동작과 `characteristic_length = 40`은 변경 없음.
- **Anchor Map 로드 실패 표시** (#904): 맵 데이터 로드 실패를 `alert` 대신 맵 영역 안의 `.map-error-message` 로 표시합니다. `alert`는 auto-refresh 중 억제되어 주기 실패가 완전히 침묵했습니다. 빈 상태(`.map-empty-message`)·로딩(`.map-loading-message`)과 클래스가 분리되고 상호 배타이며, WebSocket 이 끊긴 뒤 폴링 폴백도 없는 경우를 같은 오류로 표시합니다. 같은 실패의 반복 폴링은 내용 기반 dedupe 로 1회만 렌더합니다.
- **CLI HTTP 인증** (#841): `callToolViaHttp`가 `ADMIN_API_KEY`를 Bearer 헤더로 보내 CLI·훅의 인증 경로를 맞춥니다. `MCP_SERVER_PORT=0`을 보존해 실제 할당 포트로 서버를 검색할 수 있습니다.
- **misc repair export · injection 손상 필터 · MCP -32602 · hybrid 유사도** (#811): `memory:repair-triple-sentences`용 `@memento/core` export 스모크를 추가하고, `memory_injection` 후보의 손상 triple 문장(`hasBrokenTripleConjugation`)을 adaptive overfetch+조기 필터로 예산 고갈을 막습니다(`함합니다` #781 정책 유지). recall/remember 입력 검증은 `ToolInputValidationError` → JSON-RPC `-32602`로 매핑합니다(스키마 불변). 하이브리드 검색은 SQL이 `vector_distance`를 반환하고 유사도 변환은 `cosineDistanceToSimilarity`만 사용합니다. 진단 프로브는 `auto_set_anchor: false`를 문서화했습니다.
- **Semantic triple predicate 정규화 게이트** (#813): `TripleNormalizer`가 구·영문·재조립불가 predicate를 pass-through하지 않고 drop합니다(형태 (2) 폴백 차단). 수용분만 semantic/`kg_triple`에 남고, skip reason·카운터는 metadata/로그에만 기록됩니다(MCP recall/remember 스키마 불변). 전부 게이트 실패해도 remember·변환 primary 경로는 soft-success입니다. 운영 관측: `npm run memory:kg-triple-predicate-quality`(read-only JSON, `--sample-limit`≤20).
- **관계 추출기의 조용한 규칙 기반 폴백** (#819): `RelationExtractor`가 `LLMBasedRelationExtractor.isAvailable()`을 동기로 호출했는데, `preferredProvider`는 생성자의 비동기 초기화가 끝난 뒤에야 정해집니다. remember·`extract_relations` 모두 요청마다 추출기를 새로 만들기 때문에 이 판정은 항상 초기화 이전 상태를 봤고, LLM이 설정돼 있어도 관계 추출이 한 번도 시도되지 않았습니다. 초기화 완료를 기다린 뒤 판정하는 `isAvailableAsync()`를 추가하고 두 판정 지점을 그쪽으로 옮겼습니다. 규칙 기반 고신뢰 결과가 나오는 빠른 경로는 판정 자체를 하지 않으므로 대기가 붙지 않습니다.
- **로컬 프로바이더 자동 선택 시 판정 불일치** (#819): `isOllamaAvailable()`이 `preferredProvider === 'ollama'` 외에 `LLM_PROVIDER` 설정값까지 `ollama`이길 요구했습니다. 설정을 `auto`로 두고 클라우드 자격 증명 없이 로컬 프로바이더만 띄운 환경에서는 초기화가 ollama를 채택해도 설정값은 `auto`라 가용성 판정과 실행 경로가 어긋났습니다. `preferredProvider`는 연결 점검에 성공했을 때만 `ollama`가 되므로 설정값 조건을 제거했습니다.
- **Hybrid vector under-fill** (#789): hybrid vector fetch uses `threshold: 0` and keeps `HYBRID_VECTOR_THRESHOLD` 0.38 as the funnel diagnostic. When thresholded hits are fewer than `query.limit`, remaining raw prefetch (similarity desc, unique ids) fills the ranking pool before min-max. Prefetch multiplier stays 2. Ranking hash includes threshold, prefetch multiplier, and fill flag. Ranking weights.toml is unchanged.
- **memory_injection parity arm** (#790): production scorecard keeps `production_path: hybridSearchEngine.search`. A separate adapter arm calls `buildKnowledgeContextBundle` (same path as `memory_injection`), reconstructs selected IDs from serialized prompt content, and evaluates the proposed gate (Recall@10 ≥ 0.80, zero-hit < 20%, p95 < 1s).
- **Hybrid fusion relevance** (#788): `HybridResultRanker` keeps combiner `textScore * textWeight + vectorScore * vectorWeight` as the relevance feature instead of overwriting with `vectorScore || textScore`. Consolidation path and quality-report helpers use the same contract. Ranking weights.toml is unchanged.
- **FTS5 BM25 rank contract** (#787): text search SQL orders by `fts_rank ASC` (SQLite bm25 is lower-is-better, including negatives). `applyRanking` maps signed rank with `1/(1+exp(rank))` and treats `0` as the empty-query sentinel instead of requiring `ftsRank > 0`. Production scorecard reports `sql_candidate_recall` (`raw_text`) separately from `engine_topn_recall` (`text_topN`). Ranking weights and FTS AND/OR combinator are unchanged pending LoCoMo ablation.
- **Nightly MigrationRunner truthfulness** (#751): `vitest.config.ts` gates `**/migration-runner.integration.spec.ts` CI exclude on `VITEST_INCLUDE_MIGRATION_RUNNER=1` (default PR CI still excludes). Nightly sets the flag and fails the step when collected MigrationRunner tests == 0.
- **Recall nested `filters` wire + channel isolation** (#754): HTTP/client가 보내는 nested `filters`(tags/type 등)를 공유 `executeTool`에서 1회 top-level로 flatten한다(MCP top-level 필드 우선). 텍스트 검색 SQL·recall post-filter가 tags ⊇(AND)를 적용해 `crossChannelRecall=off` 채널 격리를 복원하고, assistant `channel-isolation` e2e unskip 및 `test:ci`에 `test/` 포함.
- **Ops scripts monorepo import paths** (#750): root-registered ops CLIs no longer import removed root `src/`; they use `@memento/core` public/workspace exports (plus minimal package exports for embedding/path/stopwords helpers and a thin `shared/ops/search-quality-cli-helpers` re-export). Unused legacy/archive scripts that still pointed at root `src/` were deleted. CI `test:ci:scripts` now includes parameterized CLI spawn smoke (not SQL-clone integration).
- **Production dependency audit + CI gate** (#756): wanted-only lockfile bumps (`@hono/node-server` 1.19.17, `hono` 4.13.2, `fast-uri` 3.1.5, `ip-address` 10.5.0, `protobufjs` 7.6.5) clear fixable production High/Moderate. `security-check.yml` runs `npm audit --omit=dev` via `scripts/check-production-audit-fixable.mjs` (fails on remaining fixable High/Moderate). Upstream-blocked ML transitives (`adm-zip`/`onnxruntime-node`/`sharp` via `@huggingface/transformers`) documented in `docs/reference/{ko,en}/security.md` — no force-override.
- **Architecture dependency boundaries + runtime cycles** (#749): `dependency-boundaries.spec.ts`가 domain→infra·shared→infra|server 신규 위반을 allowlist(+rationale)·frozen size로 CI 차단한다. `fts5-migration-status`는 `query-helpers`를 직접 사용해 database↔schema-init↔fts5 사이클을 끊고, batch-scheduler singleton 구현을 orchestrator로 옮겨 singleton↔orchestrator 재export 사이클을 제거한다.
- **npm pack server runtime closure** (#752): 루트 `dependencies`에 `express-rate-limit`·`helmet`·`umap-js`를 맞추고, registry에 없는 `@memento/agent-integration`을 `prepack`/`bundledDependencies`로 tarball에 번들한다. `verify-npm-pack-bundle`이 core뿐 아니라 agent-integration 경로·루트 deps 선언·empty-temp install resolve smoke까지 검증한다.
- **memory_embedding rebuild atomicity** (#755): `migrate.ts`의 create/copy/drop/rename(및 직전 vec trigger drop)을 better-sqlite3 `db.transaction` 한 단위로 묶어, copy 후 rename 전 실패 시 live 테이블·행이 롤백으로 보존된다. 성공·멱등 경로 회귀 유지.
- **Embedding metadata repair off hot path** (#753): `ensureMetadataDefaults` 테이블 전역 UPDATE를 create/search/stats에서 제거하고, 동일 SQL을 `migrate.ts`·`initializeDatabase` bootstrap에서 1회 실행한다. 신규 행 기본값과 `created_by='legacy'` 레거시 보정 의미를 유지한다.
- **Triple → semantic memory 임베딩 누락** (#710): `SemanticMemoryCrud.createSemanticMemory`가 관계 추출(triple)로 생성한 semantic memory에 대해 임베딩 생성을 fire-and-forget으로 트리거합니다(느린 provider가 memory 생성 응답을 지연시키지 않음, 실패해도 memory 생성은 차단하지 않음). `EmbeddingReindexService.backfillSemanticRelationEndpoints`는 `memory_relation`의 endpoint이면서 #713 vec 계약(`embedding_provider` + 예상 `dimensions` + `projection_type='native'`)을 만족하는 임베딩이 없는 기존 semantic memory를 제한된 개수(기본 200, 최대 1000)만큼 채워 넣습니다(non-native projection·차원 불일치 행만 있는 경우도 backfill 대상으로 판단). 신규 `POST /api/v1/maintenance/backfill-relation-endpoints` (+ `GET .../:jobId`)로 운영 중 backfill을 실행할 수 있습니다. n-hop 검색은 임베딩이 없는 relation 이웃도 1-hop 결과에 유지합니다(#708 회귀 테스트 추가).
- **sqlite-vec distance metric 계약** (#713): 모든 vec0 가상 테이블(`memory_item_vec` 및 제공자별 `tfidf`/`minilm`/`openai`/`gemini`/`mock`)을 `distance_metric=cosine`으로 생성합니다. 기존에는 metric 미명시로 sqlite-vec 기본값인 L2가 적용되어, `1 - distance`를 cosine similarity로 해석하는 결과 mapper와 slot threshold(0.8/0.6/0.4)가 어긋나 vector-only 검색이 threshold를 거의 통과하지 못했습니다. similarity는 `clamp(1 - cosine_distance, 0, 1)`로 고정되고(반대 방향 벡터는 0으로 clamp), 정의는 `vec-schema.ts`(`VEC_TABLES`) 단일 원본에서 `schema.sql`·`init-legacy-schema`·`migrate`·마이그레이션 041이 공유합니다. 기존 DB는 마이그레이션 **041 (`vec-cosine-metric`)** 이 vec 테이블을 재생성·재적재하고 insert/update/delete 트리거를 다시 만듭니다(mock 테이블 누락도 함께 수정).
- **performance alert log noise** (#697): warning severity `Performance alert generated`는 INFO로 내리고, DB 크기 기본 임계값을 500MB(`PERF_DATABASE_WARN_MB`)로 상향하며, resolve 후 `PERF_ALERT_REARM_MS`(기본 30분) 재무장 쿨다운으로 CPU/DB 플랩 WARN이 log-issue-monitor에 반복 승격되지 않게 합니다.
- **remember source agent id** (#696): `agent:<id>` URI와 bare 워크플로/에이전트 식별자(`paperclip-ceo-heartbeat` 등)를 허용·`agent:`로 정규화해 운영 WARN 노이즈를 제거합니다. personal-knowledge-agent 저장 `source`도 `agent:personal-knowledge-agent`로 통일합니다.

### Added

- **Memory Graph 「연결 없는 노드 숨기기」 토글** (#836, epic #835): `/graph`·대시보드 Graph 탭에서 현재 화면의 엣지 기준 degree=0 노드를 숨기고 `N개 숨김` 을 표시합니다. **기본값 off** — 고립 기억 발견(#126) 용도를 유지합니다. 클라이언트 전용이며 `GET /admin/graph` 요청·응답은 변경 없습니다. 판정 기준은 **View orphan**(현재 응답 엣지에서 degree=0)이라 DB 에 관계가 있어도 상대 노드가 limit 밖이면 숨겨집니다 — DB orphan 기준 필터는 Phase 2(#837).
- **Opt-in stdio HTTP 사이드카** (#841): `MEMENTO_HTTP_SIDECAR=1`로 stdio가 만든 core를 공유하는 HTTP 서버를 기동합니다. 기존 서버 검색·단일 기동 lock·포트 충돌 격리·소유한 HTTP 리소스 종료를 지원하며 기본값은 꺼짐입니다. 설정 및 운영 방식은 `docs/agents/commands.md`를 참고하세요.
- **Backup backlog cleanup operator docs** (#065): `db:backup:cleanup` preview와 `db:backup:cleanup -- --apply` 사용법을 Docker/agent/script 문서에 추가했습니다. Apply 전 MCP 서버·restore·다른 cleanup/backup 작업 중지, 절대 `DB_PATH` 사용(`~` 미확장), preview 기본값, operator 백업 최근 10개 상한(초과분은 `surplus-operator` 로 삭제, #1043), 오류/cleanup report의 경로 비노출 계약을 명시했습니다. 재현 원인은 migration main-file copy, operator validation 전 sidecar cleanup, production에서 호출되지 않던 넓은 `mtime` cleanup helper였습니다.
- **Production recall funnel + ranking hash** (#786): production adapter records per-query stages `raw_text → text_topN → raw_vector → thresholded_vector → union → final_top10` with gold any/all/fraction. Scorecard `ranking_version` is `ranking-sha256:…`; reproduction includes clean git SHA, weights-path override, eligible/excluded query ID hashes. Ranking algorithm unchanged in this slice.
- **remember write-path near-duplicate** (#730): `remember`가 INSERT 직전에 동일 `type`·`owner_id`·`project_id` 스코프에서 벡터 유사 후보를 검색합니다. 기본 `MEMENTO_REMEMBER_DEDUP_MODE=warn`은 저장 성공 + `similarity_warning`(candidates·`suggestion: incremental`). `strict`는 거절, `update_mode=incremental`은 working/episodic/semantic top 후보 UPDATE. env: `MEMENTO_REMEMBER_DEDUP_THRESHOLD`(기본 0.85).
- **Production agent-memory recall benchmark** (#737): synthetic reciprocal-rank fusion baseline is now `rrf_sim`; opt-in `npm run quality:agent-memory:production` seeds a disposable fixture-ID-preserving database and runs production `HybridSearchEngine.search` (same engine as RecallTool / memory_injection) with TF-IDF embeddings. The `memento_prod` scorecard records dataset revision/hash, ranking profile, provider, retrieval metrics, p95 budget, abstentions, failed queries, and a non-degradation gate against `fts_only`.
- **MCP transport parity spec** (#681): `runtime-transport-parity.spec.ts` — stdio·HTTP·WebSocket `tools/call`이 동일한 `ToolResult`를 반환하는지 검증.
- **Tech-debt epic #680** spec kit: `specs/049-tech-debt-680-epic/` — 2026-07-10 감사 추적 (#681–#692).
- **CI search-quality PR gate** (#665): `.github/workflows/ci.yml`에 `test-search-quality` job 추가 — `npm run test:vector-search-quality:ci`로 랭킹·벡터 검색 benchmark 회귀를 PR에서 차단.
- **Weekly nightly tests** (#665): `.github/workflows/nightly-tests.yml` — `SKIP_DB_TESTS=false`, `SKIP_INTEGRATION_TESTS=false`로 search-quality 전체 env 및 integration subset( migration-runner, lock-scenarios, memory-embedding ) 실행.
- **CI exclude inventory** (#665): `docs/reference/ko/ci-test-timeout-guide.md`에 Vitest CI exclude 패턴 표·만료 정책(2026-09-01) 문서화.
- **HTTP scoped API tokens (#662)**: `MEMENTO_API_TOKENS` JSON env로 `tools:invoke` / `admin:destructive` 스코프 분리. Legacy `ADMIN_API_KEY`는 synthetic `legacy-admin` 토큰으로 양쪽 스코프 유지(deprecation warn once). tools-only 토큰은 `/api/v1/quality/*` 403.
- **HTTP programmatic 감사 JSONL + rate limit** (#663): `/tools`, `/api/v1/agent`, `/api/v1/quality`, 보호 MCP HTTP 경로에 `{ ts, key_id, route, tool, owner_id, agent_id, latency_ms, status }` audit 미들웨어(best-effort). `/tools`·`/admin` bucket별 rate limit(429 + `Retry-After`). #660 hash-chained audit과 필드 계약 정렬.
- **HTTP owner scope enforcement** (#664): `MEMENTO_OWNER_SCOPE_MODE`(`strict`|`warn`|`off`, HTTP 기본 `strict`), `MEMENTO_HTTP_DEFAULT_AGENT_ID`, `X-Memento-Agent-Id` 헤더 → `ToolContext.agentId`. strict 모드에서 `/tools/recall`·`/tools/memory_injection`은 `owner_id` 미지정 시 에이전트 ID로 자동 필터; 식별자 없으면 400. 레거시 NULL 데이터는 `warn`/`off`로 opt-out.

### Changed

- **MCP HTTP/WebSocket tools/call** (#681): `message-processor`·`http-server-websocket`이 stdio와 동일하게 raw `ToolResult` 반환 (content JSON 래핑 제거).
- **Mechanical module splits** (#680): `llm-client-initializer`, `search-ranking`, `batch-scheduler`, `reflexion-worker`, `memento-client`, `embedding-migration-service`, `database` utils, `relation-quality-validator`, `vector-search-quality-metrics` — orchestrator ≤500줄, 동작 변경 없음.
- **Minor dependency updates** (#690): vitest, @typescript-eslint, @google/genai 등 wanted 범위 패치.
- **VectorSearchRepository.hybridSearch**: `project_id` / `owner_id` 스코프가 vector·text CTE SQL에 반영되어 `search()`와 동작이 정렬됩니다. 텍스트 하이브리드 UNION의 `last_accessed`·ORDER BY SQL 오류도 함께 수정합니다 (#387).
- **하이브리드·텍스트·벡터 검색**: `MemorySearchFilters`의 `project_id` / `owner_id`가 FTS·VEC SQL 및 임베딩 유사도(`searchBySimilarity`) fallback까지 전달되어, DB 단계에서 스코프가 적용됩니다. `memory_injection` / `buildKnowledgeContextBundle` 경로에서 좁은 스코프일 때 후보 부족을 줄이기 위해 검색 `limit` 배수를 키웁니다 (#232, PR #386 후속).

### Removed

- **[BREAKING] MCP `type` 파라미터 기본 필수화** (#636): `MEMENTO_TYPE_PARAM_MODE` 기본값이 `warn`에서 `error`로 변경됩니다. `remember` / `recall` 호출 시 `type`을 생략하면 거절됩니다. 레거시 클라이언트는 `MEMENTO_TYPE_PARAM_MODE=warn` 또는 `deprecate`로 완화할 수 있습니다.
- **[BREAKING] Deprecated repository compatibility shims 제거** (#617): 다음 re-export shim 파일들이 삭제됩니다. 직접 구현체 또는 인터페이스로 교체하세요.
  - `feedback-repository.ts` → `FeedbackRepositorySQLite` (impl), `sigmoidNormalizedNet`은 `feedback-repository.interface.ts`로 이동
  - `core-memory-repository.ts` → `core-memory-repository.interface.ts` 직접 import
  - `kg-triple-repository.ts` → `KgTripleRepositorySqlite` (impl)
  - `knowledge-vault-repository.ts` → `KnowledgeVaultRepositorySqlite` (impl)
  - `process-attribute-repository.ts` → `ProcessAttributeRepositorySqlite` (impl)
  - `embedding-service.ts` → `MemoryEmbeddingService` / `EmbeddingManager`
- **`AnchorManager.getSearchService()` / `.getCacheService()` 제거** (#617): 하위 호환 wrapper 메서드 삭제. `searchService` / `cacheService` 직접 주입 패턴 사용.
- **`PerformanceMonitor.getMemoryMetrics().heapUsagePercent` 필드 제거** (#617): `heapShareOfBudgetPercent` 사용.
- **`ReflexionWorker.removeOldestQueuedEvent()` 제거** (#617): `AsyncTaskQueue`가 자동 처리하는 no-op private 메서드.

### Documentation
- 루트 SSOT 문서(README, README.en, CONTRIBUTING)의 디렉터리·테스트 경로 설명을 현재 npm workspaces 트리에 맞게 정리 (#359).
- [1.0.0] 절의 디렉터리 트리는 당시 레이아웃의 역사적 스냅샷임을 명시 (#359).
- 패키지·앱 README 9경로: 루트 스크립트·실제 디렉터리 트리·내부 링크 정합성 정리 (#361).
- `docs/guides/ko/legacy-scripts-migration-guide.md`: 루트 `src/` 가정이 들어갈 수 있는 TS import 예시를 제거하고 CLI 실행 예시로 정리 (#362).
- `docs/guides/ko` 소형 가이드 8개(`type-param-rollout`, `recall-performance-tuning`, `multi-agent-usage`, `environment-variable-governance`, `obsidian-cli-setup`, `mcp-server-instructions`, `memento-cli-for-ai`, `sdd-workflow`): #362 기준 경로·명령 점검 — 추가 수정 없음.
- `docs/guides/ko/developer-guide.md`: 루트 `src/`·구 테스트 경로를 workspaces 기준 경로로 정리하고, ESLint 예시·실행 명령을 현재 스크립트에 맞게 조정 (#362).
- `docs/guides/ko/user-manual.md`: Docker Compose 파일명·기본 HTTP 포트(9001) 안내를 현재 스택에 맞게 조정 (#362).
- `docs/guides/ko/embedding-service-guide.md`: 예제 import 경로를 `packages/memento-core/src/domains/embedding/services/`로 정리하고, 상대 경로 가정(cwd)을 명시 (#362).

### Fixed
- **Triple extraction Gemini 503 재시도 WARN 노이즈 완화** (#551): 일시 용량 오류(503/502/429/high demand) 재시도 로그를 DEBUG로 내리고, primary provider 실패 시 대체 provider 폴백을 시도합니다.
- **[회귀] stdio MCP 서버가 1.25.0에서 시작되지 않는 버그 수정** (#302): `capabilities`에 `logging: {}` 누락 + `SetLevelRequestSchema` 핸들러 수동 등록이 결합되어 MCP SDK가 예외를 throw, `process.exit(1)`으로 프로세스가 종료되던 문제. `logging: {}` capability 추가 및 중복 핸들러 제거로 수정 (SDK가 자동 처리).
- 잘못 추적되던 `.claude/worktrees/*` gitlink 제거: `actions/checkout` Post 단계의 `git submodule foreach`가 exit 128로 경고 나던 문제 방지
- CLI(`memento remember` 등)가 HTTP/stdio MCP 서버와 동시에 실행될 때 발생하던 WAL 체크포인트 충돌 및 DB 손상 버그 수정 (#160)

### Changed
- **`PerformanceMonitor.getMemoryMetrics()`** (#287, PR #307): `usagePercent` / `rssUsagePercent`는 **RSS ÷ 메모리 예산 바이트**(`process.constrainedMemory()`가 유한·양수면 우선, 아니면 `os.totalmem()`)로 계산되어 `collectMetrics` 메모리 알림과 동일 축이다. 예전 구현의 1GB 고정 분모·heap 기반 `usagePercent` 의미와 **호환되지 않는다**. `heapShareOfBudgetPercent`(및 하위 호환 필드 `heapUsagePercent`)는 **heapUsed ÷ 동일 예산**이며, **V8 `heapUsed / heapTotal` 힙 충전률과는 다르다**. 컨테이너·cgroup 환경에서 호스트 RAM만 분모로 쓸 때 RSS 압력이 과소평가되던 문제를 완화한다.

- GitHub Actions 런타임 및 저장소 `engines` 기준 Node.js **24**로 상향; 워크플로 액션 메이저 갱신 (#211)
- `sqlite-vec` **0.1.9**로 상향: `sqlite-vec-linux-arm64@0.1.6` 미배포로 인한 `npm ci` 실패(Node 24/npm 엄격 검증) 방지 (#212)
- CLI가 DB를 직접 열지 않고 실행 중인 서버의 HTTP 관리 포트로 요청을 위임하도록 아키텍처 전환
- stdio MCP 서버가 CLI 통신을 위한 localhost-only HTTP 관리 포트를 함께 기동
- `--db-path`, `--env-file` CLI 옵션 deprecated (무시됨)

### Added

- Docker instability 분석을 위한 runtime diagnostics 모드 추가: `/app/logs/diagnostics` JSONL 로그, background service feature flags, Docker 외부 관측 스크립트(`scripts/collect-docker-diagnostics.sh`) 및 운영 가이드 포함

### 보안 강화 (011-docker-security-hardening) — Breaking Changes

#### BREAKING: Admin API 인증 동작 변경 (US2)

- **이전 동작**: `ADMIN_API_KEY` 미설정 시 모든 Admin/API/Quality 엔드포인트에 인증 없이 접근 가능 (fail-open)
- **새로운 동작**: `ADMIN_API_KEY` 미설정(absent/empty/whitespace) 시 모든 Admin/API/Quality 엔드포인트에서 401 반환 (fail-closed)
- **마이그레이션**: Admin 엔드포인트(`/admin/*`, `/api/*`, `/api/v1/quality/*`)를 사용하는 경우 반드시 `ADMIN_API_KEY` 환경변수를 설정해야 합니다.
  ```bash
  export ADMIN_API_KEY="your-secure-key"
  ```

#### BREAKING: Docker Compose 기본 설정에서 보안 우회 플래그 제거 (US1)

- **이전 동작**: `docker-compose.base.yml`에 `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN: "true"` 하드코딩 — 모든 Docker 환경에서 서버 시작 보안 체크 자동 우회
- **새로운 동작**: 해당 하드코딩 제거. 기본값은 `false` (코드 레벨).
- **`MEMENTO_ALLOW_INSECURE_HTTP_ADMIN`의 정확한 역할**:
  - 이 플래그는 **서버 시작(binding) 보안 체크**만 제어합니다.
  - `ADMIN_API_KEY`가 미설정된 상태에서 non-loopback 주소로 바인딩하려 할 때 서버 시작이 거부되는 것을 우회합니다.
  - **Admin/API/Quality 엔드포인트(`/admin/*`, `/api/*`)의 인증 동작에는 영향을 주지 않습니다.**
  - Admin 엔드포인트는 이 플래그 설정 여부와 무관하게 항상 `ADMIN_API_KEY`가 필요합니다 (fail-closed).
  - `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN=true`이더라도 `ADMIN_API_KEY`를 설정하지 않으면 Admin 엔드포인트는 항상 401을 반환합니다.
- **마이그레이션**: 내부 네트워크 환경에서 `ADMIN_API_KEY` 없이 non-loopback 바인딩이 필요한 경우에만 uncommitted `docker-compose.override.yml`에서 설정:
  ```yaml
  services:
    memento-mcp-server:
      environment:
        MEMENTO_ALLOW_INSECURE_HTTP_ADMIN: "true"
  ```
  단, 이 경우에도 Admin API에 접근하려면 `ADMIN_API_KEY`를 별도로 설정해야 합니다.

#### Non-root Docker 컨테이너 실행 (US3)

- `docker-compose.yml`에서 `user: root` 오버라이드 제거
- 컨테이너는 이제 Dockerfile에 정의된 `memento` 사용자(UID 1001)로 실행됩니다.

#### HTTP 보안 헤더 추가 (US4)

- `helmet.js v8+`를 Express 미들웨어로 등록하여 모든 HTTP 응답에 OWASP 최소 보안 헤더 추가:
  - `X-Frame-Options: DENY`
  - `X-Content-Type-Options: nosniff`
  - `Content-Security-Policy` (D3.js CDN `d3js.org` 허용)
  - `Referrer-Policy: no-referrer`
- `static/graph.html` 인라인 스크립트 → `static/js/graph.js` 외부 파일로 추출 (CSP `'unsafe-inline'` 불필요)

#### Known Limitation: 브라우저 대시보드 (`/dashboard`, `/graph`)

`ADMIN_API_KEY`를 설정한 경우, 브라우저 대시보드가 호출하는 API(`/admin/graph`, `/api/anchors/map`)가 인증 헤더 없이 fetch하므로 401 응답을 받아 그래프/앵커맵이 표시되지 않습니다.

- **영향 범위**: `ADMIN_API_KEY` 설정 환경에서 대시보드 UI 사용 시
- **회피 방법**: `ADMIN_API_KEY`를 설정하지 않은 로컬 개발 환경에서는 정상 동작
- **추적**: 브라우저 대시보드용 세션 인증 지원은 별도 이슈로 추적 예정

### 추가됨
- **Issue #57 Phase 2 — Procedural Memory 확장**
  - **독립 remember_procedure 툴**: 절차적 기억 전용 MCP 툴 `remember_procedure` 추가 (검증·로깅·스키마 분리).
  - **성능 최적화 (B)**: procedural 버전 조회용 복합 인덱스(014), recall 선택 프로파일링(`MEMENTO_RECALL_PROFILE=1`), `docs/recall-performance-tuning.md` 가이드.
  - **다중 에이전트 (D)**: `memory_item.owner_id` 및 마이그레이션(015), `ToolContext.agentId`, remember/remember_procedure·recall에서 `owner_id` 저장·필터 지원, `docs/multi-agent-usage.md` 가이드.
- **앵커 시스템**: 중요한 기억을 앵커로 설정하여 컨텍스트 관리
  - `set_anchor`, `get_anchor`, `search_local`, `clear_anchor`, `restore_anchors` MCP Tools 추가
  - 앵커 주변 국소 검색 기능
  - 관계 그래프 기반 이웃 기억 탐색
- **메타 메모리 통계 시스템**: 기억 검색 성공률, 신뢰도 점수 등 통계 수집 및 조회
  - `get_meta_memory_stats` MCP Tool 추가
  - 검색 성공/실패 추적
  - 평균 신뢰도 점수 계산
- **관계 그래프 엔진**: 기억 간 의미적 관계 자동 추출 및 관리
  - Triple 추출 시스템
  - 관계 타입 분류 (SIMILAR_TO, RELATED_TO, VERSION_OF 등)
  - 관계 시각화 및 탐색
- **통합 점수 시스템 (Consolidation Score)**: 검색 품질 향상을 위한 통합 점수 계산
- **Reflexion 시스템**: 작업 성공/실패에 따른 절차적 기억 자동 업데이트
- **AriGraph Pipeline**: Episodic Memory를 Semantic Memory로 자동 변환
  - `convert_episodic_to_semantic` MCP Tool 추가
- **임베딩 마이그레이션**: 임베딩 제공자 간 마이그레이션 지원
  - `migrate_embeddings` MCP Tool 추가
- **배치 스케줄러**: 주기적 배치 작업 실행 (망각 정책, 통합 점수 계산 등)
- **품질 보증 시스템**: 검색 품질 측정 및 개선
- **벡터 검색 엔진**: sqlite-vec 기반 고성능 벡터 검색
- **다중 임베딩 제공자**: TF-IDF, MiniLM, OpenAI, Gemini 지원
- **성능 모니터링 및 알림**: 실시간 성능 모니터링 및 임계값 기반 알림
- **에러 로깅 시스템**: 구조화된 에러 로깅 및 통계 수집
- **문서화**: Cursor MCP 설정 가이드, 플랫폼별 실행 가이드, Node.js 버전 호환성 가이드 등

### 수정됨
- **프로젝트 구조**: domains/, infrastructure/ 디렉토리 구조로 리팩토링
- **sqlite-vss → sqlite-vec**: 더 안정적인 벡터 검색 라이브러리로 마이그레이션
- **MCP Tools**: 5개 → 15개로 확장
- **http-server.ts**: shebang 추가로 bin 파일로 직접 실행 가능
- **package.json**: bin 필드 최적화 및 의존성 정리
- **INSTALL.md**: 플랫폼별 실행 방법 및 npm exec 문제 해결 가이드 추가
- **README.md**: Cursor MCP 설정 링크 추가

### 개선됨
- **npm 패키지 구조**: npx 실행 시 안정성 향상
  - file: 프로토콜 의존성 제거로 npm 레지스트리 호환성 확보
  - `Cannot destructure property 'package' of 'node.target' as it is null` 오류 해결
- **문서화**: 플랫폼별 차이점 및 문제 해결 가이드 상세화
- **주석 스타일 개선**: WHAT 스타일에서 WHY 스타일로 전환
  - 모든 주석을 "무엇을 하는지" 설명에서 "왜 이런 코드가 필요한지" 설명으로 변경
  - "...하기 위해"로 끝나는 불완전한 문장을 완전한 문장으로 수정
  - 코드 작성 이유와 배경을 명확히 설명하여 가독성과 유지보수성 향상
  - 주요 변경 파일: `algorithms/`, `services/` 디렉토리의 모든 구현 파일

### 계획된 기능
- M2 팀 협업 기능 구현
- PostgreSQL 마이그레이션
- JWT 인증 시스템
- 고가용성 구성

## [1.5.0] - 2025-10-03

### 추가됨
- **sqlite-vec 마이그레이션**: sqlite-vss에서 더 안정적인 sqlite-vec로 전환
- **MCP 도구 스키마 수정**: memory_injection 도구의 inputSchema를 JSON Schema 형식으로 수정

### 수정됨
- **Feedback Event 스키마**: pin, unpin, forget 도구의 이벤트 로깅을 데이터베이스 제약조건에 맞게 수정
- **벡터 검색 엔진**: sqlite-vec 기반으로 완전히 재구현
- **Docker 설정**: Debian 기반 이미지로 변경하여 sqlite-vec 호환성 확보

### 해결됨
- **MCP 도구 인식 문제**: 모든 6개 도구가 정상적으로 인식되도록 수정
- **데이터베이스 제약조건 오류**: feedback_event 테이블의 CHECK 제약조건 위반 문제 해결
- **Docker 빌드 오류**: sqlite-vec 설치 및 설정 문제 해결

### 변경사항
- 프로젝트 초기 설정
- Cursor Rules 생성
- 문서 구조 정립

## [1.0.0] - 2025-09-22

### 추가됨

#### 🎯 프로젝트 초기 설정
- TypeScript 5.3.0 기반 MCP 서버 프로젝트 구조 생성
- ESLint, Vitest 테스트 프레임워크 설정
- tsx 개발 도구 통합
- .gitignore 파일 생성 (Node.js, TypeScript, MCP 특화)

#### 📚 문서화 시스템
- **설계 문서**:
  - `docs/Memento-Goals.md` - 프로젝트 목표 및 시스템 설계
  - `docs/Memento-M1-DetailSpecs.md` - M1 단계 상세 설계
  - `docs/Memento-Milestones.md` - 마일스톤별 아키텍처 계획
  - `docs/Search-Ranking-Memory-Decay-Formulas.md` - 검색 랭킹 및 망각 수식
- **프로젝트 문서**:
  - `README.md` - 프로젝트 개요, 설치, 사용법, 아키텍처
  - `CHANGELOG.md` - 버전별 변경사항 추적

#### 🛠️ 개발 도구 및 규칙
- **Cursor Rules** (`.cursor/rules/`):
  - `memento-project-overview.mdc` - 프로젝트 전체 개요 (항상 적용)
  - `mcp-server-development.mdc` - MCP 서버 개발 규칙 (TypeScript/JavaScript)
  - `mcp-client-development.mdc` - MCP 클라이언트 개발 규칙 (TypeScript/JavaScript)
  - `database-schema.mdc` - 데이터베이스 스키마 규칙 (SQL/TypeScript)
  - `memory-algorithms.mdc` - 기억 알고리즘 구현 규칙 (TypeScript/JavaScript)
  - `project-structure.mdc` - 프로젝트 구조 및 파일 명명 규칙 (실제 구조 반영)
  - `testing.mdc` - 테스트 작성 및 실행 규칙
  - `deployment.mdc` - 배포 및 컨테이너화 규칙
  - `implementation.mdc` - 실제 구현된 기능들에 대한 개발 규칙 (신규)

#### 🏗️ 아키텍처 설계
- **4단계 마일스톤 계획**:
  - M1: 개인용 SQLite 기반 MVP (로컬 실행)
  - M2: 팀 협업 SQLite 서버 모드 (Docker, API Key)
  - M3: 조직용 PostgreSQL + pgvector (Docker Compose, JWT)
  - M4: 엔터프라이즈 고가용성 구성 (Kubernetes, RBAC + SSO)
- **시스템 아키텍처**: Mermaid 다이어그램으로 시각화
- **프로젝트 구조**: 모듈화된 디렉토리 구조 설계

#### 🧠 기억 모델 설계
- **작업기억 (Working Memory)**: 현재 처리 중인 정보 (48시간 유지)
- **일화기억 (Episodic Memory)**: 사건과 경험 (90일 유지)
- **의미기억 (Semantic Memory)**: 지식과 사실 (무기한)
- **절차기억 (Procedural Memory)**: 방법과 절차 (무기한)

#### 🔍 검색 시스템 설계
- **2단계 검색 파이프라인**: ANN (벡터) + BM25 (키워드)
- **복합 랭킹 공식**: S = α×relevance + β×recency + γ×importance + δ×usage - ε×duplication_penalty
- **MMR 다양성 제어**: 중복 제거 및 결과 다양성 확보
- **배치 정규화**: 성능 최적화 및 안정성 향상

#### 🧹 망각 시스템 설계
- **TTL 기반 자동 삭제 정책**: 타입별 수명 관리
- **간격 반복 알고리즘**: 중요도 기반 주기적 리뷰
- **수면 통합 배치 작업**: 야간 기억 통합 및 요약

#### 🚀 실제 구현 완료 (M1 MVP)
- **MCP 서버 구현** (`src/server/index.ts` - 521줄):
  - remember, recall, forget, pin/unpin Tools 구현
  - Zod 스키마 기반 입력 검증
  - 구조화된 에러 처리 및 로깅
  - MCP 프로토콜 완전 준수
  - 하이브리드 검색 엔진 통합
  - 임베딩 서비스 통합

- **검색 엔진 구현** (`src/algorithms/search-engine.ts` - 233줄):
  - FTS5 텍스트 검색 통합
  - 검색 랭킹 알고리즘 구현
  - 고급 필터링 시스템 (타입, 태그, 시간, 고정 여부)
  - 성능 최적화된 인덱스 활용

- **하이브리드 검색 엔진 구현** (`src/algorithms/hybrid-search-engine.ts` - 200줄):
  - FTS5 텍스트 검색 + 벡터 검색 결합
  - 가중치 조정 시스템 (벡터 60%, 텍스트 40%)
  - 하이브리드 점수 계산 및 정규화
  - 고성능 하이브리드 검색 결과 제공

- **데이터베이스 시스템** (`src/database/init.ts` - 102줄):
  - SQLite 데이터베이스 초기화
  - 완전한 스키마 생성 (7개 테이블)
  - FTS5 및 일반 인덱스 설정
  - 안전한 연결 관리

- **임베딩 서비스 구현** (`src/services/embedding-service.ts` - 196줄):
  - OpenAI API 연동 (`text-embedding-3-small` 모델)
  - 텍스트를 1536차원 벡터로 변환
  - 코사인 유사도 기반 검색
  - 에러 처리 및 재시도 로직

- **메모리 임베딩 서비스 구현** (`src/services/memory-embedding-service.ts` - 237줄):
  - 메모리와 임베딩을 데이터베이스에 저장
  - 벡터 검색 및 유사도 계산
  - 자동 임베딩 생성 및 관리
  - 성능 최적화된 벡터 검색

- **클라이언트 구현** (`src/client/index.ts`):
  - MCP 프로토콜 기반 클라이언트
  - 서버 연결 및 통신 관리
  - 에러 처리 및 재시도 로직

- **망각 시스템 구현** (`src/algorithms/forgetting-algorithm.ts` - 244줄):
  - Memento-Goals.md의 망각 공식 구현
  - 최근성, 사용성, 중복 비율, 중요도, 고정 여부를 종합한 망각 점수 계산
  - U1-U5 계수를 사용한 가중치 시스템
  - 망각 결정 로직 및 특징 계산 함수

- **간격 반복 알고리즘 구현** (`src/algorithms/spaced-repetition.ts` - 239줄):
  - 중요도와 사용성 기반 리뷰 간격 계산
  - 시간 경과에 따른 리콜 확률 계산
  - 피드백에 따른 동적 간격 조정
  - 간격 반복 스케줄링 시스템

- **망각 정책 서비스 구현** (`src/services/forgetting-policy-service.ts` - 335줄):
  - 망각 알고리즘과 간격 반복 통합
  - TTL 기반 정책 (타입별 수명 관리)
  - 소프트/하드 삭제 단계적 정책
  - 배치 처리 및 메모리 관리

- **HTTP 서버 구현** (`src/server/http-server.ts` - 551줄):
  - WebSocket 지원 실시간 통신 서버
  - CORS 설정으로 웹 클라이언트 지원
  - MCP 프로토콜과의 콘솔 로그 충돌 해결
  - Express + WebSocket 통합 아키텍처

- **성능 최적화 시스템** (1,608줄):
  - **비동기 처리 최적화** (`src/services/async-optimizer.ts` - 447줄):
    - 워커 풀 관리 및 병렬 처리
    - 우선순위 기반 작업 큐 시스템
    - 배치 처리 및 재시도 로직
    - 성능 최적화된 비동기 작업 처리
  - **캐시 서비스** (`src/services/cache-service.ts` - 352줄):
    - LRU 캐시 구현 및 TTL 관리
    - 검색 결과 캐싱 및 임베딩 캐싱
    - 캐시 통계 수집 및 성능 모니터링
    - 메모리 효율적인 캐시 관리
  - **데이터베이스 최적화** (`src/services/database-optimizer.ts` - 442줄):
    - 자동 인덱스 추천 및 생성
    - 쿼리 성능 분석 및 최적화
    - 데이터베이스 성능 튜닝
    - 통계 수집 및 성능 개선
  - **성능 모니터링** (`src/services/performance-monitor.ts` - 367줄):
    - 실시간 메트릭 수집 및 분석
    - 임계값 모니터링 및 알림
    - 성능 리포트 생성 및 트렌드 분석
    - 시스템 상태 모니터링
  - **경량 하이브리드 임베딩** (`src/services/lightweight-embedding-service.ts` - 321줄):
    - **Fallback 솔루션**: OpenAI API가 없을 때 사용하는 대체 임베딩 서비스
    - **TF-IDF + 키워드 매칭**: 512차원 고정 벡터 생성
    - **다국어 지원**: 한국어/영어 불용어 제거 및 텍스트 전처리
    - **코사인 유사도**: 벡터 간 유사도 계산을 통한 검색
    - **투명한 인터페이스**: 기존 임베딩 API와 동일한 인터페이스 제공

- **테스트 시스템** (1,290줄):
  - `test-client.ts` (152줄): 클라이언트 통합 테스트
  - `test-search.ts` (152줄): 검색 기능 상세 테스트
  - `test-embedding.ts` (154줄): 임베딩 기능 테스트
  - `test-forgetting.ts` (163줄): 망각 정책 테스트
  - `test-performance-monitoring.ts` (172줄): 성능 모니터링 기능 테스트
  - `test/performance-benchmark.ts` (497줄): 종합 성능 벤치마크 테스트
  - Vitest 설정 및 모던 테스트 환경

- **빌드 시스템**:
  - TypeScript 컴파일 및 소스맵 생성
  - 에셋 복사 자동화 (schema.sql)
  - 개발/프로덕션 환경 분리

### 기술 스택

#### 핵심 기술
- **언어**: TypeScript 5.3.0
- **런타임**: Node.js 20.10.0+
- **프레임워크**: MCP SDK 0.5.0 (Model Context Protocol)

#### 데이터베이스
- **M1 (구현 완료)**: SQLite 5.1.6 + FTS5 + 완전한 스키마
- **M3+ (계획)**: PostgreSQL + pgvector + tsvector

#### 개발 도구
- **테스트**: Vitest 1.0.0 (구현 완료)
- **린팅**: ESLint 8.54.0, @typescript-eslint
- **빌드**: TypeScript 5.3.0, tsx 4.6.0
- **컨테이너**: Docker, Docker Compose

#### 배포 및 운영
- **M2**: Docker 단일 컨테이너
- **M3**: Docker Compose (서버 + DB)
- **M4**: Kubernetes, Helm Charts

### 프로젝트 구조

> **역사적 스냅샷**: 아래 트리는 **[1.0.0] (2025-09-22)** 시점 단일 패키지 레이아웃이다. **현재** 저장소는 npm workspaces(`packages/memento-core`, `packages/memento-server`, `packages/memento-client`, `apps/*`) 구조이며, 최신 경로는 [AGENTS.md](AGENTS.md)를 따른다.

```
memento/
├── src/                    # 소스 코드
│   ├── algorithms/        # 검색 및 망각 알고리즘
│   │   ├── search-engine.ts        # 검색 엔진 (233줄)
│   │   ├── hybrid-search-engine.ts # 하이브리드 검색 엔진 (200줄)
│   │   ├── search-ranking.ts       # 검색 랭킹 알고리즘
│   │   ├── forgetting-algorithm.ts # 망각 알고리즘 (244줄)
│   │   └── spaced-repetition.ts    # 간격 반복 알고리즘 (239줄)
│   ├── client/            # MCP 클라이언트
│   │   └── index.ts       # 클라이언트 구현
│   ├── config/            # 설정 관리
│   │   └── index.ts       # 설정 파일
│   ├── database/          # 데이터베이스 관련
│   │   ├── init.ts        # 데이터베이스 초기화 (102줄)
│   │   └── schema.sql     # SQLite 스키마
│   ├── server/            # MCP 서버
│   │   ├── index.ts       # 서버 메인 (521줄)
│   │   └── http-server.ts # HTTP/WebSocket 서버 (551줄)
│   ├── types/             # TypeScript 타입 정의
│   │   └── index.ts       # 공통 타입 정의
│   ├── utils/             # 유틸리티 함수
│   │   └── database.ts    # 데이터베이스 유틸리티
│   ├── services/          # 서비스 레이어 (신규)
│   │   ├── embedding-service.ts        # OpenAI 임베딩 서비스 (196줄)
│   │   ├── memory-embedding-service.ts # 메모리 임베딩 서비스 (237줄)
│   │   ├── forgetting-policy-service.ts # 망각 정책 서비스 (335줄)
│   │   ├── async-optimizer.ts          # 비동기 처리 최적화 (447줄)
│   │   ├── cache-service.ts            # 캐시 서비스 (352줄)
│   │   ├── database-optimizer.ts       # 데이터베이스 최적화 (442줄)
│   │   └── performance-monitor.ts      # 성능 모니터링 (367줄)
│   ├── test/              # 테스트 디렉토리 (신규)
│   │   └── performance-benchmark.ts # 성능 벤치마크 (497줄)
│   ├── test-client.ts     # 클라이언트 테스트 (152줄)
│   ├── test-search.ts     # 검색 테스트 (152줄)
│   ├── test-embedding.ts  # 임베딩 테스트 (154줄)
│   ├── test-forgetting.ts # 망각 정책 테스트 (163줄)
│   └── test-performance-monitoring.ts # 성능 모니터링 테스트 (172줄)
├── dist/                  # 빌드 결과물
├── data/                  # 데이터 파일
│   ├── memory.db         # SQLite 데이터베이스
│   ├── memory.db-shm     # SQLite 공유 메모리
│   └── memory.db-wal     # SQLite WAL 파일
├── docs/                 # 문서
├── .cursor/rules/        # Cursor 개발 규칙 (12개)
├── package.json          # 프로젝트 설정
├── tsconfig.json         # TypeScript 설정
├── vitest.config.ts      # Vitest 설정
└── env.example           # 환경 변수 예시
```

### 문서화

#### 사용자 문서
- README.md - 프로젝트 개요, 설치, 사용법
- 설치 및 설정 가이드 (계획됨)
- 사용자 매뉴얼 (계획됨)
- API 참조 (계획됨)

#### 개발자 문서
- 개발 환경 설정 가이드 (계획됨)
- 아키텍처 문서 (계획됨)
- 기여 가이드 (계획됨)
- 테스트 가이드 (계획됨)

#### 기술 문서
- 프로젝트 목표 및 설계 문서
- 마일스톤별 아키텍처 계획
- 검색 랭킹 및 망각 수식

## [0.2.0] - 계획됨

### 계획된 기능
- 🚀 **M1 MVP 구현**
  - MCP 서버 기본 구조 구현
  - SQLite 데이터베이스 스키마 생성
  - 기본 Tools 구현 (remember, recall, forget, pin)
  - FTS5 + VSS 검색 엔진 구현

- 🔧 **개발 도구**
  - 단위 테스트 작성
  - 통합 테스트 구현
  - 성능 벤치마크 도구
  - 로깅 및 모니터링 설정

## [0.3.0] - 계획됨

### 계획된 기능
- 🧠 **고급 기능**
  - 검색 랭킹 알고리즘 구현
  - 망각 정책 자동화
  - 간격 반복 스케줄러
  - 기억 간 관계 생성 (link)

- 📊 **성능 최적화**
  - 검색 성능 튜닝
  - 메모리 사용량 최적화
  - 배치 작업 최적화

## [1.0.0] - 계획됨

### 계획된 기능
- 🎯 **M1 완성**
  - 모든 핵심 기능 구현 완료
  - 안정성 및 성능 검증
  - 문서화 완료
  - AGENTS.md 저장소 가이드라인 추가
  - 경량 하이브리드 임베딩 서비스 문서화
  - 프로덕션 준비 완료

## [2.0.0] - 계획됨

### 계획된 기능
- 👥 **M2 팀 협업**
  - SQLite 서버 모드 전환
  - API Key 인증 구현
  - Docker 컨테이너 배포
  - 팀 단위 권한 관리

## [3.0.0] - 계획됨

### 계획된 기능
- 🏢 **M3 조직 초입**
  - PostgreSQL + pgvector 마이그레이션
  - JWT 인증 시스템
  - Docker Compose 배포
  - 사용자별 권한 관리

## [4.0.0] - 계획됨

### 계획된 기능
- 🌐 **M4 엔터프라이즈**
  - 고가용성 PostgreSQL 클러스터
  - RBAC + SSO/LDAP 연동
  - Kubernetes 배포
  - 기업 보안 정책 준수

---

## 🔗 링크

- [Unreleased]: https://github.com/your-org/memento/compare/v0.1.0...HEAD
- [0.1.0]: https://github.com/your-org/memento/releases/tag/v0.1.0

## 📋 버전 규칙

이 프로젝트는 [Semantic Versioning](https://semver.org/lang/ko/)을 준수합니다.

- **MAJOR (X.0.0)**: 호환되지 않는 API 변경
- **MINOR (X.Y.0)**: 하위 호환성을 유지하는 기능 추가
- **PATCH (X.Y.Z)**: 하위 호환성을 유지하는 버그 수정

## 📝 기여 가이드

변경사항을 추가할 때는 다음 형식을 따르세요:

### 카테고리

- **추가됨**: 새로운 기능
- **변경됨**: 기존 기능의 변경사항
- **제거됨**: 이번 릴리스에서 제거된 기능
- **수정됨**: 버그 수정
- **보안**: 보안 관련 변경사항
- **문서**: 문서 변경사항

### 형식 예시

```markdown
### 추가됨
- 새로운 MCP Tool: `summarize_thread`
- Docker Compose 개발 환경 설정

### 변경됨
- 검색 랭킹 알고리즘 성능 개선
- API 응답 형식 표준화

### 수정됨
- 메모리 누수 문제 해결
- 검색 결과 중복 제거 로직 수정

### 보안
- JWT 토큰 검증 강화
- SQL 인젝션 방지 로직 추가
```

### 날짜 형식

- **YYYY-MM-DD**: ISO 8601 형식 사용
