# Memento 아키텍처

## 왜 Memento인가

AI 에이전트는 기본적으로 무상태(stateless)다. 대화가 끝나면 그 안에서 벌어진 모든 일은 사라진다. Memento는 이 공백을 메운다. 인간의 기억 체계 — 단기 작업 기억, 에피소드 기억, 장기 의미 기억, 절차 기억 — 를 모사하여, 에이전트가 대화 세션을 넘어 경험을 축적할 수 있게 한다.

인터페이스는 MCP(Model Context Protocol)다. 에이전트는 `remember`, `recall`, `forget` 같은 도구를 호출하고, Memento는 나머지를 처리한다.

시스템 전체·배포 단위·Core 내부를 C4 Model로 보려면 [C4 아키텍처 다이어그램](./c4/README.md)(System Context → Container → Component)을 참조하세요. 의사결정·품질·리스크를 ARC42 형식으로 보려면 [ARC42 아키텍처 문서](./arc42.md)를 참조하세요.

---

## 패키지 구조

패키지 목록·워크스페이스 의존·MCP 도구 등록의 정본은 [에이전트 아키텍처](../../agents/architecture.md)다. 여기에는 내러티브만 둔다.

**`packages/memento-server`**는 `@memento/core`를 MCP(stdio 등)와 HTTP 관리 서버로 노출한다. **`@jee1/memento-client`**는 원격 클라이언트이고 core에 의존하지 않는다. **`@jee1/memento-assistant`**는 client에 의존한다. **`@memento/agent-integration`**은 훅·계약(private)이며 server가 소비한다.

---

## 기억이 저장되는 여정

`remember` 도구 호출 하나가 시스템을 어떻게 통과하는지 따라가보자.

1. **수신**: MCP 서버(stdio 또는 HTTP)가 JSON-RPC 요청을 받아 `tools.routes.ts`로 전달한다.
2. **실행**: `executeTool('remember', params, context)` → `RememberTool.execute()`. 텔레메트리 컨텍스트는 `owner_id`/`agent_id` 기반으로 자동 설정된다.
3. **즉시 저장**: `memory_item` 테이블에 레코드를 기록하고 **바로 응답을 반환**한다. 후속 처리를 기다리지 않는다.
4. **잡큐 등록**: 에피소드 기억이라면, `BatchScheduler.addJob()`으로 Triple 추출 작업을 큐에 등록한다.
5. **백그라운드 정제**: 이후 배치 워커가 그 기억에서 Subject–Predicate–Object Triple을 추출하고, 관계 그래프를 업데이트한다.

이 "즉시 저장, 나중에 정제" 패턴이 Memento의 **비동기 Augmentation 파이프라인**의 핵심이다. 에이전트는 저장 즉시 응답을 받고, 정제 작업은 백그라운드에서 수렴한다.

---

## 도메인 구조

`memento-core/src/domains/` 아래 도메인이 수직으로 분리되어 있다. 각 도메인은 자신의 서비스, 저장소, 도구를 가진다.

### memory

기억의 CRUD 홈. `remember`, `recall`, `pin`, `unpin`, `forget`, `feedback` 도구가 여기서 작동한다.

메모리 타입은 4가지이며, TTL이 다르다:

| 타입 | TTL | 용도 |
|------|-----|------|
| `working` | 48시간 뒤 소프트 삭제 | 현재 작업 맥락, 임시 정보 |
| `episodic` | 30일 동안 안 쓰이면 망각 점수로 판정 | 과거 대화, 사건 기록 |
| `semantic` | 180일 동안 안 쓰이면 망각 점수로 판정 | 지식, 사실, 규칙 |
| `procedural` | 90일 동안 안 쓰이면 망각 점수로 판정 | 반복 가능한 절차, 워크플로우 |

에피소드 기억이 쌓이면 Triple 추출이 시맨틱 기억으로 증류하고, Sleep Consolidation이 비슷한 기억끼리 잇는다(`CONSOLIDATION_MODE=summarize`이면 요약한 시맨틱 기억을 만든다). 기억은 소프트 삭제(`is_deleted = true`) 후 일정 기간 뒤 하드 삭제된다.

### search

하이브리드 검색 엔진. FTS5 텍스트 검색과 벡터 검색을 병렬로 실행한 뒤 점수를 합산해 최종 순위를 계산한다.

**랭킹 공식** (`config/ranking-weights.toml`):
```
S = α·relevance + β·recency + γ·importance
  + ζ_fb·(feedback_norm − 0.5)
  + θ·process_attribute_fit
```
가중치: α=0.45, β=0.20, γ=0.20, ζ_fb=0.05, θ=0.10.

`relevance` 슬롯에는 벡터 유사도(0.4), BM25 점수(0.3), 태그 매칭(0.2), 제목 히트(0.1)가 합산된다. 마지막으로 MMR(Maximal Marginal Relevance)이 결과 다양성을 조절한다.

### embedding

다중 임베딩 프로바이더를 지원한다. `EmbeddingProviderFactory`가 환경 설정에 따라 적절한 프로바이더를 선택한다:

| 프로바이더 | 특징 |
|-----------|------|
| **TF-IDF** | 외부 API 없이 로컬 실행. 기본값. |
| **minilm** | 로컬 임베딩 모델(multilingual-e5-small-ko-v2, 384차원)의 제공자 값. |
| **OpenAI** (`text-embedding-3-small`) | API 키 필요, 1536차원. |
| **Gemini** | Google Gemini 임베딩. |

임베딩은 `memory_embedding` 테이블에 저장되고 sqlite-vec 인덱스로 근사 최근접 이웃(ANN) 검색을 제공한다.

### forgetting

TTL이 만료된 기억을 정리하는 정책 서비스(`ForgettingPolicyService`). Forget Score는 나이, 중요도, 사용 빈도를 고려한 지수 감쇠 함수로 계산된다. 고정(`pinned`)된 기억은 삭제 대상에서 제외된다. `BatchScheduler`가 24시간마다 정리 작업을 실행한다.

### anchor

A/B/C 세 슬롯의 컨텍스트 앵커. 현재 작업과 밀접한 기억을 앵커로 지정하면, `search_local` 도구가 그 주변 관계 그래프를 탐색해 맥락 관련 기억을 좁은 범위에서 빠르게 찾는다.

앵커는 DB에 영구 저장되어 서버 재시작 후에도 자동으로 복원된다. `owner_id`로 에이전트마다 독립된 앵커맵을 가질 수 있다.

### relation

> **제거됨 (#1237, 2026-10-03)** — `extract_triples`·자동 triple 추출·`kg_triple` 스키마를 제거했습니다 (#1230, #1235).

메모리 간 관계를 추출하고 관리한다. **`memory_link` 테이블**에 기억 간 명시적 관계(`cause_of`, `derived_from`, `duplicates`, `contradicts`, `version_of`)를 저장한다. `remember` 직후 비동기 **관계 추출**(`RelationExtractor`)이 LLM으로 링크를 제안할 수 있다.

### procedural

버전 관리가 가능한 절차 기억. 동일한 워크플로우의 여러 버전을 `version_series_id`로 추적한다. `remember_procedure`로 새 버전을 저장하고, `procedural_diff`로 버전 간 차이를 확인하고, `procedural_rollback`으로 이전 버전으로 되돌린다.

### consolidation

비슷한 에피소드 기억을 묶는 **Sleep Consolidation** 서비스. `SleepConsolidationService`가 1시간마다 실행된다. 기본(`CONSOLIDATION_MODE=link`)은 비슷한 에피소드 기억을 `REFERENCES` 관계로 잇기만 하고 요약을 만들지 않는다. `CONSOLIDATION_MODE=summarize`이면 LLM으로 핵심 사실을 요약해 시맨틱 메모리로 응축한다. 이름이 "수면 통합"인 것은, 인간이 자는 동안 단기 기억이 장기 기억으로 전환되는 기제를 모사하기 때문이다.

### monitoring

세 계층의 모니터링이 있다:
- **`ErrorLoggingService`**: LOW/MEDIUM/HIGH/CRITICAL 심각도와 DATABASE/NETWORK/VALIDATION 등 카테고리별 구조화된 오류 로깅.
- **`PerformanceMonitor`**: 메모리·CPU·데이터베이스 크기·쿼리 시간 경보를 모니터 소유 단일 스토어에 생성한다. `get_telemetry_summary`가 같은 생명주기 상태를 읽고, 알림 서비스는 경보를 복제하지 않고 전달 이벤트만 발행한다. (`performance_alerts` 도구 파일은 있으나 `tools/index.ts`의 `coreTools`에 등록되지 않음.)
- **`FailureDetector` + `ReflexionWorker`**: 반복 실패 패턴을 감지하고, `MetaMemoryIntrospectionService`가 신뢰도 낮은 기억을 식별해 자기 교정을 돕는다.
  `REFLEXION_OBSERVATION_ONLY`는 기본 off다. 켜면 실패 관찰·미검증 후보를 기존 절차와 분리한다([저장·조회 계약](../../guides/ko/reflexion-observations.md)).

### telemetry

도구 호출과 메모리 접근 패턴을 추적한다. `TelemetryService`가 `owner_id`/`agent_id` 기반으로 컨텍스트를 격리하여 에이전트별 사용 통계를 제공한다. `get_telemetry_summary` 도구로 조회하고, HTTP 관리 API로도 접근 가능하다.

`rejection_gate_drift_check` 배치는 기각 게이트 임계값이 아직 맞는지 `memory.search.gate_drift` 이벤트(`extra_data`)로 남긴다. 판정 필드는 다음과 같다.

- `alert`: `scale.alert` 이거나 `band.outcome` 이 `alert` 이면 true. 재측정이 필요하다는 신호이며 임계값을 바꾸지 않는다.
- `scale`: 활성 기억 수(`n_items`)가 활성 기준 N(`baseline_n_items`)의 2배 이상이면 `alert`. 빈 DB 에서 캡처한 기준(N 0)이면 `status` 가 `disabled_zero_baseline` 이고 이 규칙을 그 기준 동안 끈다(평소 `active`).
- `band.outcome`: 지난 ISO 주의 기각률이 참조 기각률 ± `max(3 시그마, 무릎 질량)` 안이면 `ok`, 밖이면 `alert`. 주 decided 가 100건 미만이면 `insufficient_n`, 활성 기준의 참조 분포가 아직 없으면 `reference_pending`. `band.reference_window_closed` 가 false 면 참조 창(측정 시각부터 7일)이 아직 열려 있고, true 인데 `reference_pending` 이면 창이 decided 100건 미만으로 닫혀 그 기준 동안 참조가 채워지지 않는다.

기준은 `rejection_gate_baseline` 테이블(migration 066, append-only)에 쌓이고 `get_telemetry_summary` 의 `search_quality.gate_drift` 가 최신 판정과 활성 기준을 보여 준다. 기준과 판정은 전역 값이라 `gate_drift` 는 owner 범위가 아닌 전역 범위 요약에만 실린다.

판정기 입력이나 모델을 바꾼 배포 뒤에는 `POST /api/v1/maintenance/rejection-gate-baseline` 로 기준을 다시 잡는다(임계값은 그대로, operator 토큰만 허용). 참조는 7일 뒤 채워지고 그 전 판정은 `reference_pending` 이다. 다시 잡은 행은 `source` 가 `measurement` 이고 `label_set_id` 가 비어 있어 라벨 팩 측정 기록과 구분된다. 부를 때마다 행이 하나 생기고 참조 창이 다시 열리며, 이미 채운 참조도 새 창으로 바뀐다. 규모 알림 기준(N)은 바뀌지 않는다(같은 임계값의 앞 기준 N 을 이어받는다). 임계값을 다시 쟀으면 임계값을 바꿔 새 기준을 남긴다. 주 중간에 다시 잡으면 그 주의 주별 판정에는 다시 잡기 전 판정도 섞인다.

---

## MCP 도구 목록

등록·기본 노출(`MEMENTO_TOOLSET=core` 4개)·전체 목록은 문서에 숫자를 적지 않는다. 정본은 [에이전트 아키텍처](../../agents/architecture.md)와 `packages/memento-core/src/tools/index.ts`, 계약 스냅샷 `toolset-surface.spec.ts`다.

---

## BatchScheduler와 백그라운드 파이프라인

`BatchScheduler`가 다음 작업들을 주기적으로 관리한다. 작업마다 타임아웃·재시도 정책이 있고, HTTP 관리 API(`/admin/batch/run`)로 수동 실행도 가능하다.

| 작업 | 기본 주기 | 역할 |
|------|-----------|------|
| `cleanup` | 24시간 | TTL 만료 기억 정리 (망각 정책) |
| `monitoring` | 5분 | 성능 지표 수집 |
| `healthcheck` | 5분 | 스케줄러·DB 상태 점검 |
| `sleep_consolidation_batch` | 1시간 | 비슷한 에피소드 잇기(기본), `summarize`이면 시맨틱 증류 |
| `quality_measurement_batch` | 24시간 | 메모리 품질 측정 |
| `memory_review_candidates` | 24시간 | 복습 후보 갱신 |
| `meta_memory_introspection` | 6시간 | 신뢰도 낮은 기억 식별 |
| `log_rotation` | 24시간 | 로그 파일 순환 |
| `telemetry_cleanup_batch` | 24시간 | 텔레메트리 데이터 정리 |
| `forgetting_event_cleanup_batch` | 24시간 | 오래된 망각 이벤트 정리 |
| `job_run_cleanup_batch` | 24시간 | 오래된 `job_run` 기록 정리 |
| `anchor_auto_refresh` | 6시간 | 앵커 자동 갱신 (`ANCHOR_AUTO_REFRESH_ENABLED`) |
| `embedding_reconciliation` | 24시간 | 누락·낡은 임베딩 재생성 |
| `rejection_gate_drift_check` | 24시간 | 기각 게이트 드리프트 판정을 `memory.search.gate_drift` 이벤트로 기록 (LLM 호출 없음, 게이트가 off 면 건너뜀) |

HTTP 서버를 띄운 프로세스는 `agent_session_sweep` 도 돌린다. 기동 때 한 번, 그 뒤 15분마다 `MEMENTO_AGENT_SESSION_ABANDONED_TTL_MS`(기본 하루) 넘게 이벤트가 없던 에이전트 세션을 `ABANDONED` 로 닫고 세션 요약 기억을 만든다. 세션 16개씩 묶어 닫고 요약하며, 묶음 사이에 다른 요청을 받는다. `POST /api/v1/agent/retention:enforce` 도 같은 방식으로 정리한다. WAL 체크포인트처럼 배치 작업을 끈 설치에서도 돈다.

`/admin/batch/run` 의 `jobType` 에는 위 이름과 `agent_session_sweep` 을 그대로 쓴다. 다른 이름은 400 `Invalid or unknown jobType` 이다. 등록 목록은 `infrastructure/scheduler/batch-scheduler/batch-scheduler-job-runners.ts`, 기본 주기는 `batch-scheduler-default-config.ts` 가 원본이다.

---

## 데이터베이스

Memento는 현재 **SQLite(better-sqlite3)** 단일 스토리지를 사용한다. WAL 모드로 동시 읽기 성능을 확보하고, `WalCheckpointScheduler`가 WAL 파일을 주기적으로 체크포인트한다. `DatabaseLockMonitor`가 잠금 경합을 감시한다.

주요 테이블:
- **`memory_item`**: 모든 기억의 홈. 타입, 내용, 중요도, 태그, 임베딩 메타, Triple 필드, 버전 필드 등이 한 테이블에 있다.
- **`memory_tag` / `memory_item_tag`**: N:N 태그 관계.
- **`memory_link`**: 기억 간 명시적 관계.
- **`memory_embedding`**: 벡터 임베딩 (sqlite-vec ANN 검색).
- **`memory_item_fts`** (가상 테이블): FTS5 전문 검색 인덱스.
- **`anchor`**: 앵커 영구 저장 (migration 004).
- **`meta_memory_stats`**: 기억별 리콜 성공/실패 통계.
- **`telemetry_events` / `telemetry_daily_metrics`**: 텔레메트리 데이터.
- **`rejection_gate_baseline`**: 기각 게이트 임계값을 잰 조건의 append-only 기록 (migration 066).
- **`memory_review_candidate`**: 복습 후보 목록.
- **`kg_triple`**: 기억에서 추출된 Knowledge Graph Triple (중복 제거 포함).

스키마 변경은 `packages/memento-core/src/infrastructure/database/sqlite/migration/migrations/` 아래 번호 순으로 실행되는 마이그레이션으로 관리된다. 실행 가능한 DDL의 원본은 `schema.sql`이다.

PostgreSQL, Redis, Kubernetes 기반 멀티테넌트 확장은 구현하지 않으며, 2026-11-13 방향 결정으로 계획에서도 제외했다([DIRECTION.md](../../DIRECTION.md)). 이전 계획은 [Memento-Milestones.md](../../reference/ko/Memento-Milestones.md)에 이력으로 남아 있다.

---

## 서비스 초기화 순서

서버가 시작될 때 `initializeServices(db)`가 다음 순서로 서비스를 초기화한다:

1. **검색 + 임베딩**: `HybridSearchEngine`, `MemoryEmbeddingService`, `ForgettingPolicyService`, `DatabaseOptimizer`
2. **구조화 로깅**: `ErrorLoggingService`
3. **앵커 스택**: `VectorSearchEngine`, `AnchorManager`
4. **실패 감지**: `FailureDetector`, `ReflexionWorker`
5. **모니터링 스케줄러**: `PerformanceMonitor`, `WalCheckpointScheduler`, `DatabaseLockMonitor`, `RuntimeDiagnosticsLogger`
6. **메타 + 콘솔리데이션**: `WriteCoalescingManager`, `ConsolidationScoreService`, `MetaMemoryService`
7. **배치 파이프라인**: `BatchScheduler`, `TelemetryService`, `RelationGraph`, `SleepConsolidationService`, `IntrospectionScanCache`
8. **런타임 진단 샘플러**: 부트스트랩 이벤트 기록

모든 서비스가 준비된 후에야 MCP 서버가 요청을 받기 시작한다.

---

관련 문서:
- [비동기 Augmentation 파이프라인](./async-augmentation-pipeline.md)
- [데이터베이스 설계](./database-design.md)
- [데이터베이스 ERD](./database-erd.md)
