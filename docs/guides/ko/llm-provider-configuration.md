# LLM 프로바이더 설정 가이드

## LLM이 필요한 이유

Memento는 기억을 단순히 저장하고 꺼내는 것 이상을 수행합니다. 새로운 기억을 저장할 때 기존 기억들과의 관계를 추출하고, 설정에 따라 episodic 기억을 semantic으로 공고화하며, 절차 기억의 내용을 분석합니다. 이 모든 지능형 처리에 LLM이 사용됩니다.

임베딩 제공자(텍스트를 벡터로 변환)와 LLM 제공자(추론 및 텍스트 생성)는 독립적으로 설정됩니다. 예를 들어 임베딩은 로컬 minilm을 사용하면서 관계 추출에는 Ollama를 쓰는 조합이 가능합니다.

## 기본 설정

`LLM_PROVIDER` 환경 변수로 사용할 LLM 제공자를 지정합니다.

```bash
LLM_PROVIDER=auto   # 기본값: auto
```

유효한 값은 `openai`, `gemini`, `ollama`, `auto`입니다. `auto`는 사용 가능한 제공자를 우선순위에 따라 자동으로 선택합니다.

## 제공자별 설정

### Ollama (로컬 무료)

Ollama는 로컬에서 실행되는 오픈소스 LLM 런타임입니다. API 비용 없이 다양한 모델을 사용할 수 있습니다.

```bash
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434   # 기본값
OLLAMA_MODEL=llama3                      # 기본값
```

Ollama를 사용하려면 먼저 `ollama serve`로 데몬을 실행하고, `ollama pull llama3`으로 모델을 다운로드해야 합니다. Memento는 초기화 시 `OLLAMA_BASE_URL/api/tags`에 GET 요청을 보내 연결을 확인합니다. 연결 확인이 실패하면 경고 로그와 함께 폴백이 수행됩니다.

### OpenAI

```bash
LLM_PROVIDER=openai
OPENAI_API_KEY=your_api_key_here
OPENAI_LLM_MODEL=gpt-4o-mini   # 기본값
```

`OPENAI_LLM_MODEL`은 LLM 추론 전용입니다. 임베딩에 사용되는 `OPENAI_MODEL`과 별개입니다.

### Gemini

```bash
LLM_PROVIDER=gemini
GEMINI_API_KEY=your_api_key_here
GEMINI_LLM_MODEL=gemini-flash-latest   # 기본값
```

`GEMINI_LLM_MODEL`은 LLM 추론 전용입니다. 임베딩에 사용되는 `GEMINI_MODEL`과 별개입니다.

### Anthropic (Claude, #1840)

```bash
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_LLM_MODEL=claude-haiku-5-5   # 기본값
```

대체 후보 판정과 절차 추출만 Claude 를 씁니다. 판정은 구조화 출력(판정 값, 이유 문장, 근거 인용)으로 받고, thinking 은 adaptive, effort 는 `medium` 으로 부릅니다. thinking 토큰이 출력 상한에 들어가므로 판정은 4,000 토큰 상한을 씁니다. `anthropic` 을 고르면 다른 제공자 클라이언트를 만들지 않습니다. 키가 없거나 호출이 실패하면 OpenAI, Gemini, Ollama 로 넘어가지 않고, 대체 후보 판정은 다음 스캔에 다시 시도하며 절차 추출은 규칙 추출로 만듭니다. 관계 추출 채팅 갈래, consolidation 요약, 개인 비서는 `anthropic` 을 쓰지 않습니다(관계 추출은 사용 가능한 제공자 없음으로 끝납니다). 고르는 곳은 전역 `LLM_PROVIDER` 하나입니다. 용도별 오버라이드(`LLM_PROVIDER_PROCEDURAL` 등)는 `anthropic` 을 받지 않고 경고 후 무시합니다. 기본 동작은 하루 한 번 스캔해서 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS`(기본 20)쌍만 판정하는 것이고 비용은 거의 없습니다(하루 약 0.01달러). 새 기억이 하루 120건이면 새 쌍이 350쌍 안팎이라 20쌍은 일부만 봅니다. 더 많이 판정하려면 `SUPERSEDE_DAILY_BUDGET_USD` 를 설정합니다(대시보드 설정 탭 또는 환경 변수. 바꾼 값은 스캔 주기와 같이 기동 때 한 번 읽어 다음 기동부터 적용되고, 탭에서 바꾸거나 비워도 같습니다). 설정하면 스캔이 한 시간마다 돌고 한 번에 최대 45쌍을 판정하며 지난 24시간 비용이 상한에 닿으면 판정 없이 끝납니다. 상한은 단가를 아는 모델(`claude-haiku-5-5`)에만 달러로 걸리고, 단가를 모르는 모델(Gemini, OpenAI, Ollama)은 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` 쌍을 24시간에 판정합니다. 쌍은 같은 대상 후보(저장 때 근접 중복과 같은 조건에 들면서 병합 판정이 거절한 쌍)를 먼저 판정하고 나머지를 그 뒤에 판정하며, 같은 대상 후보는 새 기억마다 상위 3개 밖이어도 포함합니다. 스캔 요약(job_run details)의 `priorityPairs` 는 만든 우선 쌍 수, `priorityJudged` 는 이번 실행에서 판정한 우선 쌍 수입니다. 우선 쌍은 새 기억마다 유사도 상위 8개 안에서만 찾고, 한 번 실행의 판정 상한은 그대로입니다. 같은 대상 후보는 한 번 실행 상한의 절반(올림)까지만 쓰고(`priorityCapped` 는 다음 실행으로 넘긴 수), 응답을 못 읽은 쌍은 `memory_supersede_judge_failure` 에 같은 입력(프롬프트 판, 제공자, 모델, 두 본문) 단위로 세어 두 번 실패하면 건너뜁니다(`skippedFailed`, 재판정 표시가 있는 쌍 포함). 모델을 바꾸면 다시 판정합니다. 처음 못 읽힌 쌍은 연속 실패 차단기(3회)에 세고, 전에 못 읽힌 쌍이 또 못 읽히면 세지 않습니다. 차단기가 걸린 실행에서는 되풀이 실패 횟수를 올리지 않습니다. Gemini 무료 한도(하루 20회)를 쓰면 `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` 를 5 로 낮춥니다.

| 상한 | 하루 최대 판정 | 한 달 최대 비용 | 평소 한 달 비용 |
|---|---|---|---|
| 0.10달러 | 약 190쌍(새 쌍의 약 절반) | 3.00달러 | 3.00달러(상한에 늘 닿음) |
| 0.25달러 | 약 480쌍 | 7.50달러 | 약 5.5달러 |
| 0.50달러 | 약 960쌍 | 15.00달러 | 약 5.5달러(상한이 평소 필요보다 커서 쌓인 것을 빨리 비울 때만 쓴다) |

가정: 하루 새 쌍 약 350쌍(새 기억 하루 약 120건, 운영 사본 최근 7일 평균 354쌍), 쌍당 약 0.0005달러(`claude-haiku-5-5`, 입력 100만 토큰 0.10달러, 출력 0.50달러, 쌍당 입력 약 2,700 출력 약 500 토큰), 한 달 30일. 새 기억이 하루 60건이면 쌍도 반으로 줄고 비용도 줄어든다.

### auto (자동 선택)

`LLM_PROVIDER=auto`로 설정하면 다음 순서로 사용 가능한 제공자를 자동 선택합니다.

1. OpenAI — `OPENAI_API_KEY`가 있으면 선택
2. Gemini — OpenAI를 쓸 수 없고 `GEMINI_API_KEY`가 있으면 선택
3. Ollama — 클라우드 API가 모두 없으면 로컬 Ollama 연결을 시도

## 제공자 선택 우선순위

동일한 환경 변수를 여러 곳에서 설정하는 경우 다음 우선순위로 결정됩니다.

1. 런타임에 `export LLM_PROVIDER=...`로 설정한 환경 변수
2. `.env` 파일에 설정된 값
3. 코드 기본값 (`auto`)

## 용도별 모델 오버라이드

Memento는 세 가지 LLM 사용 용도가 있으며, 각 용도에 다른 모델을 지정할 수 있습니다. 이는 비용과 품질을 용도에 맞게 조정할 때 유용합니다. 예를 들어 관계 추출에는 저렴한 소형 모델을, 공고화에는 더 정교한 모델을 쓸 수 있습니다.

```bash
# 용도별 모델 오버라이드 (선택사항)
LLM_MODEL_RELATION_EXTRACTION=   # 관계 추출
LLM_MODEL_PROCEDURAL=            # 절차 기억 처리
LLM_MODEL_CONSOLIDATION=         # episodic → semantic 공고화
```

공고화의 요약 LLM은 `CONSOLIDATION_MODE=summarize`일 때만 부릅니다. 기본값 `link`는 비슷한 기억을 잇기만 하므로 `LLM_MODEL_CONSOLIDATION`을 쓰지 않습니다. 묶음을 심사하는 `CONSOLIDATION_JUDGE=typesafe`는 별도 설정이고, 켜면 `link`에서도 외부 판정 모델을 부릅니다.

이 값들은 설정 시 해당 용도에서 제공자 기본 모델(`OPENAI_LLM_MODEL`, `GEMINI_LLM_MODEL`, `OLLAMA_MODEL`)보다 우선합니다. 설정하지 않으면 제공자 기본 모델이 사용됩니다.

모델 선택 순서를 정리하면 다음과 같습니다.

1. 해당 용도의 `LLM_MODEL_*` 환경 변수 (설정된 경우) — **단, 런타임 제공자가 모델이 묶인 제공자(아래 바인딩 규칙)와 같을 때만**
2. 제공자의 기본 LLM 모델 (`OPENAI_LLM_MODEL` 등)
3. 코드 하드코딩 기본값 (gpt-4o-mini, gemini-flash-latest, llama3)

빈 문자열·공백만 있는 `LLM_MODEL_*` 값은 미설정과 같습니다.

## 용도별 제공자 오버라이드

관계 추출·절차 기억(procedural)·공고화(consolidation) 세 배치 잡에 대해 전역 `LLM_PROVIDER`와 다른 제공자를 선호할 수 있습니다. (personal-agent·임베딩은 이 축과 무관합니다.)

```bash
# 용도별 제공자 오버라이드 (선택사항; 미설정·빈 값 → 전역 LLM_PROVIDER)
LLM_PROVIDER_RELATION_EXTRACTION=     # openai | gemini | ollama | auto | typesafe
LLM_PROVIDER_PROCEDURAL=
LLM_PROVIDER_CONSOLIDATION=
```

동작 요약:

- **정규화**: 앞뒤 공백 제거 후 소문자. 절차·공고화의 허용 토큰은 전역 `LLM_PROVIDER`와 같습니다(`openai` / `gemini` / `ollama` / `auto`). 관계 추출만 `typesafe`를 추가로 받습니다.
- **typesafe**: `TYPESAFE_API_KEY`로 제공자 typesafe 의 모델 `jev`(System One noul)에게 묻고 챗 제공자로 폴백하지 않습니다. `LLM_MODEL_RELATION_EXTRACTION`은 읽지 않고 모델은 `TYPESAFE_MODEL`입니다. 절차·공고화 키의 `typesafe`는 경고 후 무시합니다.
- **jev(별칭)**: 옛 값 `jev`도 계속 받으며 `typesafe`와 같습니다. 설정 화면에는 `typesafe`로 보입니다.
- **잘못된 값**: 해당 용도 오버라이드를 무시하고 전역 경로를 쓰며, 설정 로드/초기화 시 `[CONFIG WARN]`을 **설정당 한 번** 남깁니다. 프로세스를 중단하지 않습니다.
- **prefer-then-fallback**: 챗 오버라이드는 그 용도의 **선호** 제공자입니다. 사용 불가면 기존 폴백 정책을 따릅니다. `typesafe`는 이 폴백에 들어가지 않습니다.
- **전역과 동일 값**: 유효한 no-op입니다 (바인딩·Ollama readiness에 그대로 쓰입니다).
- **Ollama readiness**: 전역이 클라우드여도, 위 네 오버라이드 중 하나라도 `ollama`이면 초기화 시 Ollama 연결 검사를 수행합니다.

### 모델 오버라이드 바인딩 (폴백 시 모델명 누수 방지)

`LLM_MODEL_*`는 다음 **바인딩 제공자**에만 적용됩니다.

1. 해당 용도에 유효한 `LLM_PROVIDER_*`가 있으면 → 그 제공자
2. 없으면 → 그 호출에서 해석된 전역 기본 제공자

런타임 제공자가 바인딩 제공자와 달라지면(폴백 등) 해당 `LLM_MODEL_*`는 **적용하지 않고** 런타임 제공자의 기본 모델을 쓰며, 이 결정은 구조화 로그로 관측됩니다. 모델 폐기만으로 작업이 실패하지는 않습니다.

## 판정기로 보내는 글

아래 기능이 돌면 기억의 글이 그 기능의 제공자로 갑니다. 개인 범위(`private`) 기억도 포함됩니다. 관계 추출은 쓸 제공자가 있으면 기억을 저장할 때 돌고, 나머지는 기본이 꺼짐입니다.

| 설정 | 보내는 글 |
|---|---|
| `SEARCH_REJECTION_GATE=typesafe` | 검색 질의와 상위 후보의 본문 일부 |
| `CONSOLIDATION_JUDGE=typesafe` | 비교하는 두 기억의 본문 일부 |
| `LLM_PROVIDER_RELATION_EXTRACTION` 또는 전역 `LLM_PROVIDER` 의 관계 추출 | 새 기억과 후보 기억의 본문 |
| `SUPERSEDE_CANDIDATE_SCAN_ENABLED=true` | 비교하는 두 기억의 본문 |
| `PROCEDURAL_EXTRACTION_STRATEGY=llm_first` | 실패 기록과 되짚기 메모 |

보내기 직전에 비밀 값과 개인정보로 보이는 부분을 `[REDACTED:<종류>]` 표식으로 바꿉니다. 한 요청에 서로 다른 값이 있으면 `[REDACTED:EMAIL#1]` 처럼 번호로 구별합니다. 절차 추출에는 번호를 붙이지 않습니다. 저장된 기억은 바뀌지 않습니다. 가리는 범위는 [`@memento/agent-integration` README](../../../packages/memento-agent-integration/README.md)의 「저장 전 마스킹」에 보내는 글에만 쓰는 규칙(`outbound-patterns.ts`)을 더한 것입니다. 정해진 모양만 가리므로, 밖으로 보내면 안 되는 글이 있으면 해당 기능을 끄거나 로컬 제공자(Ollama)만 씁니다. Ollama 를 골라도 연결이 안 되면 키가 있는 다른 제공자로 넘어가기도 하므로, 이때는 다른 제공자의 키도 지웁니다. `typesafe` 는 로컬로 바꿀 수 없습니다.

## 폴백 동작

각 제공자에 대한 폴백 동작은 다음과 같습니다.

`LLM_PROVIDER=openai`로 설정했는데 OpenAI 초기화가 실패하면, Gemini API 키가 있으면 Gemini로 자동 전환됩니다.

`LLM_PROVIDER=gemini`로 설정했는데 Gemini 초기화가 실패하면, OpenAI API 키가 있으면 OpenAI로 자동 전환됩니다.

`LLM_PROVIDER=ollama`로 설정했는데 Ollama 연결이 실패하면, OpenAI를 먼저 시도하고 그것도 실패하면 Gemini를 시도합니다.

모든 제공자가 실패하면 LLM이 필요한 기능(관계 추출, 공고화 등)은 비활성화되고 경고 로그가 기록됩니다. 기본적인 `remember`와 `recall`은 계속 동작합니다.

## 완성된 설정 예시

### 완전 로컬 (비용 없음)

```bash
EMBEDDING_PROVIDER=minilm
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3
```

### 혼합 (임베딩은 로컬, LLM은 클라우드)

```bash
EMBEDDING_PROVIDER=minilm
LLM_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_LLM_MODEL=gpt-4o-mini
```

### 완전 클라우드 (최고 품질)

```bash
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=text-embedding-3-small
LLM_PROVIDER=openai
OPENAI_LLM_MODEL=gpt-4o-mini
# 공고화에만 고성능 모델 사용
LLM_MODEL_CONSOLIDATION=gpt-4o
```

## 문제 해결

**모든 제공자가 사용 불가능한 경우**: API 키가 설정되어 있는지, Ollama 서버가 실행 중인지 확인하세요. `ollama serve` 명령으로 Ollama를 시작하고, `http://localhost:11434/api/tags`에 접근이 가능한지 브라우저에서 확인해보세요.

**Ollama 연결 실패**: `OLLAMA_BASE_URL`이 올바른지, 방화벽이 해당 포트를 차단하지 않는지 확인하세요. Docker 컨테이너 내에서 실행 중이라면 `http://host.docker.internal:11434`와 같이 호스트 주소를 명시해야 할 수 있습니다.

**폴백이 예상과 다르게 동작**: 런타임 환경 변수가 `.env` 파일보다 우선하므로, `export LLM_PROVIDER=...`로 설정된 값이 있는지 먼저 확인하세요.

## 관련 문서

- [임베딩 설정 가이드](./embedding-configuration.md)
- [임베딩 서비스 개요](./embedding-service-guide.md)
