# 검색 랭킹 공식

Memento의 검색 결과 정렬은 아래 가중합 공식으로 점수를 계산합니다. 가중치는 `config/ranking-weights.toml`에서 읽어 옵니다.

```
S = α·relevance + β·recency + γ·importance
  + ζ_fb·(feedback_norm − 0.5) + θ·process_attribute_fit
  + procedural_boost
```

가중합 뒤에 `calculateFinalScore`가 `procedural_boost`와 `θ·process_attribute_fit`를 더한다(`search-ranking-composite.ts`). `θ` 기본은 `ranking-weights.toml`의 `theta = 0.10`이고, `process_attribute_fit`가 없으면 그 항은 0이다. `α`(0.45)·`β`(0.20)·`γ`(0.20)·`ζ_fb`(0.05)는 toml과 같다.

검색 품질 튜닝 방법은 [recall-performance-tuning.md](../guides/ko/recall-performance-tuning.md)에서 다룹니다.

## 벡터 similarity 계약: cosine (Issue #713)

`relevance`에 들어가는 벡터 유사도는 **cosine similarity** 하나로 고정돼 있습니다. 모든 sqlite-vec 가상 테이블은 `vec0(embedding float[N] distance_metric=cosine)`로 생성되며, metric을 생략하면 sqlite-vec 기본값인 L2가 적용되어 계약이 깨집니다. 대상 테이블은 제공자별 `memory_item_vec_{tfidf,minilm,openai,gemini,mock}`이고, tfidf·lightweight 는 512차원 `memory_item_vec_tfidf` 를 함께 쓴다. 레거시 `memory_item_vec` 는 마이그레이션 056에서 제거했다. 정의는 `packages/memento-core/src/infrastructure/database/sqlite/vec-schema.ts`의 `VEC_TABLES` 하나에서만 관리합니다. `schema.sql`(신규 DB)과 마이그레이션 041 이 이 정의를 따릅니다.

검색 결과 매핑은 `similarity = clamp(1 − cosine_distance, 0, 1)`입니다. cosine distance는 [0, 2] 범위이므로 양의 비례 벡터는 similarity 1.0, 직교는 0, 반대 방향(distance 2)은 하한 clamp로 0이 됩니다. 앵커 slot threshold(0.745/0.649/0.566)도 이 cosine similarity 기준입니다.

**질의 점수 사상 (#1729)**: 로컬 임베딩 모델(`minilm`)의 질의-기억 코사인은 `mapQueryScore` 가 `clamp01(a × s + b)`(`LOCAL_EMBEDDING_MODEL.queryScoreMapping`, 지금 a=1.9943, b=-0.6838)로 검색 상수가 맞춰진 척도에 옮깁니다. 하이브리드 벡터 임계 0.38 과 high_vector 0.8 은 사상한 점수와 비교합니다. 다른 제공자 점수와 기억끼리 비교(중복 판정, 군집, 이웃, 앵커 slot)는 raw 코사인입니다.

**척도 변경 이력 (issue #806, 2026-08-29)**: 이 날짜 이전의 하이브리드 벡터 채널은 제공자별 결과셋의 min-max로 점수를 다시 늘려 반환했고(최상위가 사실상 항상 1.0), 대체 경로는 거리값을 유사도 필드에 담아 방향이 반대였습니다. 두 결함을 교정해 반환값은 위 계약(`clamp(1 − cosine_distance, 0, 1)`)을 그대로 따릅니다. **해석 기준이 달라집니다**: 교정 후에는 관련 있는 결과도 실제 근접도를 반영해 낮은 값에 놓일 수 있으며, 낮아진 숫자는 검색 실패가 아니라 정직한 값입니다. 결과 수는 under-fill이 채우므로 거의 유지되고 달라지는 것은 점수 분포입니다. 교정 전후 기록은 `getRankingVersion()` 해시로 구분됩니다(`HYBRID_SEARCH.VECTOR_SCORE_SCALE`가 payload에 포함됨). 이전에 저장된 점수 스냅샷은 옛 척도이며 마이그레이션·백필은 수행하지 않았습니다.

vec 인덱스 적재량을 점검할 때는 raw provider 행 수와 1:1로 비교하면 안 됩니다. 각 테이블의 트리거 조건(`embedding_provider` + `dimensions` + `projection_type = 'native'`, legacy 384 테이블은 `embedding_provider IN ('tfidf', 'lightweight') AND dimensions = 384 AND projection_type = 'native'`)을 그대로 쓰는 `checkVecCardinality()`를 사용하세요.

## FTS5 BM25 계약 (Issue #787)

SQLite FTS5 `rank`(기본 bm25)는 **낮을수록 더 좋은 매치**이고 값은 **음수일 수 있습니다**. 빈 쿼리·LIKE fallback SQL은 `0 as fts_rank`를 쓰므로 `0`은 BM25 없음(lexical relevance)입니다.

텍스트 후보 SQL은 `ORDER BY fts_rank ASC, m.created_at DESC LIMIT ?`입니다. `applyRanking`은 유한이고 0이 아닌 rank를 `1 / (1 + exp(rank / T))`로 (0, 1) relevance에 올려 **그 값을 레인 `score`로 그대로** 넘깁니다(Issue [#1393](https://github.com/jee1/memento/issues/1393)). BM25가 없으면 lexical relevance만 씁니다. recency·importance·feedback는 융합(`HybridResultRanker`)에서 한 번만 가중합합니다. 예전에 레인이 `(0.7·bm25 + 0.3·composite)×factBoost`를 `textScore`로 넘기면 융합에서 recency·importance가 이중 반영되고 `textScore`가 1을 넘었습니다. `ftsRank > 0`만 BM25로 보거나 raw rank를 `ftsRank * 0.7`로 섞으면 음수 매치가 빠지거나 점수가 뒤집힙니다. `text_lane_score: relevance_only`는 `getRankingVersion()` 해시에 포함됩니다.

시그모이드에는 온도 `T`가 들어갑니다(`1 / (1 + exp(rank / T))`, Issue [#1079](https://github.com/jee1/memento/issues/1079)). `T`는 `config/ranking-weights.toml`의 `[fts_relevance].temperature`(기본 10)이며 `getRankingVersion()` 해시에 포함됩니다. `T = 1`이면 시그모이드의 변곡점이 `rank = 0`에 놓이는데 그 값은 "BM25 없음" 센티넬이라 실제로는 나오지 않습니다. 실측 rank 구간(-19.8 ~ -2.4)이 전부 포화 꼬리에 들어가 동적 범위가 0.083으로 뭉개지고, BM25 순위 전체가 importance 항보다 7.7배 약해져 결과 순서가 사실상 질의 독립이 됩니다. `T = 8~12`가 평탄역이라 10을 씁니다.

FTS 쿼리 combinator는 `search-engine-fts-query.ts`에서 **짧은 구간과 긴 구간 모두** 내용어를 `OR`로 결합하고, 결합 문자(`\p{M}`)를 빼고 센 길이가 `HYBRID_SEARCH.FTS_MIN_PREFIX_STEM_LENGTH`(기본 2) 이상이면 FTS5 접두(`term*`)를 붙입니다(Issue [#807](https://github.com/jee1/memento/issues/807)). 긴 구간은 `FTS_MAX_TOKENS_FOR_OR`(8)개만 사용합니다(고르는 순서는 아래 문단). 상한 뒤 낱말마다 조사를 뗀 꼴을 OR 로 더합니다(조사 40개, 떼고 남은 어간 2자 이상, 한글로 끝나는 낱말만, 최대 16개, 같은 FTS 낱말은 하나만). unicode61 이 어절을 통째로 색인해 `객체를*` 이 `객체` 와 맞지 않기 때문입니다. `fts_query_particles` 가 `getRankingVersion()` 해시에 들어갑니다(Issue [#1821](https://github.com/jee1/memento/issues/1821)). `config/ranking-weights.toml`은 이 이슈에서 재튜닝하지 않습니다.

검색어에는 모든 언어의 글자(`\p{L}`), 숫자(`\p{N}`), 결합 문자(`\p{M}`)를 남기고 나머지는 빈칸으로 바꿉니다. 글자에 붙지 않은 결합 문자(이모지 변형 선택자)와 한글 낱자(U+3130~U+318F, `ㅋㅋ`)는 뺍니다. 라틴, 한글 밖의 글자가 섞인 낱말(`Dockerの再起動方法`)은 낱말을 그대로 두고 그 안의 라틴/한글/숫자 토막(2자 이상, `Docker`)을 바로 뒤에 더합니다. 검색어에 이미 있거나 앞에서 더한 토막은 다시 더하지 않습니다. unicode61 색인과 접두 검색이 낱말 첫머리만 맞추기 때문입니다. 조사 목록의 조사와 목록에 적은 겹친 꼴만으로 된 토막(나라 이름이기도 한 「이란」은 남깁니다), 조사를 떼면 FTS5 연산자(`AND`/`OR`/`NOT`)가 되는 토막은 더하지 않습니다. 색인이 여러 조각으로 끊는 낱말(결합 문자가 많은 힌디어, 태국어 낱말 등)은 앞 16자까지만 써서 낱말 하나가 8조각을 넘는 구(phrase)가 되지 않게 합니다. 검색어 하나에서 살펴보는 토막은 256개까지입니다. 토막도 불용어 거르기와 8개 상한을 지나며, 상한에 걸리면 라틴/한글/숫자만인 낱말, 그 밖의 글자 낱말, 글자가 든 토막을 낸 원래 낱말 순서로 남깁니다. 거부 게이트의 구간 고르기(`select-passage.ts`)도 같은 낱말을 만들고, 검색어 순서로 32개까지 씁니다. `fts_query_scripts` 가 `getRankingVersion()` 해시에 들어갑니다(Issue [#2165](https://github.com/jee1/memento/issues/2165)).

## 입력 글의 유니코드 정규화 (NFC)

같은 글도 NFC(「한」 한 글자, 「é」 한 글자)와 NFD(자모 ㅎ ㅏ ㄴ 세 글자, e 와 결합 부호) 두 꼴로 들어온다. macOS 파일 이름, macOS 에서 만든 PDF 의 글, 그런 이름을 붙여 넣은 글이 NFD 다. unicode61 토크나이저는 NFD 한글을 자모 토큰으로 색인해 NFC 검색어와 서로 맞지 않는다. 라틴 악센트는 `remove_diacritics` 가 두 꼴을 같은 토큰으로 접어 FTS 에서는 갈리지 않는다. 내용 해시, 같은 글 재확인, tfidf 임베딩(NFD 한글은 영벡터)은 두 꼴 모두 갈린다. 로컬 임베딩 모델은 토크나이저가 정규화해 두 꼴의 코사인이 1.0 이다.

- 들어오는 글은 공용 함수 `shared/utils/unicode-nfc.ts` 의 `toNfc` 와 `toNfcInput` 으로 NFC 로 맞춘다. 거는 자리는 `executeTool`(MCP stdio, HTTP `/mcp`, `/tools` 의 모든 도구 인자), 에이전트 경로의 `project_id`(`nfcAgentProjectIds`), `MEMENTO_API_TOKENS` 의 `project_id`, 두 검색 엔진의 검색어 입구(`HybridSearchEngine.search`, `SearchEngine.search`), 개인 비서 승인 저장(`ToolContextRememberPersistenceAdapter`), 에이전트 승격과 세션 요약 저장(`agent-integration-promotion-store.ts`), 첨부 변환 글, 받아쓴 글이다.
- NFKC 는 쓰지 않는다. ㈜, 전각 문자, 위첨자를 다른 글자로 바꾼다. NFC 도 CJK 호환 한자(한국어 한자 변환이 내는 읽기별 한자)와 Ω(U+2126), Å(U+212B), K(U+212A) 같은 기호(KS X 1001 기호 입력)를 다른 코드 포인트로 바꾼다. macOS(HFS+) 정규화와 같은 구간(U+2000~U+2FFF, U+F900~U+FAFF, U+2F800~U+2FAFF)은 그대로 두고 나머지만 맞춘다. 판정에만 쓰는 NFKC 네 곳(`remember-merge-judge.ts`, `attachment-path-chars.ts`, `attachment-layer-lines.ts`, `knowledge-context-bundle-text.ts`)은 같은 파일의 `normalizeText` 로 건다.
- 한 글자에 이어 붙는 결합 문자는 30개까지 맞춘다(UAX #15 Stream-Safe 와 같은 수). 30개를 넘는 구간은 받은 그대로 저장하고 비교하며, 구간 앞뒤의 글은 맞춘다. 로컬 임베딩 토크나이저에는 구간마다 앞의 30개만 넣는다(저장된 글은 바꾸지 않는다). core 소스에서 `normalize('NF…')` 를 직접 부르면 ESLint 가 막는다.
- 받은 바이트 그대로 두는 값: 첨부 `path`(Linux 에서 NFD 이름 파일은 NFC 이름으로 열리지 않는다. 저장하고 보여 주는 경로도 디스크의 이름 그대로)와 다른 표의 행과 같음(=)으로 맞추는 식별자(`owner_id`, `agent_id`, `session_id`, `source_session_id`, `process_id`, 마이그레이션 080 이 고쳐 쓰지 않는 표에도 있다). `project_id`, `key`, `tags`, `workflow_name`, `skill_name` 은 080 이 옛 행을 고쳐 쓴 뒤로 입력도 NFC 로 맞춘다(#2028). JSON 을 직렬화한 글로 받는 값(`steps`, `trigger_conditions`, `reflection_notes`)은 `toNfcJsonText` 로 문자열 토큰만 맞추고 숫자, 키 순서, 중복 키, 공백은 바이트 그대로 둔다(다시 직렬화하면 `12345678901234567890` 과 `1e400` 이 바뀌고 중복 키가 합쳐진다). 글 전체에 글자 단계 NFC 를 걸면 `\n` 같은 이스케이프와 뒤 결합 부호가 합쳐져 JSON 이 깨진다. JSON 이 아닌 값은 글자 단계로 맞춘다.
- #2026 전에 NFD 로 저장된 행은 마이그레이션 `080-nfc-rewrite-legacy-nfd`(#2028)가 NFC 로 고쳐 쓴다. 칸은 기억의 본문, tags, source, project_id, task_goal, workflow_name, skill_name, steps, trigger_conditions, reflection_notes 와 core, vault 의 key, value, 에이전트 승격 후보의 본문, `agent_session` 과 `memory_supersede_candidate` 의 project_id 다. 도우미는 `shared/utils/legacy-nfd-rewrite.ts` 하나이고 `memory:import` 도 가져온 행에 같은 함수를 쓴다(백업 복원은 바이트 그대로라 옛 NFD 행이 들어온다). JSON 칸은 `toNfcJsonText` 로 문자열 토큰만 고친다(`\uXXXX` 로 쓴 NFD 포함). 숫자, 키 순서, 중복 키, 공백은 바이트 그대로 둔다. 바꿀 칸이 없는 행은 쓰지 않는다.
- 080 은 바뀐 행만 `UPDATE` 한다. FTS 행은 `memory_item_fts_update` 트리거가 다시 만들고, 본문이 바뀐 행의 임베딩은 `memory_item_embedding_content_update` 트리거가 지운 뒤 `embedding_reconciliation` 잡이 다시 만든다. 그 잡이 돌기 전까지 그 행은 벡터 검색에서 빠지고(텍스트 검색에는 나온다), 유료 임베딩 제공자(openai, gemini)를 쓰는 설치는 본문이 바뀐 행 수만큼 임베딩 호출 비용이 든다. 080 로그의 `memory_item_columns.content` 가 그 행 수다. e5 는 NFC 와 NFD 를 같은 벡터로 보지만(코사인 1), tfidf 는 NFD 한글이 영벡터라 다시 만든다. 본문 sha256 에 묶인 대체 판정 기록(`memory_supersede_candidate`, `memory_supersede_event` 의 숨김 유지, 거절)은 옛 해시와 같을 때 새 해시로 옮기고 후보의 project_id 도 고쳐, 같은 쌍을 다시 판정하지 않는다. 판정 실패 횟수(`memory_supersede_judge_failure`, 키가 두 본문에서 나온 `input_hash`)는 옮기지 않아 고쳐 쓴 쌍은 0 부터 다시 센다. 절차 실행 근거(`procedural_execution_evidence.content_sha256`)는 append-only 라 옮기지 못해 그 행의 근거는 새 본문과 맞지 않게 된다. NFC 로 바꾸니 같은 범위의 다른 행과 본문이 같아진 쌍은 지우거나 합치지 않고 수만 로그(`same_content_pairs`)에 남긴다. core, vault 키는 (agent_id, NFC 키) 묶음으로 판정한다. 같은 agent 에 NFC 키가 이미 있으면(vault 는 어느 version 이든) NFD 키 사슬은 키를 그대로 두고 값만 고친다. 그 행 id 는 로그 `*_kept_key_ids` 에 남는다. key 입력은 NFC 로 맞추므로 이 행은 key 로 찾을 수 없어 id 로 정리한다. core, vault 의 `updated_at` 은 갱신 트리거가 마이그레이션 시각으로 바꾼다. 승격 후보의 `fingerprint` 는 받은 관찰 글에서 다시 계산되는 값이라 그대로 둔다. 자동 병합 이력(`memory_content_history`, 감사용으로 검색과 판정, 내보내기에 쓰지 않는다)의 옛 본문과 해시는 고쳐 쓰지 않아 NFD 그대로 남는다. 이 버전을 둔 채 백업만 되살리면 다음 기동에 080 이 다시 돈다. 되돌리려면 이전 버전으로 내린 뒤 마이그레이션 전 자동 백업(DB 파일 옆 `backups` 폴더. npm, CLI 기본은 `~/.memento/backups`, docker 는 마운트한 data 폴더 안)을 되살린다. 이전 버전은 080 뒤 DB 도 그대로 연다.
- 080 뒤로 검색과 같은 글 재확인은 NFC 한 꼴만 본다. FTS 질의의 NFD 항, NFC 항 rank 를 따로 매기던 CTE, LIKE 대체 경로의 NFD 꼴, 같은 글 재확인과 절차 병합 후보 조회의 두 꼴을 지웠다. `getRankingVersion()` 의 `fts_query_unicode_forms` 는 `nfc_only` 로 바꿔 #2026 전, #2026 과 다른 버전이 된다(#2028). 승격 글 비교(`comparablePromotionContent`), 저장된 `trigger_conditions` 비교(recall 필터와 procedural 부스트), `workflow_name`, `skill_name` 부스트 비교, 절차 병합 유사도(`calculateSimilarity`), near-duplicate 3-gram 겹침(`lexicalOverlap`)은 양쪽을 NFC 로 맞춘 뒤 비교한다. 받은 그대로 두는 관찰 글이 NFD 로 들어오기도 하기 때문이다.
- agent-integration 캡처(observation)는 원문과 `payload_sha256` 을 함께 두는 기록이라 그대로 저장하고, 승격 후보와 세션 요약을 저장할 때 NFC 로 맞춘다. `memento-client` 의 요청은 서버 `executeTool` 에서 맞춘다. consolidation 요약, reflexion 기록, procedural 되돌리기처럼 `executeTool` 밖에서 본문을 쓰는 길은 저장된 본문에서 나온 글이나 옛 판을 그대로 옮기므로 따로 걸지 않는다.

자기 DB 에 NFD 꼴 행이 있는지 읽기 전용으로 센다(080 을 돌린 뒤에는 NFC 로 못 합치는 글만 남는다). 080 이 고쳐 쓰는 칸(기억의 본문, tags, source, project_id, task_goal, steps, reflection_notes, workflow_name, skill_name, trigger_conditions 와 core, vault 의 key, value) 가운데 한글 자모 U+1100~U+11FF 나 결합 부호 U+0300~U+036F 가 든 행을 표마다 센다. NFC 로 못 합치는 옛 한글이나 드문 결합 부호도 세므로 후보 수다:

```bash
sqlite3 -readonly ~/.memento/data/memory.db "SELECT 'memory_item', count(*) FROM memory_item WHERE content GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR tags GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR source GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR project_id GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR task_goal GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR steps GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR reflection_notes GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR workflow_name GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR skill_name GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR trigger_conditions GLOB '*[ᄀ-ᇿ̀-ͯ]*' UNION ALL SELECT 'core_memory', count(*) FROM core_memory WHERE key GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR value GLOB '*[ᄀ-ᇿ̀-ͯ]*' UNION ALL SELECT 'knowledge_vault', count(*) FROM knowledge_vault WHERE key GLOB '*[ᄀ-ᇿ̀-ͯ]*' OR value GLOB '*[ᄀ-ᇿ̀-ͯ]*'"
```

WAL 이 남은 DB 는 `-readonly` 로 열리지 않기도 한다. 그때는 `~/.memento/backups/` 의 사본에 돌린다.

## Importance signal scale (Issue #1082)

`calculateImportance`는 pinned·type 부스트를 반영한 **raw** 중요도를 만든 뒤, `config/ranking-weights.toml`의 `[importance_signal].scale`로 0.5 중심 압축을 적용합니다.

```
scaled = clamp(0.5 + (raw − 0.5) × scale, 0, 1)
```

`scale = 1`이면 raw를 그대로 쓰고, `scale = 0`이면 전 후보가 0.5로 평탄화됩니다(진단용 상한이지 운영 제안이 아님). benchmark-v3에서 γ·importance 실현 폭이 relevance보다 넓어 macro MRR 게이트가 깨지는 문제를 막기 위해 기본 `scale`은 벤치마크로 고정합니다. 하이브리드·FTS 경로 모두 `SearchRanking.calculateImportance`를 거치며 raw `importance` 컬럼을 랭킹에 직접 넣지 않습니다. `scale`은 `getRankingVersion()` 해시에 포함됩니다. semantic-memory `calculateImportance`(confidence 감쇠)는 이 경로와 별개입니다.

## Recency signal scale (Issue #1175)

`calculateRecency`가 만드는 **raw** 최근성에 `config/ranking-weights.toml`의 `[recency_signal].scale`로 0.5 중심 압축을 적용합니다.

```
scaled = clamp(0.5 + (raw − 0.5) × scale, 0, 1)
```

`scale = 1`이면 raw를 그대로 쓰고, `scale = 0`이면 전 후보가 0.5로 평탄화됩니다(진단용 상한이지 운영 제안이 아님). `scale = 1`에서는 β·recency 실현 폭이 융합 relevance 폭을 덮어, 텍스트 레인이 1~5위로 올린 정답이 융합 top-10에서 전멸합니다.

압축과 반감기는 `SearchRanking.calculateRecency` **한 곳**에서 정해집니다. 융합 레인(`HybridResultRanker`)도 이 메서드로 위임합니다 (#1178 이전에는 융합 레인이 자체 구현이라 양쪽을 따로 고쳐야 했고, 반감기도 텍스트 레인만 타입별이었습니다). 반감기는 `search-ranking-signals.ts`의 `RECENCY_HALF_LIFE_DAYS = 30` 하나이고 타입과 무관합니다. 타입별 반감기(`semantic` 180일 등)를 융합에 넣으면 recency가 타입 사전확률이 되어 `benchmark-v3` `incident_ops` MRR이 0.7143 → 0.3741로 게이트를 깹니다. 타입 가산은 `getTypeBoost`가 importance에서 맡습니다.

`scale`은 `getRankingVersion()` 해시에 포함됩니다. forgetting 도메인의 자체 `calculateRecency`는 이 경로와 별개입니다.

## usage 항과 duplication_penalty 항 (제거, Issue #1181·#1694)

예전 공식은 `δ·usage − ε·duplication_penalty` 두 항을 더 가졌습니다. 둘 다 순위를 바꾸지 못했습니다. `usage` 는 모든 후보에 같은 상수 `min(1, ln2/10)`(≈ 0.069)였고(#1181 이전에는 마지막 접근 시각을 읽어 질의와 무관한 배치 시각이거나 반환된 기억이 다음 질의에서 더 가산받는 자기강화 루프였습니다), `duplication_penalty` 는 융합 레인에서 0 고정이었습니다. 사용 빈도 컬럼 `view_count`·`cite_count`·`edit_count` 도 쓰는 코드가 없습니다.

#1694 에서 두 항, `[ranking_weights].delta`·`.epsilon`, 두 knob, `calculateUsage`·`calculateDuplicationPenalty` 와 `score_breakdown` 의 `usage`·`duplication_penalty` 필드를 지웠습니다. 순서는 그대로이고 절대 점수는 기본 `delta = 0.10` 기준으로 모든 후보에서 0.00693(= 0.10·ln2/10) 내려갑니다. 절대값 0.5 와 비교하는 두 곳(지침 주입 훅 `directives/select.ts` 의 `minFinalScore`, 메타 기억 `meta-memory-service.ts` 의 `isItemSuccess`)은 같은 식으로 하한을 내렸습니다. 메타 기억 쪽은 #1744 에서 `isItemSuccess` 를 지우고 같은 결과의 1위 점수 대비 비율로 판정합니다.

실제 사용 빈도나 중복 감점을 되살릴 때는 `delta`·`epsilon` 이름을 다시 쓰지 말고 새 이름으로 추가하십시오. 옛 TOML 에 남은 `delta = 0.10` 이 조용히 되살아납니다. 되살릴 때는 두 레인이 같은 신호를 쓰게 하십시오.

## Consolidation 블렌드 (제거, Issue #1184·#1244)

`α` 항의 relevance 는 순수 관련성입니다. 예전에는 `(1 − w)·relevance + w·consolidation_score` 로 섞였고, `consolidation_score` 를 `recall`·`memory_injection` 이 반환한 후보마다 다시 기록해 한 번 반환된 기억이 다음 질의에서 가산을 받는 자기강화 루프가 생겼습니다(운영 실측: 1회 호출 뒤 top-10 전원 0.28 → 0.6225). #1184 에서 `w` 기본값을 0 으로 내렸고, v2.0.0(#1244)에서 블렌드·점수 계산·배치 잡·`CONSOLIDATION_SCORE_ENABLED`·`consolidation_score`/`g_value` 컬럼을 모두 제거했습니다. TOML 에 남은 `[ranking_weights].consolidation` 키는 기동 때 경고 한 줄과 함께 버려집니다(#1694 이후 `delta`, `epsilon`, `zeta` 도 같습니다).

## Relation 가중치 (제거, Issue #1185·#1245)

예전 `ζ·relation_weight` 항은 후보의 `memory_relation` 관계 수·confidence 로 가산했습니다. 관계 수는 질의와 무관한 문서 출처 prior 라서 정답 순위를 뒤집었습니다. 운영 `recall`(고성 왕곡마을 클리핑, top-20)에서 ζ 0.15 일 때 관계 많은 비정답이 정답 2건을 앞질렀고, ζ 0 에서는 정답 4건이 1~4위였습니다. #1185 에서 기본값을 0 으로 내렸고, v2.0.0(#1245)에서 항과 `[ranking_weights].zeta`·`[relation_weights]` 설정을 제거했습니다. 남은 키는 무시됩니다. 관계 정보는 검색 엔진이 `includeRelations` 로 요청받을 때만 결과에 붙습니다.

## Relevance signal scale (Issue #1180)

`hybridFusionRelevance`가 만드는 **raw** 융합 관련성에 `config/ranking-weights.toml`의 `[relevance_signal].scale`로 0.5 중심 스케일을 적용합니다. `[importance_signal]`·`[recency_signal]`은 압축용이라 `scale ≤ 1`이지만, 이 값은 **1을 넘을 수 있습니다**.

```
scaled = clamp(0.5 + (raw − 0.5) × scale, 0, 1)
```

`scale = 1`이면 raw를 그대로 쓰고(#1180 이전 동작), `scale = 0`이면 전 후보가 0.5로 평탄화됩니다(진단용 하한이지 운영 제안이 아님). 확장이 필요한 이유는 융합 관련성의 **하한**입니다 — 기각 게이트가 0.02~0.06을 준 무관 문서도 융합 관련성은 0.43 수준에 머물러, α의 명목 가중치 0.45 중 순위를 가르는 몫이 이미 압축된 β·recency와 γ·importance의 합과 비슷해집니다. 운영 코퍼스 10,535건 실측에서 정답의 relevance 우위는 0.0612인데 recency·importance 열위 합이 0.0766이라 순위가 뒤집혔습니다.

적용 지점은 **융합 레인(`HybridResultRanker.normalizeScores`) 한 곳**입니다. 텍스트 레인의 관련성은 BM25 rank 시그모이드(`[fts_relevance].temperature`, #1079)로 별도 동적 범위를 가지므로 이 scale을 걸지 않습니다. 진단 리포트(`report-search-results.ts`)는 raw 융합값을 그대로 보여 줍니다.

지금 값은 `1.5` 입니다(#1729). 로컬 임베딩 모델을 바꾸며 사상한 점수 폭이 달라져 `2.0` 이 과했고, held-out MRR 0.760 → 0.816 에 묶음별 하락이 없었습니다. 코드 기본값(`DEFAULT_CONFIG`)도 같은 `1.5` 라 toml 이 없는 설치도 같은 순위를 냅니다(#1759).

`scale`을 무한정 올릴 수는 없습니다. 앞 모델의 `benchmark-v3` macro 스윕(#1180)에서 `2.0`이 평탄부의 마지막 안전점이고 `2.5`부터 `incident_ops` MRR이 0.7143 → 0.5918로 내려가 `3.0`에서는 0.3954로 게이트가 깨집니다. 원인은 clamp입니다 — scale이 커지면 관련 후보가 전부 상한 1.0에 붙어 **정답끼리 동점**이 되고, relevance가 순서를 정하는 힘을 오히려 잃습니다. 확장은 압축과 달리 상한이 있습니다.

`scale`은 `getRankingVersion()` 해시에 포함됩니다.

## 주입 경로의 순위 출처 (Issue #1177)

`memory_injection`과 개인 지식 Agent가 공유하는 `buildKnowledgeContextBundle`은 하이브리드 엔진이 매긴 `finalScore` 순서를 **그대로** 씁니다. 요약 단계에서 raw `importance` 컬럼을 더해 재정렬하지 않고, 중복 그룹의 대표도 `finalScore`로만 고릅니다. 기각 게이트가 켜진 배포에서 `memory_injection`만 `MEMORY_INJECTION_ITEM_SCORE_MIN`(기본 0.5)으로 게이트 top-10 항목 점수를 한 번 더 거른다(#1682). 개인 지식 Agent 경로에는 적용하지 않는다. 긴 기억을 자를 때 질문 낱말이 많은 문장을 먼저 남기는 `MEMORY_INJECTION_QUERY_SENTENCES`(기본 false)도 `memory_injection` 에만 적용하며, 싣는 기억과 순서는 바꾸지 않는다.

`finalScore`는 이미 `γ·importance`를 포함하고 그 importance는 `[importance_signal].scale`로 압축됩니다(#1082). 공식 바깥에서 raw importance를 계수 1.0으로 한 번 더 더하면 그 압축이 무효가 됩니다 — 운영 코퍼스 10,535건 실측에서 `finalScore` 실현 폭은 0.068인데 raw `importance` 폭은 0.55로 **8배**라, 순서를 importance가 정하고 `finalScore`는 타이브레이커로 전락합니다.

importance를 순위에 더 반영하려면 `γ`나 `[importance_signal].scale`을 조정하는 것이 옳은 자리입니다. 주입 경로에 별도 정렬 키를 두지 마십시오.

## Hybrid fusion relevance (Issue #788)

combiner는 overlap 후보에 `textScore * textWeight + vectorScore * vectorWeight`를 넣습니다. `HybridResultRanker`의 relevance 슬롯은 이 값을 보존해야 합니다. `vectorScore || textScore`로 덮으면 벡터가 있는 순간 텍스트 증거가 사라지고, `0`도 결측으로 취급됩니다. importance/recency/feedback는 가중합의 다른 항이지 relevance에 다시 넣지 않습니다. text-only·vector-only는 해당 채널 점수 × 그 채널 가중치입니다.

## 레인 점수 채우기 (Issue #1021, #1814)

두 레인은 후보를 따로 뽑습니다. 텍스트 레인은 BM25 상위 `limit × 2` 건, 벡터 레인은 prefetch 와 under-fill 결과입니다. 한 레인에만 잡힌 후보에 다른 레인 점수가 없으면 결합기가 0 을 넣습니다. 「측정하지 않음」과 「측정했더니 0」은 다르므로, 융합 전에 빠진 쪽 점수를 채웁니다(`hybrid-vector-backfill.ts`).

- 텍스트 레인에만 잡힌 후보: 저장된 임베딩으로 벡터 유사도를 채웁니다(#1021). 벡터 레인과 같은 점수 사상과 길이 감쇠를 씁니다.
- 벡터 레인에만 잡힌 후보: 텍스트 레인과 같은 FTS5 질의(`buildFTSQuery`)로 그 후보들만 다시 매겨 BM25 시그모이드 점수를 채웁니다(#1814). FTS5 bm25 는 코퍼스 전체 통계로 계산하므로 같은 기억이면 텍스트 레인이 주는 점수와 같습니다. 질의 낱말이 하나도 맞지 않는 후보는 채우지 않아 0 으로 남습니다. 이 경우의 0 은 「측정했더니 0」입니다.

#1814 이전에는 벡터 전용 후보가 텍스트 몫(적응형 가중치에서 흔히 0.6)을 통째로 잃었습니다. limit 10 이면 텍스트 레인 후보가 20건이라, BM25 로 21위 아래인 기억은 벡터 1위여도 BM25 후보 20건 아래로 밀렸습니다. 사전 등록 54문항 측정(2026-11-21)에서 벡터 레인만 10위 안에 찾은 8문항 가운데 6문항이 이렇게 융합 상위 10 에서 빠졌습니다.

`filters.id` 가 있거나 FTS 실패 뒤 LIKE 폴백(`used_fts_query` 가 false)이면 텍스트 레인이 FTS 대신 lexical relevance 로 매기므로, 척도가 섞이지 않게 벡터 전용 후보의 BM25 채우기를 건너뜁니다(#1816). 채우기 방향은 `getRankingVersion()` 해시에 `lane_backfill: text_and_vector` 로 들어가 #1814 전후 텔레메트리가 섞이지 않습니다.

두 채우기는 융합 입력만 바꿉니다. 후보 집합, 레인 크기, 융합 식과 가중치는 그대로이고, `text_count`, `candidate_funnel.raw_text` 같은 진단 수치는 레인이 실제로 뽑은 결과만 셉니다.

## Hybrid vector threshold and under-fill (Issue #789)

하이브리드 벡터 fetch는 `threshold: 0`으로 prefetch(`limit * VECTOR_SEARCH_LIMIT_MULTIPLIER`, 상한 100)를 받습니다. funnel의 `thresholded_vector`는 `HYBRID_VECTOR_THRESHOLD`(0.38) 이상만 남깁니다. thresholded 개수가 `query.limit`보다 적으면 raw prefetch에서 유사도 내림차순으로 채워 fusion에 넣습니다(`VECTOR_UNDERFILL_FILL`). hashed TF-IDF가 0.38 아래에 있어도 gold가 fusion 전에 전부 사라지지 않게 하기 위함입니다. 0.38 숫자와 prefetch 배수는 LoCoMo ablation 전까지 유지하고, `config/ranking-weights.toml`은 재튜닝하지 않습니다. 이 상수는 `getRankingVersion()` 해시에 포함됩니다.

## Vector length decay (Issue #921)

짧은 기계 생성 문장(대략 20자대)의 mean-pooling 벡터가 관련 질의에서도 긴 정답보다 높은 원시 cosine을 받는 경우가 있습니다. 하이브리드 벡터 경로에서는 threshold / under-fill / fusion **직전**에 본문 길이 기반 소프트 감쇠를 곱합니다.

```
factor = min(1, len / (len + k))   # saturation_length(기본 80) 이상이면 1
effective_similarity = cosine_similarity × factor
```

`k`는 `config/ranking-weights.toml`의 `[vector_length_decay].characteristic_length`(기본 40)입니다. `saturation_length`(기본 80) 이상이면 계수를 1로 자른다. `enabled = false`면 감쇠를 끕니다. 생성 경로 최소 길이 하드 게이트는 쓰지 않습니다(#903에서 회귀). 감쇠 파라미터는 `getRankingVersion()` 해시에 포함됩니다. 계수 선정은 nightly quality before/after로 검증합니다. #934 이전 nightly 픽스처에는 5,000자 초과 문서가 없어 길이 편향을 관측할 수 없었고, minilm 벤치마크의 임베딩 지평선(약 1,024자)과 달리 감쇠는 전체 `content.length`를 씁니다 — 계측기는 합성 장문 코퍼스와 `top10_len` 리포트로 그 괴리를 보이게 합니다. #961: `npm run quality -- benchmark length-decay-sweep` 으로 k×arm×subset 스윕과 `long10pct`(>2,000자 top-10 점유율)를 재실행 가능하게 진단합니다(게이트 아님; arm=`vector_dom`은 실효 vector≈0.8/text≈0.2).

## 긴 기억의 창 섞기 (Issue #1827)

KNN 은 창 행(`window:N`)이 있는 기억을 가장 가까운 창 하나의 코사인으로 매깁니다(#1112 max-sim). 질의에 몰린 창 하나와 무관한 창 여럿으로 된 긴 기억은 그 창 하나만으로 짧은 정답과 같거나 높은 점수를 받습니다. 하이브리드 벡터 경로는 점수 사상과 길이 감쇠 **전에** 창 수가 `min_windows` 이상인 기억의 raw 코사인을 native(창 평균) 코사인 쪽으로 당깁니다(`vector-window-blend.ts`).

```
similarity = 창최대 − lambda × (창최대 − native)   # native 가 창최대 이상이면 그대로
```

`config/ranking-weights.toml` 의 `[vector_window_blend]` 가 `enabled`, `lambda`(기본 0.15), `min_windows`(기본 6)를 정합니다. `min_windows` 6 은 benchmark-v3 정답(창 4개 이하)과 긴 미끼(창 8개 이상) 사이 값입니다. 2026-11-20 운영 사본에서 창 6개 이상인 기억은 4건이라 운영 검색은 거의 바뀌지 않습니다. 텍스트 레인에만 잡힌 후보는 원래 native 코사인으로 채우므로(위 「레인 점수 채우기」), 긴 기억에서 두 레인의 점수가 같은 쪽으로 모입니다. 값은 `getRankingVersion()` 해시에 들어갑니다.

lambda 를 올리면 짧은 정답과 긴 미끼 사이는 더 벌어지지만, 정답이 긴 문서인 질의도 같이 깎입니다. 2026-11-23 측정에서 창 수 조건 없이 lambda 0.15 를 걸면 창 3개짜리 정답 문항(incident_ops 하나)이 2위에서 5위로 내려갔고, lambda 0.17 부터는 긴 미끼 검사 (A) 도달 검사가 깨졌습니다.

## 가중치 변경 미리보기와 PR (Issue #1584)

가중치는 운영에 바로 바꾸지 않고 `config/ranking-weights.toml` 을 고치는 PR 로만 바꿉니다.

1. **미리보기.** `npm run ranking:preview -- --changes '{"relevance_signal.scale":2.2}'` 가 현재 파일과 변경 적용본을 `benchmark-v3/split.json` 의 `dev_query_ids` 로만 평가합니다. held-out 쿼리는 실행하지 않습니다.
2. **PR.** `config/ranking-weights.toml` 을 고친 브랜치로 PR 을 엽니다. 머지와 배포 전까지 운영 값은 그대로입니다. 미리보기는 dev 기준이므로 held-out 결과는 PR 이 열린 뒤 CI 의 search-quality 검사가 봅니다.

채택 계약 평가셋(`adoption-ko-panel-v1`)은 대체 게이트 계약용이라 랭킹 미리보기에 쓰지 않습니다.

## 런타임 가중치 재로드 (Issue #667)

`β`·`γ` 같은 랭킹 계수는 `config/ranking-weights.toml`에서 읽히므로, 코드 배포 없이 TOML 파일만 수정해 계수를 바꿀 수 있습니다. 방법은 간단합니다. `MEMENTO_RANKING_WEIGHTS_PATH` 환경변수로 TOML 파일의 절대 경로를 지정하거나, 미설정 시에는 기본값인 `config/ranking-weights.toml`이 사용됩니다. 파일을 수정한 뒤에는 **Memento 프로세스를 재시작**해야 합니다. 가중치는 프로세스 기동 시 캐시되며 현재 hot reload는 지원하지 않습니다.

관계 MCP 도구·타입 표준은 [relation-graph-api.md](../api/ko/relation-graph-api.md)에, 관련 이슈는 GitHub [#657](https://github.com/jee1/memento/issues/657)에서 확인할 수 있습니다.
