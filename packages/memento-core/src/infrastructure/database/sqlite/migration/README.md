# 데이터베이스 마이그레이션 시스템

## 디렉토리 구조

```
packages/memento-core/src/infrastructure/database/sqlite/migration/
├── README.md                    # 이 파일
├── types.ts                     # 마이그레이션 타입 정의
├── migration-runner.ts          # 마이그레이션 실행 엔진
├── migration-detector.ts        # 마이그레이션 자동 감지
├── backup-manager.ts            # 백업 생성 및 복원 관리
├── schema-version-manager.ts    # 스키마 버전 관리
└── migrations/                  # 마이그레이션 스크립트 디렉터리
    ├── 002-mirix-schema-expansion.ts  # MIRIX 스키마 확장 마이그레이션
    └── ...
```

## 마이그레이션 스크립트 구조

각 마이그레이션 스크립트는 다음 인터페이스를 구현해야 합니다:

```typescript
export interface Migration {
  version: string;              // 마이그레이션 버전 (예: "002")
  name: string;                  // 마이그레이션 이름
  description: string;          // 마이그레이션 설명
  
  // 마이그레이션 실행 (Up)
  up(db: Database.Database): Promise<void>;
  
  // 마이그레이션 롤백 (Down)
  down(db: Database.Database): Promise<void>;
  
  // 마이그레이션 전 검증
  validateBefore(db: Database.Database): Promise<void>;
  
  // 마이그레이션 후 검증
  validateAfter(db: Database.Database): Promise<void>;
}
```

## 마이그레이션 실행 흐름

1. **마이그레이션 감지**: `migration-detector.ts`가 미실행 마이그레이션 감지
2. **백업 생성**: 남은 마이그레이션이 있으면 `backup-manager.ts`가 자동 백업을 만들고 integrity_check 로 검증
3. **쓰기 잠금**: 마이그레이션마다 `BEGIN IMMEDIATE` 로 쓰기 잠금을 잡는다. 같은 DB 를 올리는 다른 실행기가 있으면 `busy_timeout`(60초) 동안 기다리고, 넘으면 멈춘다
4. **기록 재확인**: 잠금 안에서 `memento_schema_version` 을 다시 읽어, 다른 실행기가 이미 적용한 버전은 건너뛴다 (#1905)
5. **검증과 실행**: 같은 트랜잭션 안에서 마이그레이션 전 검증, `up()`, 후 검증, 버전 기록을 하고 커밋
6. **실패 시**: SQL `ROLLBACK` 이 그 마이그레이션의 변경을 모두 되돌린다. 실행기는 `down()` 을 부르지 않고 기록도 지우지 않는다(남이 적용한 버전을 지우지 않게, #1905). `ROLLBACK` 자체가 실패하면 실행기는 `rollbackSuccess=false` 로 멈추고, 사용자가 backups 폴더의 자동 백업으로 직접 복구한다
7. **로깅**: 모든 단계를 로그 파일에 기록

새 DB(빈 폴더)는 위 흐름을 타지 않는다. `schema.sql` 을 적용하고 모든 마이그레이션 버전을 기준선으로 기록하는데, 이 둘을 한 쓰기 잠금(`BEGIN IMMEDIATE`) 안에서 한다. 같은 빈 DB 를 함께 초기화하는 다른 프로세스는 표와 기록이 다 있는 DB 나 빈 DB 만 본다. 표만 있고 기록이 없는 DB 를 보면 기존 DB 로 여겨 002 부터 다시 돌리다 `duplicate column name` 으로 멈췄다 (#1976).

2.3.15 이하가 표만 만들고 기준선을 못 쓴 DB(002 의 열 `memory_item.origin_source` 는 있고 `2.0` 기록은 없음)는 기동 때 `init-half-initialized.ts` 가 먼저 본다. 새 DB 와 비교해 schema.sql 이 넣는 행 말고는 비었으면 `backups/` 에 `VACUUM INTO` 로 백업한 뒤 쓰기 잠금 안에서 객체를 모두 지우고 새 DB 경로로 다시 만든다. 어느 판의 schema.sql 이 만들었는지 모르므로 기준선을 찍지 않는다. 행이 있거나 기록이 일부만 있으면 손대지 않고 복구 방법을 담은 오류를 던진다 (#1986).

## 스키마 버전 관리

`memento_schema_version` 테이블을 사용하여 스키마 버전을 추적합니다:

```sql
CREATE TABLE IF NOT EXISTS memento_schema_version (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  migration_name TEXT NOT NULL,
  checksum TEXT,  -- 마이그레이션 스크립트 체크섬
  applied_by TEXT DEFAULT 'system'
);
```

## 마이그레이션 파일 명명 규칙

- 형식: `{순번}-{이름}.ts`
- 예시: `002-mirix-schema-expansion.ts`
- 순번은 3자리 숫자로 시작 (001, 002, 003, ...)

## 로깅

마이그레이션 로그는 `data/logs/migration_{timestamp}.log`에 기록됩니다.

## 백업

마이그레이션 전 자동 백업은 `data/backups/memory-backup-{timestamp}.db`에 저장됩니다.
백업 보존 기간: 기본 30일 (설정 가능)
마이그레이션 백업을 만들면 바이트까지 같은 옛 자동 백업(같은 버전, 한 번에 최대 5개)을 지워, 실패하는 기동이 되풀이돼도 백업이 늘지 않는다.

