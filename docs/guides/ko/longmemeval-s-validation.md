# LongMemEval-S 실제 데이터 검증

이 문서는 이슈 #483의 실제 LongMemEval-S retrieval 및 task-completion 검증 절차를 정의한다. 원본 데이터는 저장소에 포함하지 않는다.

## 출처와 라이선스

- 공식 코드: <https://github.com/xiaowu0162/LongMemEval>
- 공식 cleaned dataset: <https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned>
- 논문: <https://arxiv.org/abs/2410.10813>
- 코드 저장소 라이선스: MIT
- 데이터셋 카드 라이선스: MIT
- 고정 dataset revision: `98d7416c24c778c2fee6e6f3006e7a073259d48f`
- 확인한 공식 코드 revision: `9e0b455f4ef0e2ab8f2e582289761153549043fc`

라이선스와 revision은 2026-06-13에 확인했다. 취득 시점에 dataset card의 license가 여전히 MIT인지 다시 확인한다.

## 데이터 취득

Node.js 24 이상에서 다음 명령을 실행한다.

```bash
npm run quality -- longmemeval acquire
```

기본 저장 위치는 `.local/longmemeval/longmemeval_s_cleaned.json`이다. `.local/longmemeval/`은 gitignore 대상이며 원본을 커밋하지 않는다. 스크립트는 immutable Hugging Face revision URL에서 파일을 받고 같은 디렉터리에 다음 정보를 담은 `acquisition-receipt.json`을 생성한다.

- source URL과 revision
- SHA-256과 byte size
- dataset card와 license
- `vendored: false`

기존 파일은 자동 덮어쓰지 않는다.

## Retrieval 평가

```bash
npm run quality -- longmemeval validate -- \
  --dataset .local/longmemeval/longmemeval_s_cleaned.json \
  --dataset-revision 98d7416c24c778c2fee6e6f3006e7a073259d48f \
  --output-dir artifacts/longmemeval-s/latest \
  --seed 483
```

adapter는 공식 JSON 배열의 각 history session을 하나의 episodic document로 변환한다. 서로 다른 질문의 history가 섞이지 않도록 `question_id`별 scope 안에서만 검색한다. 30개 abstention 문항처럼 `answer_session_ids`가 없는 문항은 공식 retrieval protocol과 같이 retrieval 지표에서 제외하고 제외 건수를 결과에 기록한다.

공개 대화 안에 credential-like 문자열이 있으면 adapter가 검색 인덱스 생성 전에 마스킹하고 건수를 `results.json`에 기록한다. 원문 credential-like 값은 결과, 로그, fixture에 기록하지 않는다.

모든 baseline은 같은 question scope, session corpus, query, top-k=10, token budget=4096, seed를 사용한다.

| baseline | 구현 |
| --- | --- |
| `grep` | query token의 literal occurrence |
| `fts_only` | SQLite FTS5 BM25 |
| `vector` | 고정 tokenizer 기반 TF-IDF cosine |
| `memento` | FTS와 vector 결과의 deterministic RRF |

`results.json`은 baseline별 R@5, R@10, MRR, NDCG@10을 포함한다. latency와 token 수는 품질 지표와 분리한다.

## Task-completion judge protocol

retrieval 결과만으로 정답 생성 품질을 주장하지 않는다. 외부 reader/judge 또는 사람 검토 결과를 JSONL로 준비한다.

```json
{"question_id":"question-id","hypothesis":"answer","correct":true,"cited_evidence_session_ids":["session-id"],"required_evidence_session_ids":["session-id"],"judge":{"provider":"openai-compatible","model":"model-id","prompt_version":"longmemeval-v1"}}
```

판정 규칙:

1. judge에는 질문, 기준 정답, hypothesis만 제공하고 retrieval 점수는 제공하지 않는다.
2. `correct`는 의미적으로 기준 정답을 충족하는지를 이진 판정한다.
3. `cited_evidence_session_ids`는 hypothesis 작성에 사용한 session만 기록한다.
4. evidence coverage는 required evidence session 중 cited session의 비율이다.
5. judge provider/model/prompt version을 반드시 기록한다.
6. 같은 `question_id`의 중복, unknown question, required evidence 불일치는 실패 처리한다.
7. 비용과 토큰 사용량은 외부 실행 로그 또는 별도 run note에 기록한다.

```bash
npm run quality -- longmemeval validate -- \
  --dataset .local/longmemeval/longmemeval_s_cleaned.json \
  --judge-results /path/to/judge-results.jsonl \
  --dataset-revision 98d7416c24c778c2fee6e6f3006e7a073259d48f \
  --output-dir artifacts/longmemeval-s/latest
```

judge 결과가 없으면 retrieval은 실행하되 task completion은 `judge_results_missing`으로 명시적으로 미실행 처리한다.

## 산출물

- `manifest.json`: dataset revision/hash, seed, Node/platform, vendoring 여부
- `results.json`: retrieval baseline과 task-completion 결과
- `limitations.md`: skip reason, 제외 사례, 해석 제한

데이터가 없으면 명령은 실패를 숨기지 않고 `artifacts/longmemeval-s/latest/`의 세 파일에 `dataset_missing`과 `not_run`을 기록한다. 정리 전 실행 증거는 불변 기준선의 [run-note.md](https://github.com/jee1/memento/blob/44ad88e2583b6486a30ca362729c68ebdeb45702/docs/_work/testing/longmemeval-s/latest/run-note.md)에 보존되어 있다.

## 결과 해석 제한

- synthetic #455 결과와 실제 LongMemEval-S 결과는 corpus 규모와 질문 유형이 달라 직접적인 절대값 비교가 아니다.
- TF-IDF vector baseline은 외부 embedding 모델 없이 재현성을 우선한 비교선이다.
- task-completion accuracy는 사용한 reader와 judge model에 종속된다.
- retrieval 개선만으로 task completion 개선을 주장하지 않는다.
- graph-RRF는 이번 실행에서 평가하지 않았고 18건 표본만으로 채택 근거가 부족하므로 기본 활성화하지 않는다.


## 2026-06-14 외부 judge 실행

정리 전 공개 산출물은 불변 기준선의 [run-note.md](https://github.com/jee1/memento/blob/44ad88e2583b6486a30ca362729c68ebdeb45702/docs/_work/testing/longmemeval-s/latest/run-note.md), [results.json](https://github.com/jee1/memento/blob/44ad88e2583b6486a30ca362729c68ebdeb45702/docs/_work/testing/longmemeval-s/latest/results.json), [judge-results.jsonl](https://github.com/jee1/memento/blob/44ad88e2583b6486a30ca362729c68ebdeb45702/docs/_work/testing/longmemeval-s/latest/judge-results.jsonl)에 보존되어 있다. Codex CLI 0.139.0의 `gpt-5.5`를 reader로, Claude Code 2.1.153의 `claude-sonnet-4-6`을 독립 judge로 사용했다. 6개 질문 유형에서 각 3건을 선택한 18건 표본의 accuracy는 55.56%, required evidence coverage는 62.50%였다.

이 실행은 외부 reader/judge 파이프라인 검증용이다. reader에는 oracle session을 제공했고 케이스당 12,000자 제한을 적용했으므로 Memento retrieval-to-answer 정확도로 해석하지 않는다. 표본, 비용, 토큰, truncation 영향과 개별 판정은 위의 불변 기준선 링크에 보존되어 있다.

## 2026-11-28 운영 경로 첫 측정 (#1850)

운영 검색 경로(`--production`, `hybridSearchEngine.search`)를 처음으로 이 데이터셋에 돌렸다. revision `98d7416c…`, 채점 470문항(abstention 30문항 제외), 적재 문서 23,867개, `top_k=10`. 문서 임베딩이 `tfidf`이면 recall@10 0.936, MRR 0.894로 `fts_only`(0.951, 0.916)보다 낮다. 벡터 점수가 문턱 0.38을 넘은 쿼리가 1개뿐이라 사실상 텍스트 레인 값이다. 운영 기본 제공자 `minilm`(multilingual-e5-small-ko-v2, 384차원)이면 recall@10 0.969, MRR 0.938, nDCG@10 0.932로 `fts_only`를 넘고 `production_vs_fts` 게이트 네 항목을 통과한다. 469문항에서 벡터 후보가 문턱을 넘었고, 텍스트 후보와의 합집합 recall이 0.973에서 0.990으로 오른다. `fts_only`와의 차이는 multi-session(0.906에서 0.956)과 temporal-reasoning(0.920에서 0.938)에서 나고 나머지 네 유형은 같다. p95 지연은 `tfidf` 236 ms, `minilm` 615 ms(예산 1,000 ms)로 LoCoMo보다 크다. 문서 평균 10,358자를 창 여러 개로 나눠 임베딩하므로 적재와 질의를 합친 측정에 4시간 40분이 걸렸다. 품질과 지연 모두 1회 측정이다.

## 2026-11-29 정답률 측정 (#1857)

검색 결과를 문맥으로 넣어 답을 만들고, LongMemEval 공식 판정 프롬프트로 채점했다. 공식에서 그대로 쓴 것은 판정 프롬프트뿐이다. 문맥 세션 수, 답 생성 모델, 판정 모델은 우리가 정했다. 500문항 전체(abstention 30문항 포함), 1회 측정이다.

- 검색 상위 10개 세션 전체를 문맥으로 넣으면(상위 개수 10 은 우리가 정한 값으로, recall@10 과 같은 범위) 정답률 **88.0%**(440/500), 유형 평균 88.2%, abstention 83.3%(25/30).
- 벤치마크 주입 예산(4,096 토큰)으로 자르면 정답률 24.0%(120/500), 유형 평균 28.9%, abstention 90.0%(27/30).
- 검색 지표는 위 #1850 과 같다: 근거 세션이 있는 470문항 recall@10 0.969, MRR 0.938.

### 측정 조건

| 항목 | 값 |
| --- | --- |
| 날짜 | 2026-11-29 |
| 운영 코드 | main `d49d75a5`(`packages/` 변경 없음) |
| 검색 경로 | `hybridSearchEngine.search`, `top_k=10`, 질문별 scope |
| 임베딩 | `minilm`(multilingual-e5-small-ko-v2, 384차원), 문서 23,867개와 질의 500개 모두 e5, tfidf 대체 0건 |
| dataset | `longmemeval_s_cleaned.json`, revision `98d7416c…` |
| 답 생성 모델 | `claude-haiku-5-5`, adaptive thinking, effort medium, `max_tokens` 8,000 |
| 판정 모델 | `claude-haiku-5-5`, 같은 설정, `max_tokens` 2,000 |
| 판정 방식 | 공식 `evaluate_qa.py`(코드 revision `9e0b455f`)의 유형별 프롬프트를 그대로 옮김. abstention 문항은 공식 unanswerable 프롬프트. 출력에 `yes` 가 들어 있으면 정답 |
| 도구 | `scripts/longmemeval-qa.ts`, `scripts/lib/longmemeval-qa-protocol.ts` |

두 조건의 문맥:

| 조건 | 문맥 | 문항당 세션 | 문항당 답 생성 입력 토큰(평균, 중앙값) | 근거 세션 포함 비율(470문항) |
| --- | --- | --- | --- | --- |
| 상위 10개 전체 | 검색 상위 10개 세션 | 10 | 45,933, 46,031.5 | 0.969 |
| 예산 4,096 | 상위부터 예산 안에 드는 세션(`selectWithinTokenBudget`, 글자 수 / 3 어림) | 1.13 | 3,361, 3,596.5 | 0.253 |

### 유형별 정답률

| 유형 | 문항 | 상위 10개 전체 | 예산 4,096 | 예산 조건 근거 포함 비율 |
| --- | --- | --- | --- | --- |
| single-session-user | 70 | 97.1% | 28.6% | 0.219 |
| single-session-assistant | 56 | 100.0% | 100.0% | 1.000 |
| single-session-preference | 30 | 73.3% | 3.3% | 0.033 |
| multi-session | 133 | 78.9% | 9.8% | 0.172 |
| temporal-reasoning | 133 | 88.7% | 9.8% | 0.104 |
| knowledge-update | 78 | 91.0% | 21.8% | 0.194 |
| 전체 | 500 | 88.0% | 24.0% | 0.253 |
| 유형 평균 | | 88.2% | 28.9% | |
| abstention | 30 | 83.3% | 90.0% | |

문항 수는 abstention 문항을 포함한 유형별 수다. 근거 포함 비율은 abstention 을 뺀 470문항에서 잰다.

### 예산 조건이 낮은 이유

LongMemEval-S 의 문서 하나는 대화 세션 하나 전체다. 문서 평균은 10,358자(약 3,450 토큰)이고, 4,096 토큰 예산에는 문항당 세션이 평균 1.13개만 들어간다. 선택은 상위부터 넣다가 예산을 넘는 세션은 건너뛴다. 19문항은 상위 10개 세션이 하나씩도 예산을 넘어 문맥이 비었다. 근거 세션이 상위 10개 안에 드는 비율은 0.969 인데, 예산 안에 드는 비율은 0.253 이다. 유형별로도 근거 포함 비율이 낮을수록 정답률이 낮다(preference 0.033 에 3.3%, temporal-reasoning 0.104 에 9.8%). single-session-assistant 는 세션이 짧아 평균 1.55개가 들어가고 근거가 모두 들어가 100% 다. 이 조건의 정답률은 검색 순위보다 세션 크기와 예산의 비율에 좌우된다.

### 공식 절차와 다른 점

1. 판정 모델은 공식의 GPT-4o 대신 `claude-haiku-5-5` 다. 판정 프롬프트와 라벨 규칙(`'yes' in output.lower()`)은 같다.
2. 공식 판정은 `temperature=0`, `max_tokens=10` 이다. Haiku 5.5 는 기본값이 아닌 temperature 를 받지 않아 보내지 않았다. adaptive thinking 이 토큰을 쓰므로 `max_tokens` 는 2,000 이다. 한 낱말(yes, no)이 아닌 판정 출력은 예산 조건 4건, 상위 10개 조건 0건이다. 판정 호출 실패는 두 조건 모두 0건이다.
3. 답 생성 프롬프트는 공식 CoT 형식(세션을 날짜순으로, 질문 날짜, 단계별 답)을 따른다. 세션 본문은 공식의 json 이나 자연어 형식이 아니라 memento 에 저장한 `[role] content` 줄이다. `has_answer` 표시는 넣지 않았다. 답 생성 `max_tokens` 는 thinking 때문에 8,000 이고, 500건 모두 `end_turn` 으로 끝났다.
4. 문맥은 공식 retriever 가 아니라 memento 운영 검색 결과다. 공식 `run_generation.py` 에서 문맥 세션 수(`TOPK`)는 실행 인자이고, 10 은 검색 `top_k` 와 맞춘 값이다. 공식은 reader 문맥 길이에서 생성 길이와 1,000 토큰을 뺀 만큼 자른다. 이번 답 생성 입력은 최대 59,077 토큰으로 Haiku 5.5 문맥 안이라 자르지 않았다.
5. 답 생성 모델과 판정 모델이 같다. 같은 회사 모델로 판정한 값이라 GPT-4o 판정 값과 직접 비교하지 않는다.

### 비용과 시간

| 단계 | 입력 토큰 | 출력 토큰 | 비용(USD) | 시간 |
| --- | --- | --- | --- | --- |
| 예산 조건 답 생성 | 1,680,363 | 258,657 | 0.297 | 6분 |
| 예산 조건 판정 | 287,133 | 12,683 | 0.035 | 1분 30초 |
| 상위 10개 답 생성 | 22,966,454 | 326,772 | 2.460 | 10분 40초 |
| 상위 10개 판정 | 298,241 | 25,583 | 0.043 | 1분 50초 |
| 합계 | 25,232,191 | 623,695 | 2.835 | |

Haiku 5.5 단가(입력 0.10, 출력 0.50 USD / 백만 토큰)로 계산했다. 표는 최종 500문항 행의 값이다. 첫 실행에서 abstention 이 아닌 29문항이 짝을 이루는 `_abs` 문항의 세션 날짜를 받았다(날짜를 `_abs` 를 뗀 id 로 찾았다). 날짜를 전체 question_id 로 찾게 고친 뒤 두 조건에서 그 29문항만 다시 답하고 판정했다. 버린 첫 답까지 합친 실제 비용은 3.00 USD 이고, 비용 어림용 20문항 표본에 0.11 USD 를 더 썼다. 상위 10개 조건 정답률은 고치기 전 87.6% 에서 88.0% 가 됐고, 예산 조건은 같았다. 검색 단계(적재와 질의)는 로컬에서 4시간 45분 걸렸다. 표본 값(상위 10개 0.95, 예산 0.30)과 500문항 값의 차이(0.07, 0.06)는 20문항 표준오차(0.073, 0.095) 안이다.

### 다시 재기

```bash
D=.local/longmemeval/longmemeval_s_cleaned.json
W=/tmp/lme-qa
npx tsx scripts/longmemeval-qa.ts retrieve --dataset $D --work-dir $W \
  --dataset-revision 98d7416c24c778c2fee6e6f3006e7a073259d48f
for stage in answer judge report; do
  npx tsx scripts/longmemeval-qa.ts $stage --dataset $D --work-dir $W --context budget
done
# 상위 10개 답 생성은 어림 입력이 기본 상한을 넘어 상한을 적어야 보낸다.
npx tsx scripts/longmemeval-qa.ts answer --dataset $D --work-dir $W --context top10 --max-input-tokens 40000000
for stage in judge report; do
  npx tsx scripts/longmemeval-qa.ts $stage --dataset $D --work-dir $W --context top10
done
```

`answer` 와 `judge` 는 `ANTHROPIC_API_KEY` 를 환경 변수로 받는다.

- **운영과 나눠 쓰는 한도.** 조직에 키가 운영 서버용 하나뿐이면 측정이 운영과 한도를 나눠 쓴다. 위 측정은 실시간 Messages API 를 `--concurrency 4` 로 속도 조절 없이 불러 Haiku 분당 한도를 133번 넘겼다(#1895). 지금은 Message Batches API 로만 보낸다. 배치는 Messages API 의 분당 한도(요청, 입력, 출력)와 ramp 한도에 들지 않는다. 조직의 월 지출 한도와 배치 대기열 한도(Start 등급 20만 건)는 그대로 운영과 나눠 쓴다.
- **시작 전 확인.** 단계마다 요청 수와 어림 입력 토큰(프롬프트 글자 수 / 2)을 먼저 낸다. 어림이 `--max-input-tokens`(기본 5,000,000)를 넘으면 아무것도 보내지 않고 멈춘다. 배치는 분당 속도를 우리가 정하지 않아 속도는 내지 않는다. 위 측정의 검색 결과로 어림하면 상위 10개 답 생성은 33,587,655 토큰으로 실측 22,966,454 의 1.46배, 예산 조건 답 생성은 2,466,684 토큰으로 실측 1,680,363 의 1.47배다(실측은 약 2.9자당 1토큰). 상한 판단용이라 크게 센다. 예산 조건 답 생성과 판정은 기본 상한 안이고, 상위 10개 답 생성만 상한을 적어야 한다.
- **기다림과 이어 받기.** 배치는 대개 1시간 안에, 늦어도 24시간 안에 끝나고 결과는 29일 남는다. 스크립트는 1분마다 상태를 보고, 상태 확인이 연결 오류나 5xx 로 실패하면 다음 주기에 다시 본다. 제출한 배치 id 는 작업 폴더의 `answer-batches.<조건>.json`, `judge-batches.<조건>.json` 에 먼저 쓴다. 중간에 멈추면 다시 실행할 때 저장된 배치를 먼저 받고, 그 배치에 없던 문항만 새로 보낸다. 실패, 만료, 빈 출력, `stop_reason` 이 `end_turn` 이 아닌 문항은 실패로 세고, 다시 실행하면 그 문항만 새 배치로 보낸다. 429 를 받아 다시 보내는 재시도는 없다. 상태 파일은 지우지 않고 다시 실행한다. 지우면 이미 보낸 배치를 버리고 다시 보내 비용이 두 번 든다. 결과 보관 기간(29일)이 지나 결과를 못 받을 때만 지운다.
- **비용.** 배치 단가는 표준 단가의 50% 다. `report` 는 배치로 받은 행을 50%, 그 전 실시간 행을 표준 단가로 센다. 위 비용 표는 실시간 호출 값이다.
- `answer` 와 `judge` 는 끝난 문항을 건너뛴다. `retrieve` 는 이어 돌리지 않는다. 다시 실행하면 500문항을 처음부터 검색하고 끝에 `retrieval.jsonl` 을 덮어쓴다(이번 실행 4시간 45분). 원자료(답, 판정 출력)는 작업 폴더에만 남기고 저장소에 넣지 않는다.
