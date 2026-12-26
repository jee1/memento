# 임베딩 설정 가이드

`recall`과 `remember`는 같은 임베딩 스택을 탑니다. **stdio MCP**, **HTTP 관리 서버**, **CLI** 중 어떤 방식으로 기동하든 환경 변수 한 세트가 제공자를 결정하므로, 저장소 루트 `.env`에 두거나 셸에서 export한 뒤 프로세스를 시작하면 됩니다.

## 설정 개요

아래 절에서는 `EMBEDDING_PROVIDER` 값별로 필요한 변수와 예시를 정리합니다.

## EMBEDDING_PROVIDER

사용할 임베딩 제공자를 지정합니다. 유효한 값은 `tfidf`, `lightweight`, `minilm`, `openai`, `gemini`입니다.

```bash
EMBEDDING_PROVIDER=minilm   # 기본값
```

`tfidf`와 `lightweight`는 동일한 TF-IDF 기반 제공자를 가리키는 별칭입니다. 어느 쪽을 사용해도 동일하게 동작합니다.

이 값을 설정하지 않으면 `minilm`이 기본값으로 사용됩니다.

## MEMENTO_EMBEDDING_WARMUP_ENABLED

HTTP 서버가 요청을 받기 전에 로컬 임베딩 모델을 올릴지 정합니다. 기본값은 `true` 입니다.

```bash
MEMENTO_EMBEDDING_WARMUP_ENABLED=false   # 첫 임베딩 호출 때 로드
```

켜면 기동 직후 메모리가 약 450MiB 늘고 `EMBEDDING_PROVIDER` 가 `tfidf`, `openai`, `gemini` 여도 같습니다. 메모리 상한이 작은 컨테이너는 전에는 첫 임베딩 때, 이제는 기동 때 메모리가 부족해집니다. 서버는 보통 10초까지 기다리며, 모델 파일을 읽는 동안은 더 걸리기도 합니다. stdio 서버에는 적용되지 않습니다.

## 제공자별 필수 설정

### tfidf / lightweight / minilm

추가 설정이 필요하지 않습니다. 로컬에서 실행되며 외부 API 없이 동작합니다.

```bash
EMBEDDING_PROVIDER=minilm
```

### openai

OpenAI API 키와 모델을 설정합니다.

```bash
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=your_api_key_here
OPENAI_MODEL=text-embedding-3-small   # 기본값: text-embedding-3-small
```

`OPENAI_MODEL`은 임베딩 전용 모델을 지정합니다. `text-embedding-3-small`(1536차원)과 `text-embedding-3-large`(3072차원) 중에서 선택할 수 있으며, 비용 대비 성능 면에서 `text-embedding-3-small`이 권장됩니다.

### gemini

Google AI API 키와 모델을 설정합니다.

```bash
EMBEDDING_PROVIDER=gemini
GEMINI_API_KEY=your_api_key_here
GEMINI_MODEL=text-embedding-004   # 기본값: text-embedding-004
```

`GEMINI_MODEL`은 임베딩 전용 모델입니다. LLM 추론에 사용되는 Gemini 모델은 `GEMINI_LLM_MODEL`로 별도 설정합니다.

## EMBEDDING_DIMENSIONS

임베딩 벡터의 차원 수를 명시적으로 지정합니다. 일반적으로 설정하지 않아도 되며, 각 제공자는 고정된 기본 차원을 사용합니다.

| 제공자 | 기본 차원 |
|-------|---------|
| tfidf / lightweight | 512 |
| minilm | 384 |
| openai (text-embedding-3-small) | 1536 |
| gemini (text-embedding-004) | 768 |

```bash
# 일반적으로 설정 불필요 — 제공자 기본값이 자동 사용됨
EMBEDDING_DIMENSIONS=384
```

이 값을 명시하는 경우는 제공자의 기본값을 재정의해야 할 특수한 상황(예: 일부 OpenAI 모델의 차원 축소 옵션 사용)으로 제한하는 것이 좋습니다.

## 폴백 동작

지정한 제공자가 사용 불가능한 경우(API 키 없음, 네트워크 오류 등) Memento는 다음 순서로 자동 폴백합니다.

1. `EMBEDDING_PROVIDER`에 지정된 제공자
2. minilm (로컬 무료)
3. tfidf (로컬 무료, 최후 수단)

폴백 발생 시 경고 로그가 기록됩니다. API 키가 있는 유료 제공자를 설정했더라도, 그 제공자가 실패하면 무료 로컬 제공자로 자동 전환되므로 서비스 중단 없이 동작합니다.

## 차원 일관성 주의사항

임베딩 차원이 다른 제공자로 전환하면 기존에 저장된 벡터와 새로 생성되는 벡터의 차원이 달라집니다. 차원이 다른 벡터 간의 유사도 계산은 의미가 없으므로, 제공자를 변경할 때는 다음 중 하나를 선택하세요.

- 기존 DB를 초기화하고 새로 시작합니다.
- 기존 기억 항목의 임베딩을 모두 재생성합니다.

단순히 환경 변수만 바꾸고 기존 데이터를 그대로 사용하면 검색 품질이 저하될 수 있습니다.

환경 변수를 바꾼 뒤에는 파생 임베딩을 재생성하세요. 명령의 provider 값과 환경 변수 값을 동일하게 맞춰야 합니다. 폴백이 발생하면 요청한 provider로 조용히 저장되는 대신 실패한 행으로 보고됩니다.

```bash
npm run reindex-embeddings -- --provider minilm --dry-run
npm run reindex-embeddings -- --provider minilm --batch-size 100
npm run reindex-embeddings -- --provider minilm --owner-id agent-42
```

벡터 표의 주인 없는 행은 `--owner-id` 를 줘도 DB 전체에서 지웁니다. 서버의 maintenance 재색인도 같습니다. 결과의 `orphanVecRowCount` 는 다른 owner 범위를 포함한 전체 건수입니다.

JSON 결과에는 누락된 임베딩, 차원 불일치, provider drift 개수가 담깁니다. 재색인은 요청한 provider의 네이티브 임베딩만 기록하며, 벡터 provider를 사용할 수 없는 동안에도 FTS는 계속 사용할 수 있습니다.

환경 변수만 바꾸고 기존 데이터를 그대로 두지 마세요.

### 모델 일관성 (#889)

차원이 같아도 **모델이 다르면** 벡터 공간이 달라 코사인 유사도가 의미를 잃습니다. `minilm`은 이를 자동으로 막습니다.

- 임베딩을 저장할 때 `memory_embedding.model`에 모델 이름을 기록합니다.
- 벡터 검색은 현재 빌드의 모델(`LOCAL_EMBEDDING_MODEL.storedName`, `packages/memento-core/src/shared/config/embedding-models.ts`)로 만든 행만 비교합니다.
- 따라서 재색인이 절반만 끝난 상태에서도 옛 모델 행이 결과에 섞이지 않습니다. 대신 재색인이 끝날 때까지 그 기억들은 벡터 검색에 잡히지 않고 FTS로만 찾힙니다.
- 저장 벡터를 직접 읽는 기능(이웃 기억, 앵커, Sleep consolidation, 검색 backfill)도 지금 모델 행만 쓰고, 기억 전체를 대표하는 native 행만 읽습니다. 창 행은 쓰지 않습니다. 재색인 전의 기억은 이 기능들에서 임베딩이 없는 기억으로 다뤄집니다. fallback 벡터 검색은 벡터 검색처럼 native 와 창 행을 함께 비교하고 지금 모델 행만 봅니다(#1731, #1732).

모델을 바꾼 뒤에는 반드시 재색인하세요. 재색인은 지정한 제공자(`--provider`)만 씁니다. 그 제공자가 실패하면 다른 제공자로 넘어가지 않고 실패로 셉니다(#1729). 진행 상황은 `--dry-run` 결과의 `modelDriftCount`로 확인합니다. native 행이나 창 행 중 하나라도 옛 모델이면 셉니다. 0이 되면 끝난 것입니다.

```bash
npm run reindex-embeddings -- --provider minilm --dry-run   # modelDriftCount 확인
npm run reindex-embeddings -- --provider minilm --batch-size 100
```

### 자동 모델 이주 (#1729)

빌드의 로컬 임베딩 모델(`LOCAL_EMBEDDING_MODEL.storedName`)이 바뀌면 서버가 기동 뒤 옛 모델 행을 저절로 다시 만듭니다. 손으로 재색인하지 않아도 됩니다.

- `embedding_reconciliation` 실행(1,000건)을 잇달아 돌려, native 나 창 행이 옛 모델인 기억이 0 이 될 때까지 다시 만듭니다. 실행 하나는 4분이 지나면 새 기억을 잡지 않고 다음 실행으로 넘깁니다. 연속 20건이 실패하거나 한 실행이 남은 수를 줄이지 못하면 멈추고, 남은 기억은 하루 1회 정기 실행이 봅니다.
- HTTP 서버를 띄운 프로세스 하나만 돕니다(상시 HTTP 서버, 또는 stdio 에서 HTTP sidecar 잠금을 얻은 프로세스). sidecar 없는 stdio 전용 설치는 정기 실행으로 하루 1,000건씩 따라잡습니다.
- 지정한 로컬 제공자만 씁니다. 실패해도 외부 임베딩 API 나 TF-IDF 로 넘어가지 않습니다.
- 옛 모델 기억이 활성 기억의 1% 를 넘는 동안 Sleep consolidation 은 건너뛰고, 잡 이력 warnings 에 「모델 드리프트 N건(M%) 때문에 건너뜀」을 남깁니다.
- 이주나 `embedding_reconciliation` 이 도는 동안 `POST /api/v1/maintenance/reindex` 는 409 입니다. CLI `reindex-embeddings` 는 서버의 이주 반복과 같은 기억을 겹쳐 계산하므로 서버를 멈춘 뒤에만 씁니다. 진행은 관리 API 의 `modelDriftCount` 로 봅니다.
- 끄기: 관리 API 로 `embedding_reconciliation` 을 일시정지(재시작하면 풀림)하거나 `BATCH_SCHEDULER_ENABLED=false`(모든 배치가 꺼짐)를 둡니다.

검색어는 질의 벡터로, 저장하는 글은 기억 벡터로 만듭니다. 모델이 역할마다 다른 접두를 요구하면 `LOCAL_EMBEDDING_MODEL.prefixes` 에 두고, 창 크기는 510 에서 접두 토큰 수를 뺀 값입니다(#1729). 지금 모델은 검색어에 `query: `, 저장하는 글에 `passage: ` 를 붙입니다(e5 규약).

기본 모델은 `dragonkue/multilingual-e5-small-ko-v2`(384차원, 한국어로 튜닝한 multilingual-e5-small, apache-2.0)입니다. 모델 파일은 npm 의존성 `@jee1/memento-embedding-e5-small-ko-v2`(내려받기 약 84MB, 풀면 135MB)로 함께 설치되므로 `npm install`과 Docker 빌드가 받아 오고, 실행 시 Hugging Face 다운로드 없이 디스크에서 읽습니다. 제공자 값은 역사적 이유로 `minilm`을 유지합니다. 앞 모델(paraphrase-multilingual-MiniLM-L12-v2)의 행은 자동으로 이주됩니다(위 절 참고).

### provider drift 정리 (#907)

재색인은 요청한 provider의 임베딩만 기록하고 **다른 provider의 행은 지우지 않습니다**. 따라서 과거에 provider를 바꾼 적이 있으면 `providerDriftCount`가 재색인을 반복해도 줄지 않습니다.

정리하려면 `--prune-foreign-providers`를 명시적으로 켭니다. 기본값은 꺼짐입니다.

```bash
npm run reindex-embeddings -- --provider minilm --prune-foreign-providers --dry-run
npm run reindex-embeddings -- --provider minilm --prune-foreign-providers
```

`prunedForeignEmbeddingCount`에 지운 행 수가 담깁니다. `--dry-run`에서는 전부 재색인에 성공한다고 가정한 상한입니다.

삭제 대상은 **이번 실행에서 새 임베딩을 저장하는 데 성공한 기억**의 다른 provider native 행뿐입니다. 재색인에 실패한 기억은 건드리지 않으므로, 유일한 임베딩이 사라지는 경우는 없습니다.

두 provider를 의도적으로 함께 유지하는 경우(예: `provider_filter: ['tfidf']`로 TF-IDF 검색을 병행) 이 옵션을 켜지 마세요. 지운 임베딩은 되돌릴 수 없고 재생성해야 합니다. 실행 전 DB를 백업하세요.

```bash
npm run db:backup
```

HTTP API에서는 요청 본문의 `pruneForeignProviders: true`가 같은 역할을 합니다.

### HTTP 관리 API

로컬 CLI를 사용할 수 없는 환경에서는 HTTP 서버가 동일한 작업을 비동기로 실행할 수 있습니다. `admin:destructive` 스코프 토큰이 필요하며, 완료 여부는 응답의 `statusUrl`로 확인합니다. 모델 이주나 `embedding_reconciliation` 이 도는 동안 전체 재색인 요청은 409 로 거절됩니다(#1729).

```bash
curl -sS -X POST http://127.0.0.1:9001/api/v1/maintenance/reindex \
  -H "Authorization: Bearer $MEMENTO_OPS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"provider":"minilm","batchSize":100}'

curl -sS -H "Authorization: Bearer $MEMENTO_OPS_TOKEN" \
  http://127.0.0.1:9001/api/v1/maintenance/reindex/<job-id>
```

작업과 상태는 HTTP 서버 프로세스 메모리에 보관됩니다. 서버를 재시작하면 작업 이력은 사라지지만, 이미 SQLite에 기록된 임베딩은 롤백되지 않습니다. 실패한 작업의 `error` 는 job id 만 알려 줍니다. 원인은 서버 로그에서 그 job id 로 찾습니다. provider를 바꿀 때는 먼저 `--dry-run`으로 실행한 뒤, 완료 후 `missingEmbeddingCount`, `dimensionMismatchCount`, `providerDriftCount`를 확인하세요.

전체 재색인 대신 `memory_relation`의 endpoint(triple → semantic 경로로 생성된 관계 이웃)이면서 임베딩이 없는 기존 semantic memory만 제한된 개수로 채우려면 `/backfill-relation-endpoints`를 사용하세요(#710).

```bash
curl -sS -X POST http://127.0.0.1:9001/api/v1/maintenance/backfill-relation-endpoints \
  -H "Authorization: Bearer $MEMENTO_OPS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"provider":"minilm","limit":200}'

curl -sS -H "Authorization: Bearer $MEMENTO_OPS_TOKEN" \
  http://127.0.0.1:9001/api/v1/maintenance/backfill-relation-endpoints/<job-id>
```

## 완성된 설정 예시

### 로컬 전용 (API 없음, 권장 기본 설정)

```bash
EMBEDDING_PROVIDER=minilm
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3
```

### OpenAI 기반 (최고 품질)

```bash
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=text-embedding-3-small
OPENAI_LLM_MODEL=gpt-4o-mini
LLM_PROVIDER=openai
```

### Gemini 기반

```bash
EMBEDDING_PROVIDER=gemini
GEMINI_API_KEY=...
GEMINI_MODEL=text-embedding-004
GEMINI_LLM_MODEL=gemini-flash-latest
LLM_PROVIDER=gemini
```

## 관련 문서

- [임베딩 서비스 개요](./embedding-service-guide.md)
- [LLM 프로바이더 설정 가이드](./llm-provider-configuration.md)
