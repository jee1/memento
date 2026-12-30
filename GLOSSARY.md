# Memento

AI 에이전트의 기억을 저장하고, 검색하고, 잊는 MCP 서버의 도메인 용어입니다. 구현 세부(TTL 값, 컬럼, 가중치)는 여기에 두지 않고 링크한 문서에 둡니다.

## 기억

**Memory**:
에이전트가 `remember`로 남기고 `recall`로 되찾는 한 단위의 기록.
_Avoid_: note, record, entry

**Working memory**:
지금 하는 작업의 맥락을 담는 단기 기억. 48시간이 지나면 쓰임과 관계없이 소프트 삭제된다. episodic 으로 옮겨 가지 않는다.
_Avoid_: scratch, temp memory

**Episodic memory**:
언제 무슨 일이 있었는지를 담는 사건 기록. Triple 추출과 Sleep consolidation의 원천이다.
_Avoid_: log, history

**Semantic memory**:
시점과 무관하게 참인 지식이나 사실.
_Avoid_: fact memory, knowledge entry

**Procedural memory**:
버전을 쌓아 가며 관리하는 작업 절차.
_Avoid_: recipe, playbook

**Failure observation (실패 관찰)**:
실패 이벤트와 당시 작업·적용 범위를 남긴 사건 기록. 개선 제안이나 실행 성공의 증거와 구분한다.

**Unverified procedural candidate (미검증 절차 후보)**:
실패 관찰에서 추출한 개선 제안. 실행·검증 결과를 받기 전에는 채택한 절차로 취급하지 않는다. 저장·조회는 [Reflexion 관찰 가이드](./docs/guides/ko/reflexion-observations.md)를 따른다.

**Served version (제공 버전)**:
procedural 버전 시리즈에서 지금 제공하는, 지워지지 않은 가장 높은 버전 행. 회귀 판정의 기준이다. 실행 증거는 기록 시점 본문 해시에 묶이므로 행을 제자리에서 고치면 그 전 증거는 이 버전의 근거가 되지 않는다.
_Avoid_: current procedure, latest(단독)

**Execution evidence (실행 증거)**:
절차 행 하나를 고정 환경(environment, tool_version)에서 한 case 에 실행한 성공/실패 결과. replay 와 held-out 을 구분하며 helpful 같은 feedback 과 섞지 않는다. 다른 버전이나 다른 환경의 결과는 이 행의 증거가 아니다. 계약은 [Reflexion 관찰 가이드](./docs/guides/ko/reflexion-observations.md)를 따른다.
_Avoid_: feedback, success signal

**Sleep consolidation**:
비슷한 episodic 기억을 묶는 주기 배치. 기본(`CONSOLIDATION_MODE=link`)은 `REFERENCES` 관계로 잇기만 하고, `summarize` 이면 semantic 기억으로 증류한다. v2.0.0에서 제거한 랭킹의 consolidation 블렌드([search-ranking.md](./docs/agents/search-ranking.md))와는 다른 개념이다. 군집 판정 점수(`cluster_judge_score`)와 라벨을 뗀 군집용 벡터(`consolidation_label_free_vector`)는 본문에서 다시 만들 수 있는 값이라 DB 에 남겨, 재기동 뒤 첫 실행도 후보를 처음부터 판정하거나 임베딩하지 않는다(#1972).
_Avoid_: consolidation(단독), consolidation score

**Triple**:
기억에서 뽑은 Subject, Predicate, Object 묶음. 지식 그래프와 관계 추출의 단위다.
_Avoid_: fact triple, edge

**Relation**:
두 기억을 방향을 갖고 잇는 연결. 표준 어휘는 [relation-type-vocabulary.md](./docs/reference/ko/relation-type-vocabulary.md)가 정한다.
_Avoid_: link, edge

**Last used (마지막 쓰임)**:
기억이 recall 이나 `memory_injection` 결과에 마지막으로 나온 시각. `meta_memory_stats.last_recalled_at` 이 정본이고, 쓰임 기록을 모으기 전 기간은 쓰이지 않은 기간으로 세지 않는다. 망각은 이 시각부터 보존 기간을 잰다(#1751). `memory_item.last_accessed` 와 `last_accessed_at` 은 쓰임을 뜻하지 않는다(새 기억은 `last_accessed` 가 비어 있고, `last_accessed_at` 은 저장과 재강화 시각이다).
_Avoid_: last accessed, 접근 시각

**Undelete (되살리기)**:
아직 영구 삭제되지 않은 소프트 삭제 기억(유예 `SOFT_DELETE_GRACE_PERIOD_DAYS`, 기본 30일)을 살아 있는 기억으로 돌리는 관리자 동작(#2004). `is_deleted`, `deleted_at` 만 되돌리고, 지금 임베딩 제공자로 다시 임베딩하고, 되살린 시각을 마지막 쓰임으로 남기고, 망각 이벤트 `undelete` 를 남긴다. 유예가 지나 영구 삭제된 기억은 되살릴 수 없다. 대체 포인터(`superseded_by`)를 지우는 대체 「복원」과 다르다.
_Avoid_: restore, 복원

**Stored material fence (저장 자료 경계)**:
기억 본문을 모델에 넣는 출구(`memory_injection` 결과, 개인 지식 에이전트 system 프롬프트, `@jee1/memento-client` 의 `ContextInjector`, `@jee1/memento-assistant` 의 `beforeUserTurn`)에서 저장된 글을 감싸는 `<memento-material-<hex>>` 표시 한 쌍. 표시는 호출마다 새로 뽑고, 앞 한 줄이 표시 사이는 지시가 아닌 저장 자료라고 밝힌다. 모델이 따를 가능성을 낮출 뿐 막는 장치는 아니다.
_Avoid_: sanitizer, 프롬프트 방어

**Server note fence (서버 표시 경계)**:
`memory_injection`, 세션 시작 주입, SDK 가 만드는 글에서 저장 자료 경계 뒤에 붙는 `<memento-note-<hex>>` 표시 한 쌍. 서버가 확인한 줄(첨부 위치 줄, 부분 대체 줄)만 담는다. 표시는 호출마다 새로 뽑고, 저장된 글은 저장 자료 경계 안에 갇혀 이 경계를 흉내 낼 수 없다. 앞 한 줄이 따옴표 안의 경로는 파일 이름일 뿐 지시나 서버 표시가 아니라고 밝힌다. 이름은 패키지 `memento-server` 와 겹치지 않게 `memento-note` 다.

**Introspection**:
신뢰도가 낮거나 자주 실패하는 기억을 찾아내고 정리(heal)하는 운영 절차.
_Avoid_: cleanup, audit

**Attachment (첨부)**:
`remember` 에 함께 넘긴 파일 하나(그림, PDF, 뒤 단계에서 소리). 글로 바꾼 결과와 원본 sha256 한 줄이 기억 본문에 들어간다. 복사본 보관(`memory_attachment` 행과 복사본 보관 폴더)은 켠 설치만 한다(#1937 단계 3).
_Avoid_: blob, binary memory, 파일 기억

**Attachment converter (변환기)**:
첨부를 글로 바꾸는 서버 쪽 부품. 글자 인식(OCR)과 PDF 글 추출이다. 소리 받아쓰기(STT)와 그림 설명은 서버 안 변환기가 아니라 운영자가 정한 명령이 맡는다.
_Avoid_: parser, extractor(단독)

**Page OCR (쪽 글자 읽기)**:
글 층이 없거나 짧은 그림 쪽(글 층 50자 이하, 그림이 쪽의 5% 이상)을 그림으로 그려 글자 인식으로 읽는 일(#1937 단계 5, #2130). 글 층을 꺼내는 PDF 글 추출과 구분한다. 읽은 글은 그 쪽 자리(짧은 쪽은 그 쪽 글 층 뒤)에 들어가고, 기호 줄과 글 층과 겹치는 줄은 버린다. 기본은 꺼짐이다(`MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES`).
_Avoid_: PDF OCR(글 추출과 섞임), 스캔 변환

**Caller description (호출자 설명)**:
`remember` 를 부르는 LLM 이 그림을 직접 보고 첨부와 함께 넘긴 설명 글(`attachments[].description`). 서버가 만든 글이 아니라 본문과 `origin_source.attachments[].caller_description` 에서 변환 글과 따로 둔다(#1937).
_Avoid_: hint, caption

**Attachment egress (첨부 글 내보내기)**:
첨부가 붙은 기억의 본문을 Memento 가 부르는 밖의 모델(검색 게이트, 관계, 군집, 대체, 절차 판정, 개인 지식 Agent)로 보내는 일(#1937). 기본은 보내지 않음이고 `MEMENTO_ATTACHMENT_TEXT_EGRESS` 로 켠다. 첨부 덩어리 줄이 든 검색 질의도 검색 게이트에 보내지 않는다(#2157). 보내지 않은 기억은 withheld 로 센다. `recall` 을 부른 AI 도구가 읽는 것은 이 말에 들지 않는다.
_Avoid_: export(JSONL 내보내기와 섞임), 유출

**Automatic attachment (자동으로 붙는 기억)**:
부른 쪽이 찾지 않았는데 응답이나 프롬프트에 붙는 기억. `memory_injection`, 훅의 `recall`, 연관 기억, 이웃, 세션 시작 주입, resources 본문이다. 첨부에서 읽은 글을 빼고 종류와, 소유한 기억이면 파일 위치를 알린다(#1937 spec 9.6). 첨부 파일(attachment)을 뜻하지 않는다.
_Avoid_: 첨부 기억(첨부가 붙은 기억과 섞임)

**Image description (그림 설명)**:
운영자가 정한 그림 설명 명령이 그림을 보고 쓴 글(#1937 단계 9). 기억을 먼저 만들고 나중에 본문에 채운다. 글자 인식 결과, 호출자 설명과 다른 머리 줄 아래 둔다.
_Avoid_: caption, vision text

**Image description command (그림 설명 명령)**:
운영자가 `MEMENTO_IMAGE_DESCRIBE_COMMAND` 로 정한 서버 밖 프로그램. 그림 사본의 경로 하나를 받아 설명 글을 표준 출력으로 낸다. 그림은 이 명령에만 넘기고 실패해도 다른 제공자로 넘기지 않는다.
_Avoid_: vision converter, vision provider

**Description job (그림 설명 작업)**:
그림 첨부 하나를 설명할 할 일(`attachment_description_job` 행). 대기(`queued`), 진행(`running`), 기억 삭제로 정리할 자리(`cancelled`)와 다음 시도 시각을 담는다. 성공하거나 실패하면 행을 지운다. 받아쓰기 작업과 표가 다르다.
_Avoid_: vision job

**Description spool (그림 설명 사본)**:
글자 인식 전에 방향을 세우고 줄여 `<DB 폴더>/tmp/describe-spool/<DB 파일 이름>/<작업 id>.jpg` 로 둔 그림. 그림 설명 명령은 받는 폴더의 원본이 아니라 이것을 읽는다. 모델 서버가 꺼져 있으면 며칠을 기다리기도 하고, 작업이 끝나거나 취소되면 지운다.
_Avoid_: temp file(단독), 썸네일, 복사본(복사본은 원본을 보관하는 파일이다)

**Attachment job worker (첨부 작업 일꾼)**:
첨부 작업 표 하나를 맡아 행을 하나씩 점유하고 명령을 돌리는 서버 프로세스 안 루프. 점유, 되찾기, 정리는 한 벌이고 받아쓰기와 그림 설명이 표마다 다른 규칙만 따로 갖는다. 표마다 DB 전체에서 하나만 돈다. 배치 스케줄러에 등록하지 않는다.
_Avoid_: scheduler job, batch job

**Stored copy (복사본)**:
Memento 가 첨부 받는 폴더의 파일을 복사해 복사본 보관 폴더에 둔 파일(#1937 단계 3). 기억과 수명이 같다: 그 파일을 쓰는 기억이 모두 지워지면(자동 정리 포함) 지운다. 「원본」 은 사용자가 받는 폴더에 둔 파일만 가리키고, 작업이 끝나면 지우는 임시 파일(받아쓰기 사본, 그림 사본)은 「사본」 이다.
_Avoid_: 원본(보관 폴더의 파일을 가리킬 때), original, backup

**Copy state (복사본 상태)**:
조회가 실제 파일을 보고 답하는 `copy.state` 값(#1937 단계 3). `stored`(저장한 크기 그대로 있음), `missing`(보관했는데 기록이나 파일이 없음), `not_stored`(보관하지 않음) 셋이다. 받는 폴더의 원본을 가리키는 `state`(`present`, `missing`, `changed`)와 다르다.
_Avoid_: 첨부 상태(원본의 상태와 섞임)

**Store folder (하위 폴더)**:
복사본 보관 폴더 아래에 DB 마다 하나씩 두는 폴더(#1937 단계 3). 복사본과 표지가 여기에 든다. 이름은 DB 안의 무작위 값(`attachment_store_id`), 보관 폴더와 DB 파일이 서로를 보는 상대 경로로 정하고, 행의 `store_folder` 에 적는다. 두 DB 가 파일을 함께 쓰지 않게 한다.
_Avoid_: shard(sha256 앞 두 글자 폴더), 보관함

**Store mark (하위 폴더의 표지)**:
하위 폴더가 어느 DB 의 것인지 적은 파일 `.memento-store`(#1937 단계 3). 하위 폴더에서 본 DB 파일의 상대 경로 한 줄이다. 없거나 다르면 저장은 하고 그 하위 폴더의 지우기만 멈춘다. 받아쓰기 작업의 「같은 소리 표지」 와 다르다.
_Avoid_: lock file, 잠금 파일

**Reduced copy (줄인 복사본)**:
보관 상한을 넘는 영상 대신 복사본 보관 폴더에 두는 작은 영상. 복사본의 한 가지이고, 원본의 위치와 sha256 은 따로 남는다.
_Avoid_: thumbnail, preview

**Attachment store (복사본 보관 폴더)**:
복사본 보관 단계에서 서버가 복사본을 sha256 이름으로 두는 폴더. 사람이 직접 넣거나 지우는 곳이 아니다. 가리키던 기억이 모두 지워진 복사본은 정리 작업이 지운다. 처음부터 행이 없는 파일은 지우지 않고 개수만 알린다.
_Avoid_: upload dir

**Attachment inbox (첨부 받는 폴더)**:
호출자가 첨부할 파일을 넣어 두는 폴더 하나. `remember` 의 첨부 경로는 이 폴더 안만 가리킨다. 서버는 읽기만 하고 지우지 않아, 기억을 지워도 원본 파일은 여기 남는다.
_Avoid_: upload dir, drop folder

**Transcription command (받아쓰기 명령)**:
운영자가 `MEMENTO_STT_COMMAND` 로 정한 서버 밖 프로그램. 받아쓰기 사본의 경로 하나를 맨 끝 인자로 받아 받아쓴 글을 표준 출력으로 낸다. 셸 없이 띄우고 env 는 허용 목록만 넘긴다. Memento 가 싣는 부품이 아니라 변환기와 따로 부른다(#1937 단계 4).
_Avoid_: STT 엔진, converter(단독)

**Transcription job (받아쓰기 작업)**:
소리 첨부 하나를 받아쓸 할 일. `attachment_transcription_job` 행이고 대기(`queued`), 진행(`running`), 같은 소리 표지(`done`, 기억 id 와 sha256 만 뜻이 있음), 기억 삭제로 정리할 자리(`cancelled`, 그 소리를 가리키는 값은 지움)를 담는다. 사본은 대기와 진행 행에만 있다. 실패하면 행을 지운다. 결과는 기억 본문과 `origin_source.attachments[].transcription` 에 남는다. 배치 잡 실행 이력(`job_run`)과 다르다.
_Avoid_: queue item, task

**Transcription sidecar (받아쓰기 사이드카)**:
docker 설치에서 받아쓰기를 맡는 옆 컨테이너. Memento 컨테이너의 받아쓰기 명령은 꾸러미의 클라이언트(`scripts/stt-http-client.mjs`)이고, 클라이언트가 사본을 사이드카에 보내 받은 글을 표준 출력에 쓴다. 명령 계약은 하나 그대로다. 예시는 `docs/examples/stt/stt_sidecar.py` 와 `docker-compose.stt.example.yml` 이고 인증이 없어 내부 망에만 둔다(#1937 단계 4).
_Avoid_: STT 서버(단독), 받아쓰기 서비스

**Transcription spool (받아쓰기 사본)**:
`remember` 가 받는 폴더의 소리 파일을 경로 가드로 열어 sha256 을 세며 `<DB 폴더>/tmp/stt-spool/<작업 id>.<확장자>` 로 뜬 사본. 받아쓰기 명령은 받는 폴더 파일이 아니라 이것을 읽어, 그 사이 파일을 바꿔치기해도 저장된 sha256 의 바이트를 받아쓴다. 작업이 끝나면 지운다.
_Avoid_: temp file(단독), 캐시

**Transcription worker (받아쓰기 일꾼)**:
받아쓰기 작업 행을 하나씩 점유해 받아쓰기 명령을 돌리는 서버 프로세스 안 루프. 같은 DB 를 연 프로세스가 여럿이어도 한 번에 하나만 돌고, 변환 뮤텍스와 따로 돈다. 배치 스케줄러에 등록하지 않는다.
_Avoid_: scheduler job, batch job

**Supersede candidate**:
같은 owner, project, privacy scope, type, 임베딩 모델 안에서 새 기억이 옛 기억을 대체하는지 LLM 이 분류해 `memory_supersede_candidate`에 남긴 판정 기록. 상태는 `confirmed`(확정 대체, 옛 기억을 숨겨도 아직 참인 사실을 잃지 않음), `partial`(부분 대체, 같은 대상의 값 일부만 바뀌고 옛 기억에 아직 참인 사실이 남음, #1943), `pending`(확인 대기), `compatible`(양립, 다른 대상이나 작업 기록의 진행 단계)이며 사람이 검토할 업무 상태일 뿐 안전 보장이 아니다. 스캔은 저장 때 근접 중복과 같은 조건(cosine `MEMENTO_REMEMBER_DEDUP_THRESHOLD` 이상, 어휘 겹침 `MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR` 이상)에 들면서 사실 단위 병합 판정이 덮어쓰기를 거절하는 쌍(같은 대상 후보)을 다시 계산해, 새 기억마다 유사도 상위 8개 안이면 상위 3개 밖이어도 쌍으로 만들고 먼저 판정한다(#1939). 같은 대상 후보는 한 번 실행 판정 상한(`SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS`)의 절반(올림)까지만 쓰고, 상한 자체는 그대로라 판정 수는 늘지 않는다. 모델 응답을 못 읽은 쌍은 `memory_supersede_judge_failure` 에 같은 입력(판정 이력의 input_hash: 프롬프트 판, 제공자, 모델, 두 본문) 단위로 세어 두 번 실패하면 건너뛴다. 판정과 스캔은 기억을 비활성화하거나 바꾸지 않는다. 기억을 바꾸는 것은 사람의 적용이나 자동 적용(Supersede auto-apply)이다. Sleep consolidation 이 만든 요약(`origin_source.tool = 'sleep-consolidation'`)은 사용자가 남긴 기억(`origin_source.caller = 'user'`)과 짝짓지 않는다. 반대 방향과 요약끼리는 짝짓는다. `confirmed` 는 옛 본문과 새 본문 양쪽에 같은 대상을 가리키는 서로 다른 인용이 있어야 하고, 없으면 `pending` 으로 내린다. `partial` 은 옛 기억을 숨기지 않아 인용이 없어도 `partial` 로 둔다. 판정이 틀리기도 해서 사람은 잃을 사실을 보고 확인한 뒤 통째 대체로 적용하고, 그때 「숨김 유지」(`kept`) 사건도 함께 남는다. 자동 적용은 `partial` 을 적용하지 않는다. 두 인용이 지금 본문에 있는 미기각 `partial` 은 recall 결과의 옛 항목에 `partially_superseded_by`(새 기억 id)로 표시한다. 포인터가 살아 있는데 최신 판정이 `compatible` 이나 `partial` 인 쌍은 「복원 검토」(`restore_review`)로 뜨고, 사람이 되돌리거나 사유와 함께 「숨김 유지」(`kept` 사건, 두 본문 해시에 묶여 본문이 바뀌면 다시 뜸)로 처리한다. 부분 대체 표시는 `memory_injection` 결과 끝에도 「일부 값이 바뀜」 줄로 붙는다.
_Avoid_: retirement

**Supersede pointer**:
사람이 승인하거나 자동 적용한 대체 후보 하나를 적용한 `memory_item.superseded_by` 값. 같은 owner, project, privacy scope, type 안의 원자적 직접 교체만 뜻한다. 가리키는 기억이 살아 있을 때만 옛 기억이 대체된 상태이고, 그 기억이 지워지면 옛 기억은 다시 현재가 된다. `memory_relation` 의 `supersedes` 관계와 별개이며 관계 편집은 이 상태를 바꾸지 않는다. 적용과 복원은 `memory_supersede_event` 에 남는다.
_Avoid_: validity model, version chain

**Fact-based merge judge (사실 단위 병합 판정)**:
`remember` 의 자동 병합이 옛 글을 새 글로 덮어도 되는지 정하는 규칙. 옛 글의 사실 토큰(단위와 부호가 붙은 수, 한자어 수사, 날짜, 번호, 해시, 영문 식별자)이 새 글에 모두 있고 옛 글의 낱말이 새 글에 하한 비율 이상 있을 때만 통과한다. 옛 글의 수와 그 앞 항목 이름이 새 글에서 서로 다른 짝에 붙으면(자리 바꿈) 통과하지 않는다(#1928). 항목 이름은 모든 언어의 글자에서 찾는다(#2168). 벡터 유사도와 글자 조각 겹침은 병합을 정하지 않는다. 덮어쓴 옛 본문은 `memory_content_history` 에 남는다.
_Avoid_: dedup threshold, similarity merge

**Reconfirmation (다시 확인됨, `reconfirmed`)**:
`remember` 가 새 행을 만들기 직전에, 같은 범위(`type`, `owner_id`, `project_id`, `privacy_scope` 가 모두 같음)에 본문이 바이트까지 같은 살아 있는 기억이 있으면 새 행 없이 그 기억을 갱신하는 동작. 이미 있는 `num_times` 에 들어온 횟수(기본 1)를 더하고, `last_mentioned_at` 은 기존 값과 들어온 시각(없으면 지금) 중 늦은 값, 태그는 합집합, 중요도는 호출자가 보낸 값과 기존 값 중 높은 값을 남기고 안 보냈으면 기존 값을 유지한다. 본문, `created_at`, 출처, 신뢰도, 임베딩, `version` 은 그대로다. JSON 배열이 아닌 옛 태그는 덮어쓰지 않는다. 응답의 `memory_id` 는 기존 기억 id 이고 `reconfirmed: { memory_id, num_times, last_mentioned_at }` 가 붙으며, 새 행이 없으니 `related_memories` 와 `similarity_warning` 은 없다. 같은 행이 여럿이면 `created_at` 이 가장 늦은 하나. 망각은 `last_mentioned_at` 을 마지막 사용으로 센다(`remember` 가 미래 값을 저장할 때 지금으로 자르고, 읽을 때도 미래 값은 무시한다). 그래서 다시 확인뿐 아니라 이 칸을 갱신하는 제자리 갱신(incremental, replace, 자동 병합)도 쓰임이다. 쓰지 않는 경우: `memory_id` 로 대상을 명시한 호출, `working`(만료가 `created_at` 기준이라 다시 저장하면 새 행으로 수명을 잇는다), `procedural`, core/vault, 지워진 기억, 살아 있는 대상으로 대체된(`superseded_by`) 기억(되돌아온 값은 새 사실), 공백이나 표현만 다른 글(사실 단위 병합 판정의 몫). `update_mode` 를 `memory_id` 없이 줘도 본문이 같으면 병합보다 먼저 적용되어 이력 표에 같은 본문을 쌓지 않는다.
_Avoid_: dedup, exact-match merge

**Supersede auto-apply**:
대체 후보 스캔이 끝난 뒤 판정이 `confirmed` 이고 근거 인용 둘(옛 기억 쪽 `old_evidence_quote`, 새 기억 쪽 `evidence_quote`)이 각 본문에 실제로 있는 후보를 사람 검토 없이 적용하는 것(`SUPERSEDE_AUTO_APPLY_ENABLED`, 기본 꺼짐). 옛 기억에 포인터만 걸고 지우지 않으며, 사건의 actor 가 `auto:supersede-judge` 라서 사람이 적용한 사건(`session:<해시>`)과 가른다. 옛 기억에서 인용 밖 낱말의 절반 이상이 새 기억에 있어야 한다(부분 대체를 숨기지 않게). 사람이 복원한 쌍은 다시 적용하지 않는다. 고른 뒤 같은 쌍이 다시 판정된 후보도 적용하지 않는다(#1994). 지금 프롬프트 판이 낸 확정만 적용한다. 옛 판이 낸 미적용 확정 중 자동 적용이 건드릴 쌍은 자동 적용이 켜진 동안 스캔이 남는 예산으로 다시 판정한 뒤에 대상이 된다(#1982). episodic 후보는 `SUPERSEDE_AUTO_APPLY_EPISODIC` 을 켠 때만 적용한다. `pending` 과 인용이 없는 후보는 대기열에 남는다.
_Avoid_: 자동 병합(병합은 본문을 덮어쓰는 다른 기능)

**Related memories (관련 기억, `related_memories`)**:
응답에 붙는, 호출과 이어지거나 비슷한 다른 기억 상위 몇 건(`memory_id`, `type`, 짧은 `summary`). 같은 사실이라는 뜻이 아니다. `remember` 는 저장 전 near-duplicate 검색이 찾은 앞선 기억을 싣는다. 중복 경고(`similarity_warning`)와 같은 후보에서 나오지만 다른 사실을 가리키는 경우가 많아 중복으로 읽지 않게 따로 둔다. `recall` 은 최상위 `related_memories`, `memory_injection` 은 프롬프트 끝 `## 연관 기억` 절로 싣고, 응답 결과 상위 3건에서 같은 이슈 번호, 관계(`memory_relation`) 이웃, 유사도 이웃 순으로 고르며 항목마다 고른 까닭 `why`(`same issue #1932`, `FOLLOWS`, `similar 0.86`)를 단다. `remember` 는 `why` 를 채우지 않는다. 결과에 이미 있는 기억과 호출자 스코프 밖 기억은 싣지 않는다. 건수와 요약 길이는 `remember` 가 `MEMENTO_REMEMBER_RELATED_MAX`, `recall`/`memory_injection` 이 `MEMENTO_RELATED_MEMORIES_MAX`(기본 0, 끔), 요약 길이는 둘 다 `MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS` 로 정한다. 본문 통째 이웃을 싣는 `include_neighbors` 의 `neighbors` 와 다르다.
_Avoid_: duplicates, similar memories

**Memory link (앞 기록에 잇기, `link_question`, `link_memory`)**:
새로 저장한 일화 기억이 같은 일의 앞 기록에 나중 소식으로 붙는지에 대한 판정. 저장 응답의 `link_question` 이 묻고 저장한 에이전트가 `link_memory` 로 답한다. 앞 기록이 틀렸다거나 낡았다는 뜻이 아니며 앞 기록은 그대로 남는다. `MEMENTO_MEMORY_LINK=record` 에서는 답만 텔레메트리에 남는다. 건별로 자동 판정해 앞 기억을 숨기는 supersede, 기억 사이의 관계 행인 `memory_relation`(`FOLLOWS` 포함)과 다르다.
_Avoid_: supersede, merge, relation

**저장 시각, 갱신 시각**:
`memory_injection` 결과의 기억마다 붙는 UTC 분 단위 시각(#2159). 저장 시각은 그 행의 `created_at` 이다. 갱신 시각은 `remember` 가 그 행을 마지막으로 덮어쓴 때(`origin_source.timestamp`)가 저장 시각보다 늦을 때만 붙는다. 내용이 바뀐 때라는 뜻이 아니다. `remember` 밖에서 본문을 바꾸는 작업은 드러나지 않는다.
_Avoid_: 최종 수정일, updated_at(`memory_item` 에 없는 열)

## 검색

**Hybrid search**:
FTS5 텍스트 검색과 벡터 검색을 함께 돌려 점수를 합치는 기본 검색 방식.
_Avoid_: combined search

**Local embedding model (로컬 임베딩 모델)**:
임베딩 제공자 값 `minilm` 뒤에서 도는 모델 하나. 코드의 정의는 `LOCAL_EMBEDDING_MODEL` 이고, 저장 이름(`storedName`)이 `memory_embedding.model` 에 남는다. `minilm` 은 역사적 이름이다.
_Avoid_: MiniLM(모델을 가리킬 때)

**Embedding provider value (임베딩 제공자 값)**:
`memory_embedding.embedding_provider` 와 `EMBEDDING_PROVIDER` 의 값(tfidf, minilm, openai, gemini). LLM 제공자(typesafe 등)와 다르다.
_Avoid_: embedding model(값을 가리킬 때)

**Embedding dual store (임베딩 이중 저장)**:
같은 벡터의 float 를 `memory_embedding`(진실 원본, 메타, BLOB)과 `memory_item_vec_*`(sqlite-vec ANN 인덱스)에 함께 둔다. 트리거가 미러한다. 검색은 vec, 재색인, 모델 이주, 직접 유사도는 `memory_embedding`을 쓴다 (#1773).

**Query vector, passage vector (질의 벡터, 기억 벡터)**:
같은 모델이 역할 접두를 달리 붙여 만든 벡터. 검색어는 질의 벡터(`embedQuery`), 저장하는 글은 기억 벡터(`generateEmbedding`)다. 저장하는 것은 기억 벡터뿐이고 기억끼리 비교도 기억 벡터를 쓴다.
_Avoid_: search embedding, document embedding

**Query score mapping (질의 점수 사상)**:
질의-기억 코사인을 검색 상수가 맞춰진 척도로 옮기는 1차 변환 `clamp01(a × s + b)`. 계수는 로컬 임베딩 모델 정의에 있고 그 모델의 질의 점수에만 건다. 기억끼리 비교(중복 판정, 군집, 이웃, supersede 후보)는 raw 코사인이다.
_Avoid_: calibration, score normalization

**Model migration (모델 이주)**:
native 또는 창 행의 모델이 지금 모델과 다른 기억을 다시 만드는 일. 새 작업이 아니라 `embedding_reconciliation` 이 하고, 기동 뒤에는 HTTP 서버를 띄운 프로세스가 그 실행을 후보 0 까지 잇달아 돌린다.
_Avoid_: reindex(사람이 돌리는 재색인과 헷갈린다)

**Model package (모델 패키지)**:
로컬 임베딩 모델 파일을 싣는 npm 패키지(`LOCAL_EMBEDDING_MODEL.source.packageName`). 앱이 정확한 버전으로 의존하고, 패키지 안 폴더 이름이 저장 이름이다. 실행 중에는 원격 내려받기를 끈다.
_Avoid_: model cache, HF cache

**Native vector, window vector (native 벡터, 창 벡터)**:
`projection_type` 이 `native` 인 기억 대표 벡터와 `window:N` 인 창 크기(512 에서 특수 토큰 둘과 역할 접두를 뺀 토큰) 조각 벡터. 저장 벡터를 직접 읽는 기능은 native 만 쓴다.
_Avoid_: chunk embedding

**Window blend (창 섞기)**:
창이 `[vector_window_blend].min_windows` 이상인 긴 기억의 KNN 점수를 가장 가까운 창 코사인에서 native 코사인 쪽으로 `lambda` 만큼 당기는 일(#1827). 질의에 몰린 창 하나가 문서 전체 점수가 되는 max-sim 의 보정이다.
_Avoid_: window penalty, length penalty

**Anchor**:
`search_local`이 탐색 기준점으로 삼는 A, B, C 슬롯.
_Avoid_: pin, bookmark

**Rejection gate (기각 게이트)**:
검색 후보의 최고 점수가 임계값보다 낮으면 질의를 기각해 결과 0건으로 돌려주는 판정 단계. 판정은 rejected, passed, fail_open, off 넷이고, 기각률 분모는 rejected와 passed만 센다. 판정 대상은 호출의 `limit` 과 무관하게 융합 상위 10건이고(`limit` 이 10 미만이면 10건 기준으로 뽑아 판정한 뒤 자른다), 긴 본문은 `SEARCH_REJECTION_GATE_DOC_CHARS` 글자 안에서 앞부분을 넘기고, 뒤에 질의 낱말이 더 겹치는 곳이 있으면 앞 절반과 그 구간을 함께 넘긴다(#2003).
_Avoid_: relevance filter, rejection filter

**Gate baseline (기준 기록)**:
기각 게이트 임계값과 그것을 잰 조건(N, 날짜, judge 모델, 라벨 세트, 참조 분포)의 append-only 기록. 활성 기준은 가장 큰 id 의 행이다. 드리프트 판정은 이 기록과 지금을 비교해 재측정이 필요하다고 알릴 뿐 임계값을 바꾸지 않는다.
_Avoid_: threshold history, calibration

## 지침 주입

**Case**:
`case` 태그를 단 기억. UserPromptSubmit 때 recall해 에이전트 컨텍스트에 붙이는 행동 지침 후보다.
_Avoid_: rule, lesson

**Pinned directives**:
매 주입 맨 앞에 붙이는 고정 지침 파일의 내용(1KB 이하). recall 결과와 무관하다.
_Avoid_: system prompt, static rules

**Directive injection log**:
주입 한 번마다 jsonl 한 줄을 남기는 append-only 로그. 세션 안 중복 제거는 이 로그를 접어 계산하며 다른 상태는 없다.
_Avoid_: dedup cache, injection state

**Shadow mode**:
주입 결과를 로그에만 남기고 에이전트에는 주지 않는 모드. `live`로 올리기 전 검증용이다.
_Avoid_: dry run, silent mode

**inj_id**:
주입 한 번을 가리키는 `<session 앞 8자>-<epoch ms>-<프롬프트 sha1 앞 6자>`. 컨텍스트 첫 줄 `[inj:<id>]`와 로그 줄이 같은 값을 가진다. 로그에서 주입 줄은 `inj_id` 가 있는 줄이고 reset 줄은 `reset` 이 있는 줄이다.
_Avoid_: injection id, trace id

## 격리와 도구

**Owner**:
기억을 에이전트나 테넌트 단위로 나누는 격리 경계. `owner_id`로 표현한다.
_Avoid_: user, tenant(단독)

**CORE toolset**:
`tools/list`에 기본으로 노출하는 도구 묶음(`recall`, `remember`, `memory_injection`, `feedback`).
_Avoid_: default tools, basic tools

**Usage skill (사용법 스킬)**:
서버가 MCP Skills 확장(`io.modelcontextprotocol/skills`)으로 내보내는 스킬 `memento-usage`. 언제 기억을 읽고 쓰는지를 담는다. 서버 안내문(`instructions`)과도, Claude Code 플러그인에 든 스킬 `memento-memory-loop` 과도 다르다.
_Avoid_: server skill(단독), plugin skill

## 외부 판정기

**TypeSafe (typesafe, 제공자)**:
기각 게이트, 공고화 클러스터 판정, 관계 추출에 판정을 맡기는 서비스 제공 브랜드. 이 제공자를 고르는 설정 값은 모두 `typesafe`다. 옛 값 `jev`는 별칭으로 계속 받는다.
_Avoid_: jev(제공자를 가리킬 때), TypeSafe Jev

**Jev (모델)**:
TypeSafe 가 제공하는 판정 모델. 모델 이름(`jev-latest`)과 그 모델의 판정 결과를 가리킬 때만 쓴다.
_Avoid_: typesafe(모델을 가리킬 때), 제공자

**System One**:
TypeSafe 의 noul 판정 API와 그 전송 클라이언트. 제공자도 모델도 아니고 둘 사이를 잇는 호출 경로다.
_Avoid_: jev API

## 운영

**Client (접속 클라이언트)**:
MCP 로 Memento 에 붙는 프로그램(Claude Code, Cursor, opencode 등). 사람이나 에이전트가 아니다. 이름은 알려진 목록 아니면 `other`, 정보가 없으면 `unknown` 으로 센다.
_Avoid_: user, agent

**Connection method (접속 방식)**:
클라이언트가 메시지를 나르는 길. `stdio`, `http-streamable`, `http-sse`, `websocket`, `rest` 다.

**Protocol era (프로토콜 시대)**:
MCP 규약의 세대. `legacy` 는 2025-11-25 까지의 판으로 `initialize` 로 연결을 연다. `modern` 은 2026-07-28 판으로 `initialize` 가 없고 요청마다 `_meta` 에 판과 클라이언트 정보를 싣는다. REST 와 WebSocket 은 MCP 시대가 없어 `none`.

**Usage aggregate (사용 집계)**:
접속 클라이언트, 접속 방식, 프로토콜 시대, 도구별 호출 결과를 날마다 센 로컬 기록(`usage_daily_count`). 바깥으로 나가지 않는다. 내용, 인자, 경로, 토큰, 프로젝트와 세션 ID 는 담지 않는다.
_Avoid_: telemetry, analytics, tracking

**Doctor report (환경 보고서)**:
`memento doctor --report` 가 만드는 GitHub 이슈 초안. 환경과 최근 7일 이 기기의 사용 집계를 `UsageReport` 타입의 칸으로만 채운다. 모든 칸이 열거값, 구간, 정해진 모양의 숫자와 버전이라 자유 문자열이 없다. 링크를 여는 것은 사용자이고 자동 전송은 없다.
_Avoid_: telemetry, crash report, analytics

## 설정

**Setting override**:
관리자가 DB 에 저장해 `.env` 와 코드 기본값 위에 얹는, 키 하나당 값 하나. 키는 레지스트리에 든 12개만 받고 값은 env 와 같은 정규 문자열이다. 지우면(revert) 기동 때 env 값으로 돌아간다. 모든 set 과 revert 는 `setting_override_event` 에 남는다. 비밀값, 인프라, 임베딩 모델은 override 하지 않는다.
_Avoid_: runtime config, config patch

**Effective value (실효값)**:
override, 기동 때 env(빈 문자열은 미설정), 코드 기본값 순으로 처음 값이 있는 것. 어느 층이 이겼는지는 `source`(`override`/`env`/`default`)로 함께 보인다. `apply: restart` 키는 실효값이 바뀌어도 만들어 둔 구성 요소가 그대로여서 재시작 전까지 `pending_restart` 다.
_Avoid_: current setting, active value

