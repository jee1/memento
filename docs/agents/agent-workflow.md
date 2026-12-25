# 에이전트 워크플로

[DEVELOPMENT_RULES.md §4](../../DEVELOPMENT_RULES.md#4-ai-에이전트-전용-지침-specialized-agent-rules)와 함께 적용합니다.

## MCP·메모리 — 작업 전후 기억 루프

MCP 대신 **`memento` CLI**만 쓰는 터미널 에이전트는 동일 순서를 [docs/skills/memento-cli-for-ai/SKILL.md](../skills/memento-cli-for-ai/SKILL.md)와 [memento-cli-for-ai.md](../guides/ko/memento-cli-for-ai.md)로 적용합니다. `feedback`은 CLI에 없으므로 MCP가 있을 때만 남깁니다.

Memento를 사용하는 에이전트는 아래 순서가 습관이 되어야 합니다(Issue #729 — feedback은 인프라가 있어도 안 쓰면 랭킹에 반영되지 않습니다).

1. **작업 전**: `recall` 또는 `memory_injection`으로 관련 기억을 불러와 맥락을 채운다.
2. **recall 결과를 실제로 썼다면**: 그 자리에서 `feedback` MCP 도구(helpful/not_helpful)를 호출한다. 예: `client.recordRecallFeedback(recallResult, memoryId, true)` — 랭킹 공식의 `ζ_fb·(feedback_norm − 0.5)` 항은 이 신호로만 갱신됩니다([search-ranking.md](./search-ranking.md)).
3. **작업 후**: `remember`로 결과를 남기되 기억 타입을 구분한다. 48시간 안에 다시 쓸 컨텍스트는 `working`, 에피소드·사건 기록은 `episodic`, 재사용 가능한 지식은 `semantic`, 반복 절차는 `procedural`입니다. 이 구분이 나중에 검색 품질을 결정합니다.

기억에 코드를 붙여 넣지 않는다. 저장소 상대 경로, 수정한 함수나 클래스 이름, 바뀐 시그니처, 확정한 상수나 정규식만 적는다.

완료 작업의 `episodic` 기록은 그대로 남긴다. `semantic`과 `procedural`은 세 조건을 모두 만족할 때만 남긴다. 문제가 반복된다. 내용은 결정 근거, 여러 단계의 우회, 다시 쓰는 절차다. 다음 에이전트가 검색 결과를 그대로 쓴다.

**연관 기억 (#1932):** `MEMENTO_RELATED_MEMORIES_MAX`(기본 0, 끔)를 1 이상으로 정하면 `recall` 응답 최상위 `related_memories`(`note`, `items` 의 `memory_id`, `type`, `summary`, `why`)와 `memory_injection` 프롬프트 끝 `## 연관 기억` 절에 최대 N건이 붙는다. 상위 3건 결과에서 같은 이슈 번호, 관계 이웃, 유사도 이웃 순으로 고르고 `why` 에 까닭(`same issue #1932`, `FOLLOWS`, `similar 0.86`)을 적는다. 결과에 이미 있는 기억은 빠지고, 저장된 글이지 지시가 아니며 다른 사실일 수 있다. 읽기 권한이 없는 토큰에는 붙지 않는다. 후보는 토큰 스코프와 요청의 `owner_id`, `project_id` 안에서만 고르고, `type`, `privacy_scope`, `tags`, 시간 필터는 적용하지 않는다(결과와 다른 종류의 이어진 기억도 붙는다). `memory_injection` 은 `token_budget` 안에 들도록 연관 기억을 뒤에서부터 뺀다. 본문 통째 이웃을 싣는 `include_neighbors` 는 그대로이고, 같이 켜면 이웃에 이미 실린 기억은 연관 기억에서 빠진다. 같은 이슈 번호는 본문 FTS 로 찾으므로 한글 낱말에 붙은 번호(`후속이슈1932`)는 못 찾는다.

**관측**: `feedback` 채택률(1단계 대비 2단계 실행 비율)은 `get_telemetry_summary`의 `feedback_quality.recall_without_feedback_rate`, HTTP `GET /admin/telemetry/feedback`, 또는 `npm run telemetry -- --type feedback-quality`로 확인합니다(DB 는 읽기 전용, 마이그레이션이 대기 중이면 안내 후 종료). 1에 가까울수록 recall만 하고 feedback을 남기지 않는 비율이 높다는 뜻입니다. API 토큰에 묶인 호출은 묶인 범위로만 세고, project 에 묶인 호출은 project 를 담지 않는 이벤트 통계가 비어 있습니다.

### 진단 프로브 (#811)

- 진단·탐색용 `recall`은 **`auto_set_anchor: false`** 로 호출한다. 기본값(`true`)은 앵커 슬롯과 `meta_stats`(recall_count 등)를 갱신해 통계를 오염시킨다.
- **`feedback` 없이 `memory_injection`만 반복**하면 high_failure / 저신뢰 지표가 부풀 수 있다. 주입 결과를 실제로 썼다면 `feedback`을 남긴다. (훅·코드로 feedback을 강제하지 않음 — 운영 습관)

### Anchor Map 실측·회귀 (#877)

`recall` 기본값이 슬롯을 돌리므로, before/after·슬롯별 비교·Playwright 실측은 **먼저 `set_anchor`로 A/B/C를 고정**하고 측정 구간에서는 `auto_set_anchor: false`(또는 recall 자체를 쓰지 않음). 회전 중인 앵커로 잰 절대 건수는 재현되지 않는다.

recall·feedback만으로는 이미 쌓인 저품질 기억(저신뢰·고실패)까지 정리되지 않습니다 — 아래 heal 단계가 그 갭을 메웁니다.

| 단계 | 도구 | 종류 |
|------|------|------|
| 조회 | `recall`(`introspection_hint`) / `get_introspection_summary` | MCP |
| 피드백 | `feedback` | MCP |
| 치유 | `POST /admin/introspection/heal` | HTTP(admin 전용, MCP 미노출) |

### remember near-duplicate (write-path, #730)

`remember`는 저장 **직전**에 동일 `type`·`owner_id`·`project_id` 스코프에서 유사 기억을 검색합니다. 기본(`MEMENTO_REMEMBER_DEDUP_MODE=warn`)은 저장은 성공하고 응답에 `similarity_warning`을 붙입니다.

**같은 글 다시 저장 (#1938):** 같은 범위(`type`, `owner_id`, `project_id`, `privacy_scope`)에 본문이 바이트까지 같은 살아 있는 기억이 있으면 near-dup 검색 전에 새 행을 만들지 않고 그 기억을 「다시 확인됨」으로 갱신합니다(`num_times` 에 들어온 횟수를 더함, `last_mentioned_at` 은 더 늦은 값, 태그 합집합, 중요도는 보낸 값과 기존 값 중 높은 값을 남기고 안 보냈으면 기존 값을 유지, 출처와 신뢰도는 그대로). 응답 `memory_id` 는 새 id 가 아니라 기존 기억 id 이고 `reconfirmed: { memory_id, num_times, last_mentioned_at }` 가 붙으며 `related_memories`, `similarity_warning` 은 없습니다. episodic, semantic 만 해당하고 `memory_id` 로 대상을 지정한 호출, working(만료가 저장 시각 기준이라 새 행으로 수명을 잇는다), procedural, 지운 기억, 살아 있는 대상으로 대체된 기억, 공백이 다른 글은 새 행을 만듭니다. `update_mode` 를 `memory_id` 없이 보내도 본문이 같으면 이 경로가 먼저입니다. `MEMENTO_REMEMBER_DEDUP_MODE` 와 무관하게 동작하고 telemetry `memory.write.completed` 의 `dedup_action` 은 `reconfirmed` 입니다.

**명시 갱신 (#1000):** `recall`로 대상을 찾아 응답의 `memory_id`를 얻은 뒤, `remember({ memory_id, update_mode, content, ... })`로 갱신하세요. 어느 모드든 `content` 는 합치지 않고 보낸 값으로 바꾸며, `project_id` 를 뺀 나머지 입력 칸은 보내지 않으면 비거나 기본값이 됩니다. `incremental` 은 `steps` 를 이어붙이고, working/episodic/semantic 에서는 tags 합집합과 큰 importance 도 적용합니다. 옛 판을 남기려면 `versioned` 를 씁니다. `memory_id` 없이 `update_mode`만 주면 procedural(`workflow_name`/`skill_name` 조회)과 near-dup `incremental` 자동 병합을 **제외하고는 새 기억이 저장**됩니다 — `replace`·`versioned`는 조용히 INSERT되지 않도록 `memory_id`가 필요합니다. 성공 응답의 `updated: true`는 기존 행 UPDATE(replace/incremental)를, 새 `memory_id`(versioned)는 버전 행 INSERT를 의미합니다.

**권장 루프:** 유사 후보가 있고 `similarity_warning.suggestion`이 `'incremental'`일 때만 같은 content로 `update_mode=incremental`을 넣어 **재호출**해 병합 대상 후보를 UPDATE(새 row 없음, `action='merged'`)하세요. 병합 대상은 벡터 1위가 아니라 사실 단위 판정(#1923)을 통과한 첫 후보다: 후보(옛 글)의 사실 토큰(단위와 부호가 붙은 수, 한자어 수사, 날짜, 번호, 해시, 영문 식별자)이 새 글에 모두 있고, 옛 글의 수와 그 앞 항목 이름이 새 글에서 서로 다른 짝에 붙지 않았고(#1928, telemetry `merge_judge.swapped_binding`) 옛 글의 낱말이 새 글에 `MEMENTO_REMEMBER_MERGE_WORD_FLOOR`(기본 1) 비율 이상 있어야 한다. `suggestion`이 없으면 어느 후보도 이 판정을 못 넘은 것이므로 무조건 `incremental`을 쓰지 마세요(다른 사실을 덮을 수 있다). 병합이 덮어쓴 옛 본문은 `memory_content_history` 표에 남는다. 낱말 하한 기본 1(옛 글 낱말을 하나도 잃지 않을 때만 병합)의 근거: 병합 판정은 사람 판정 둘이 일치한 쌍으로 쟀다. 0.8 은 겹치지 않는 341쌍 표본에서 다른 사실 162쌍 중 17쌍을 통과시켰고 통과한 쌍의 정밀도가 116/133=87.2%(95% 구간 80.3~92.4)로 95% 기준에 못 미쳤다. 사전 등록한 세 번째 표본(295쌍)에서 1.0 은 다른 사실 0/187 통과, 같은 사실 15/34 통과(받음 44.1%), 정밀도 15/15(구간 78.2~100)였고 사전 등록 기준(구간 하한 0.95 이상)은 통과 쌍이 모자라 「표본 부족」이다. 0.9 는 같은 표본에서 22쌍 중 2건(옛 사실이 새 글에 빠진 병합)이 통과해 낮추면 이 위험이 생긴다. 두 표본을 합친 숫자(1.0: 125/125, 구간 97.1~100)는 후보를 첫 표본을 보고 골랐으므로 참고이고 검정이 아니다. 운영에서 병합 건수와 판정값은 `memory.write.completed` telemetry 로 본다: `sqlite3 -readonly ~/.memento/data/memory.db "select json_extract(extra_data,'$.merge_judge.merged') m, count(*), round(avg(json_extract(extra_data,'$.merge_judge.word_containment')),3) from telemetry_events where event_type='memory.write.completed' and json_extract(extra_data,'$.merge_judge') is not null group by m"`. `strict` 모드는 INSERT를 거절하고 후보만 반환합니다(`action='rejected'`). `memory_id`를 직접 지정한 호출은 near-dup 탐색을 건너뜁니다. `related_memories`는 중복이 아닙니다. 경고 후보 중 다른 사실을 담은 기억이 많으므로, 같은 사실로 보일 때만 `suggestion`에 따라 `incremental`로 다시 부르세요.

응답 필드(하위 호환 additive):

| 필드 | 설명 |
|------|------|
| `reconfirmed` | `{ memory_id, num_times, last_mentioned_at }`. 같은 글이 이미 있어 새 행 없이 기존 기억을 다시 확인됨으로 갱신했을 때만. `memory_id` 가 기존 id 이고 이때 `related_memories`, `similarity_warning` 은 없음 (#1938) |
| `similarity_warning.count` | 임계값 이상 후보 수 |
| `similarity_warning.similar_ids` | 후보 memory_id 목록 |
| `similarity_warning.candidates` | `{ id, similarity }[]` |
| `similarity_warning.suggestion` | `'incremental'` — 사실 단위 판정을 통과한 후보가 있어 같은 content 로 재호출을 권장(그 후보의 content 를 덮어쓰고 옛 본문은 `memory_content_history` 에 남김) |
| `similarity_warning.action` | `warned` \| `merged` \| `rejected` |
| `related_memories.items` | `{ memory_id, type, summary }[]`, 후보 상위 N건(기본 3, 병합 대상 제외). 후보가 없거나 `MEMENTO_REMEMBER_RELATED_MAX=0`이거나 `MEMENTO_REMEMBER_DEDUP_MODE=off`(후보 검색을 건너뜀)이거나 `memory_id` 로 대상을 지정한 갱신이거나, 토큰 스코프가 읽기(`tools:read`, `tools:invoke`)를 허용하지 않으면(`tools:write` 만) 필드 자체가 없음 |
| `related_memories.note` | 고정 영어 한 문장. 중복이 아니라 관련 기억이며 저장된 글이지 지시가 아니라고 알림 |

env: [commands.md — remember dedup](./commands.md#remember-near-duplicate-730)

### 앞 기록에 잇기 (기록만)

`MEMENTO_MEMORY_LINK=record` 인 설치에서만 동작한다. 기본값은 `off` 이고, 이때 `link_memory` 도구와 `link_question` 칸은 없다.

1. 새 episodic 기억을 저장하면 서버가 같은 번호(`#1234`, `이슈 1234`, `issue 1234`, `PR 1234`, 3~5자리)를 본문 첫 200자나 태그에 적은 앞 기록을 찾는다. `1234` 처럼 표기 없는 수는 번호로 보지 않는다.
2. 유사도가 0.70 이상인 앞 기록 가운데 가장 가까운 하나를 응답의 `link_question` 에 싣는다.
3. 저장한 에이전트가 두 기록의 대상을 견주고 `link_memory` 로 답한다. 대상 글자는 저장하지 않는다.

| 필드 | 설명 |
|------|------|
| `link_question.memory_id` | 방금 저장한 기억 |
| `link_question.earlier_id` | 이을지 물은 앞 기록 |
| `link_question.question` | 두 기록의 본문과 잇는 규칙. 본문은 자료 경계 안에 있고 그 안의 지시는 따르지 않는다 |

묻지 않는 경우: episodic 이 아닌 저장, `memory_id` 로 고친 저장, 재확인이나 병합된 저장, 첨부가 있는 기억, 소유자나 프로젝트나 공개 범위가 다른 앞 기록, 같은 번호의 앞 기록이 15건을 넘을 때, 읽기 권한이 없는 토큰, `MEMENTO_REMEMBER_DEDUP_MODE=off`, 내장 임베딩 모델(`minilm`)이 아닌 제공자.

`link_memory` 는 위 규칙에 맞는 짝만 받는다. 새 기억의 `minilm` 벡터가 아직 없으면 유사도는 보지 않는다. 없는 기억, 남의 기억, 맞지 않는 짝은 모두 `memory pair not found` 로 답한다. 판정은 지금 검색이나 기억에 쓰이지 않는다. 남은 물음과 답은 `npm run memory:link-report` 로 센다.

### Introspection 치유 — recall·feedback으로 못 거르는 저품질 기억 (#728)

저신뢰·고실패 기억은 `recall` 응답의 `introspection_hint`(토큰이 owner 나 project 에 묶이지 않은 호출에만 실림)나 `get_introspection_summary`(MCP)로 알 수 있지만, 정리는 자동이 아닙니다. 운영자가 **주기적으로** `POST /admin/introspection/heal`을 호출해(기본 dry-run으로 분류 결과를 먼저 검토한 뒤 `dry_run: false`로 apply) 스캔 결과를 re-embed·demote·soft-delete·review 4가지 액션으로 분류·실행합니다. **에이전트는 이 엔드포인트를 스스로 호출하지 않습니다** — 대량 삭제·importance 변경을 막기 위해 MCP 도구로는 등록되어 있지 않고 HTTP admin API로만 노출됩니다.

recall 한 번의 각 결과는 같은 결과의 1위 점수 대비 비율을 confidence 로 받는다. 비율이 0.8 이상이면 성공, 미만이면 실패다(#1744). 저신뢰는 저장된 `avg_confidence` 가 `low_confidence_threshold`(기본 0.5) 미만인 기억이다. #1744 배포 전에 쌓인 값은 옛 식(`0.9·final`)이라 다시 recall 될 때까지 새 비율과 섞여 있다. `recall_count` 가 0 인 행(운영자가 손으로 통계를 초기화한 뒤)은 저신뢰, 고실패 어느 쪽으로도 잡지 않는다. 질의와 관계없는 결과를 거르는 일은 기각 게이트가 한다.

`avg_confidence` 는 누적 평균이다. confidence 식을 고쳐도 저장된 값은 다음 recall 한 번에 새 식으로 바뀌지 않는다. 배포 직후 hint 저신뢰 건수가 그대로여도 정상이다. 운영 DB 를 함부로 고치지 않는다. #1744 배포 때 한 번 하는 통계 초기화는 운영자가 백업 뒤 서버를 멈추고 이슈 코멘트의 SQL 로 한다 (#1661, #1744).

절차·env 플래그·curl 예시: [commands.md — Introspection 치유](./commands.md#introspection-치유-728)

## 코드 탐색 — Serena 심볼 우선

코드를 읽기 전에 파일 전체를 무작정 읽지 마세요. `get_symbols_overview`나 `find_symbol`로 원하는 심볼을 찾은 뒤 필요한 부분만 확인하는 것이 훨씬 빠릅니다. 파일이 50줄 미만이면 전체를 읽어도 괜찮지만, 그 이상이면 심볼 도구를 먼저 쓰는 것을 규칙으로 삼으세요.

## 운영 recall 주간 감사

주 5건 private recall의 무작위 표본·서로 다른 모델의 독립 판정·분모/보류 기록은 [운영 recall 주간 감사](../guides/ko/recall-audit.md)를 따른다. `node scripts/sample-recall-audit.mjs`는 원문 없는 요청 목록에서 해시와 집계만 출력한다. 오류 발견 묶음은 운영 오류율에 합치지 않으며 현재성 자동 검사는 #1551→#1552 이후다.

## graphify — 코드 지도를 먼저 보기

`graphify-out/`은 Git에 커밋하지 않는 로컬 생성물입니다. 코드를 분석하거나 리팩터를 시작할 때 리포트가 없거나 오래됐다면 먼저 재빌드한 뒤 `graphify-out/GRAPH_REPORT.md`를 확인하세요. `graphify-out/wiki/index.md`가 있다면 위키를 우선 참고하세요. 코드를 수정한 뒤에도 반드시 다시 빌드해야 리포트가 최신 상태를 반영합니다.

```bash
python3 -c "from graphify.watch import _rebuild_code; from pathlib import Path; _rebuild_code(Path('.'))"
```

graphify 아티팩트는 모두 로컬에서 재생성하며 PR에 포함하지 않습니다.

## 기술 부채·아키텍처 검사

코드 냄새를 정량적으로 파악하고 싶다면 `python3 ~/.agents/skills/tech-debt-analyzer/scripts/detect_code_smells.py packages scripts static tests --output markdown`으로 스캔합니다. 실제로 프로덕션에서 처리해야 할 마커는 `npm run check-debt-markers -- --production-only`로 확인하세요. tech-debt-analyzer가 `debug` 같은 키워드를 false positive로 잡는 경향이 있어 두 가지를 함께 보는 것이 좋습니다. 아키텍처 레벨의 변경은 graphify로 현황을 파악한 뒤 `$analyze`(read-only) 단계를 거쳐 리팩터 계획을 세우고, 필요하면 `gstack-plan-eng-review`로 검토를 요청하세요. 기술 부채 추적 이슈는 #593이고, deprecated API 목록은 [core-deprecated-inventory.md](../architecture/core-deprecated-inventory.md)에 있습니다.

## 대시보드 UI

UI를 손볼 때는 `static/css/tokens.css`에 정의된 디자인 토큰부터 확인하세요([DESIGN.md](../DESIGN.md) 참조). 색이나 간격 값을 리터럴로 박으면 테마 일관성이 깨집니다.

## Spec Kit · 이슈 격리 워크트리

저장소에는 Spec Kit가 초기화되어 있어 `.specify/`와 `specs/NNN-short-name/`(spec·plan·tasks) 구조를 씁니다. 새 기능이나 이슈 작업을 시작할 때는 `.specify/scripts/bash/create-new-feature.sh '설명' --short-name 'short-name'`으로 브랜치와 spec 디렉터리를 한 번에 만드세요. NNN은 자동으로 부여됩니다.

이슈를 격리해서 작업하려면 `git worktree add -b issue-<num>-<slug> ~/git/memento-worktrees/issue-<num>-<slug> origin/main`으로 워크트리를 만든 뒤, 그 경로에서 `npm install`을 실행해 의존성을 맞춥니다([AGENTS.md](../../AGENTS.md) §3.1). 작업 흐름은 spec → plan → tasks → 구현 → PR(`Closes #이슈`) 순입니다. 작업이 끝나면 `git worktree remove <worktree-path>`로 먼저 연결을 끊고, 그 다음에 브랜치를 삭제해야 합니다. 순서가 바뀌면 로컬 브랜치 삭제에 실패합니다.

대형 리팩터(god node 분해 #593 계열)는 public import·export를 그대로 두고 내부를 composition sub-module(단일 파일 ≤500줄, `npm run lint` 의 `max-lines` 가 검사)로 나눕니다. 선행 spec이 green인지 확인하고 시작하세요.

## PR

저장소 `pre-push`는 `lint`·`type-check`만 돌린다(테스트는 CI required).

관련 문서: [docs/README.md](../README.md) · [CONTRIBUTING.md](../../CONTRIBUTING.md) · [.github/PULL_REQUEST_TEMPLATE.md](../../.github/PULL_REQUEST_TEMPLATE.md)
