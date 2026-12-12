# JSONL 메모리 Export / Import (DR·마이그레이션)

Issue #668 — `memory_item` 행과 선택적 `memory_relation`을 JSONL로 내보내고, 새 DB에 복원하는 운영 워크플로입니다.

**전체 복원이 아닙니다.** 이 형식은 `memory_item` 과 `memory_relation` 만 담습니다. 아래 사용자 데이터 표는 담지 않습니다: `core_memory`, `knowledge_vault`(remember 의 core, vault 타입), `feedback_event`, `anchor`, `memory_link`, `memory_tag`, `memory_item_tag`, `memory_provenance`, `memory_review_candidate`, `memory_supersede_candidate`, `memory_supersede_event`, `memory_content_history`, `procedural_execution_evidence`, `setting_override`, `setting_override_event`, `agent_session`, `agent_observation`, `agent_memory_promotion_candidate`, `process_attribute`. export 와 import 결과에 이 표들의 행 수가 나옵니다(`not_exported_user_data`, `not_imported_user_data`). **DB 전체를 되살리려면 `npm run db:backup` 파일 백업을 씁니다.**

## 언제 사용하나

| 시나리오 | 권장 도구 |
|----------|-----------|
| 기억 본문과 관계만 새 DB 로 옮기기(같은 버전) | `npm run memory:export` → 빈 새 DB 에 `npm run memory:import` |
| 파일 단위 백업 (전체 SQLite) | `npm run db:backup` |
| Admin UI/API 단건 내보내기 | `GET /admin/export?format=jsonl` (#672). manifest 가 없는 다른 형식이라 `memory:import` 로 가져올 수 없습니다 |

JSONL export는 **스키마 버전·체크섬 manifest**가 1행째에 포함되어 무결성 검증과 버전 호환 확인에 적합합니다.

## Export

export 는 DB 를 읽기 전용으로 엽니다(#1874). DB 가 없거나 마이그레이션이 대기 중이면 내보내지 않고 exit 1 로 끝납니다.

```bash
# 기본 (memory_item만)
DB_PATH=./data/memory.db npm run memory:export -- --output ./backup/memories.jsonl

# 관계 포함
DB_PATH=./data/memory.db npm run memory:export -- \
  --output ./backup/memories-with-relations.jsonl \
  --include-relations
```

출력 JSONL 형식:

1. **1행 (manifest)**: `schema_version`, `checksum` (sha256), `record_counts`, `exported_at`, `excluded_user_data`(담지 않은 사용자 데이터 표의 행 수. 표 이름과 건수만 적고 내용은 적지 않습니다)
2. **이후 행**: `{ "type": "memory_item"|"memory_relation", "row": { ... } }`

`schema_version` 은 원본 DB 에 적용된 가장 높은 번호 마이그레이션입니다(`memento_schema_version`). 행, 관계, 제외 표 행 수는 한 시점에서 읽습니다. 버전 기록이 없는 DB 는 export 하지 않습니다 (#1869).

## Import (fresh DB)

```bash
# 새 DB 경로 지정
npm run memory:import -- \
  --input ./backup/memories.jsonl \
  --target ./data/restored-memory.db

# 또는 DB_PATH로 대상 지정
DB_PATH=./data/restored-memory.db npm run memory:import -- --input ./backup/memories.jsonl
```

Import는:

- manifest `checksum` 검증
- `schema_version` 을 대상 DB 에 적용된 버전과 숫자로 비교 (#1869)
  - 같으면 가져옵니다.
  - export 가 더 옛 버전이면 `--allow-legacy` 가 있어야 가져옵니다. export 에 없는 새 컬럼은 기본값이 됩니다.
  - export 가 대상 DB 보다 새 버전이면 `--allow-legacy` 가 있어도 거부합니다. 대상에 없는 컬럼이 조용히 버려지기 때문입니다. 더 새 Memento 에서 만든 export 이니 Memento 를 올린 뒤 가져옵니다.
  - 버전이 같아도 export 의 컬럼이 대상 표에 없으면 거부합니다. 오류에는 컬럼 이름만 나옵니다.
- 비교하는 버전은 대상 DB 에 적용된 가장 높은 번호 마이그레이션입니다.
- 가져온 행에는 데이터 마이그레이션의 행 보정을 맞춥니다(#1872): 047(공백 형식 시각을 ISO-8601 UTC 로), 068(삭제됐는데 `deleted_at` 이 빈 행에 삭제 시각을 채우고 핀을 풂), 080(#2026 전에 NFD 로 저장된 본문, tags, project_id 등을 NFC 로, `nfc`. 같은 글 쌍은 세지 않음). 048, 049(중복 semantic 정리, triple 문장 복구)는 050 이 지운 triple 컬럼에 기대어 다시 돌릴 수 없습니다. 모든 import 에 적용하고, 고친 수를 결과의 `corrected_rows` 에 적습니다. 048, 049 까지 반영하려면 구 환경 DB 를 `db:backup` 파일로 옮겨 신 환경에서 기동합니다.
- 옛 export 의 컬럼 가운데 번호 마이그레이션이 지운 것(050 의 triple 컬럼 6개, 051 의 `consolidation_score`, `g_value`)은 그 마이그레이션보다 옛 export 일 때만 버리고 결과의 `dropped_columns` 에 적습니다. 목록에 없는 컬럼은 거부합니다.
- 옛 export 는 그 기억이 아직 없는 DB 에만 넣습니다. 같은 id 가 하나라도 있으면 거부합니다. 옛 export 에 없는 컬럼(`deleted_at`, `superseded_by` 등)이 대상 값으로 남아 두 시점이 섞인 행이 되기 때문입니다.
- `memory_item` → `memory_relation` 순으로 넣습니다. 같은 버전 export 를 같은 DB 에 다시 넣으면, 같은 id 의 기억과 같은 (source, target, type) 관계는 지우지 않고 export 의 값으로 고칩니다(#1872). 조회수 같은 카운터도 export 시점 값으로 돌아갑니다. 그 기억에 딸린 링크, 태그, 피드백, 임베딩은 남습니다.
- 권장은 빈 새 DB 에 넣는 것입니다.

**주의**: 임베딩, FTS, 벡터 테이블은 포함하지 않습니다. 가져온 뒤 서버를 띄우기 전에 가져온 DB 를 지정해 임베딩을 만듭니다. 설치본과 컨테이너의 명령은 [commands.md](../../agents/commands.md) 에 있습니다.

```bash
DB_PATH=./data/restored-memory.db npm run reindex-embeddings
```

재색인하지 않고 서버만 띄우면 `embedding_reconciliation` 배치가 기동 때와 하루 한 번, 한 번에 최대 1,000건씩 채웁니다. `BATCH_SCHEDULER_ENABLED=false` 면 돌지 않습니다.

## DR 워크플로 (권장)

1. **배포 때**: `npm run deploy:docker` 가 정지 전 원본 무결성 검사, 정지 뒤 파일 백업, 기동과 나란히 사본 무결성 검사를 한다
2. **기억 본문 사본**: `npm run memory:export -- --output ./backup/daily-$(date +%F).jsonl --include-relations`. 위 「전체 복원이 아닙니다」 의 표는 담지 않으므로 1번의 파일 백업을 대신하지 않습니다
3. **복구 연습** (스테이징):
   ```bash
   npm run memory:import -- --input ./backup/daily-YYYY-MM-DD.jsonl --target /tmp/restore.db
   npm run db:check-migration -- /tmp/restore.db
   ```
4. **프로덕션 복원**: 전체 복원은 1번의 `db:backup` 파일로 합니다. JSONL 로 되살릴 때는 MCP/HTTP 를 멈추고 **빈 새 DB 에** import 한 뒤 그 DB 로 기동하고 검색, 임베딩을 다시 만듭니다. 쓰던 DB 에 덮어 넣지 않습니다(이 형식이 담지 않는 표가 섞여 남습니다)

## 마이그레이션(버전 업) 시

1. 구 환경에서 JSONL export (`schema_version` 기록 확인)
2. 신 환경 Memento 설치. 새 DB 는 따로 만들지 않습니다. 다음 단계의 `memory:import` 가 `--target` DB 를 초기화합니다(`db:migrate` 는 기존 DB 만 받습니다)
3. 빈 새 DB 에 `memory:import -- --allow-legacy` (구 환경 export 는 신 환경보다 옛 버전입니다. 위의 데이터 마이그레이션 주의를 봅니다)
4. 데이터 마이그레이션까지 반영하려면 구 환경 DB 를 `db:backup` 파일로 옮겨 신 환경에서 기동하는 편이 낫습니다

## 관련 명령

| 명령 | 설명 |
|------|------|
| `npm run memory:export` | JSONL export |
| `npm run memory:import` | JSONL import |
| `npm run db:backup` | SQLite 파일 백업 |
| `npm run db:migrate` | 마이그레이션 적용 |
| `npm run db:check-migration` | 스키마 버전 확인 |

## 망각 이벤트 로그 (#669)

삭제 사유 audit trail은 별도 테이블 `memory_forgetting_event`에 기록됩니다.

- CLI: `npm run forgetting:events -- --memory-id <id>`
- Admin: `GET /admin/forgetting/events?memory_id=&action=&limit=`

자세한 필드: `reason`, `policy`, `forget_score`, `ttl_days`, `metadata_json`.
