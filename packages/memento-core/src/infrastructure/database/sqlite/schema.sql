-- Memento MCP Server SQLite 스키마
-- M1 단계: 개인용 SQLite 임베디드 데이터베이스

-- 메인 기억 테이블
CREATE TABLE IF NOT EXISTS memory_item (
  id TEXT PRIMARY KEY,
  type TEXT CHECK (type IN ('working','episodic','semantic','procedural')) NOT NULL,
  content TEXT NOT NULL,
  importance REAL CHECK (importance >= 0 AND importance <= 1) DEFAULT 0.5,
  privacy_scope TEXT CHECK (privacy_scope IN ('private','team','public')) DEFAULT 'private',
  -- ponytail: DEFAULT 변경은 신규 DB에만 적용(SQLite는 기존 테이블 DEFAULT 소급 변경 불가). 기존 DB는 writer·마이그레이션 047로 정규화.
  created_at TIMESTAMP DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_accessed TIMESTAMP,
  pinned BOOLEAN DEFAULT FALSE,
  tags TEXT, -- JSON 배열로 저장
  source TEXT,
  view_count INTEGER DEFAULT 0,
  cite_count INTEGER DEFAULT 0,
  edit_count INTEGER DEFAULT 0,
  -- MIRIX Schema Expansion (v2.0) 추가 필드
  origin_source TEXT DEFAULT '{}', -- JSON 형식: {"tool": "remember", "caller": "user", "timestamp": "...", "context": {...}}
  task_goal TEXT, -- Procedural Memory 전용, 작업 목표
  steps TEXT, -- Procedural Memory 전용, JSON 배열 형식
  reflection_notes TEXT, -- Procedural Memory 전용, JSON 형식
  -- Procedural Memory Enhancement (v7.0) 추가 필드
  workflow_name TEXT, -- 프로세스 이름 (예: "데이터 마이그레이션", "API 배포")
  skill_name TEXT, -- 기술/능력 이름 (예: "스키마 백업", "데이터 검증")
  trigger_conditions TEXT, -- 트리거 조건 (JSON 객체 문자열)
  -- Procedural Version Management (Issue #57, migration 013)
  version INTEGER NULL,
  version_series_id TEXT NULL,
  -- Multi-agent ownership (Issue #57 Phase 2 D, migration 015)
  owner_id TEXT NULL,
  -- Memori Attribution (Issue #87, migration 016)
  process_id TEXT NULL,
  session_id TEXT NULL,
  -- Fact metadata (Issue #88, migration 017): semantic/Fact 표준 메타
  num_times INTEGER NOT NULL DEFAULT 1,
  last_mentioned_at TIMESTAMP,
  source_session_id TEXT,
  confidence REAL,
  -- Consolidation score (migration 003)
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TIMESTAMP,
  is_consolidated BOOLEAN DEFAULT FALSE,
  is_deleted BOOLEAN DEFAULT FALSE NOT NULL,
  deleted_at TEXT,
  -- Project-scoped memory (Issue #81, migration 032)
  project_id TEXT,
  -- Episodic work record JSON (Issue #1446, migration 057). Search text stays in content.
  work_record TEXT,
  -- Approved same-scope direct replacement (Issue #1551, migration 060). No FK: a deleted target revives this row.
  superseded_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_item_superseded_by
  ON memory_item(superseded_by) WHERE superseded_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memory_item_is_deleted_active
  ON memory_item(is_deleted)
  WHERE COALESCE(is_deleted, 0) = 0;
CREATE INDEX IF NOT EXISTS idx_memory_item_project_id_type
  ON memory_item(project_id, type)
  WHERE project_id IS NOT NULL;

-- 태그 테이블
CREATE TABLE IF NOT EXISTS memory_tag (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 메모리-태그 관계 테이블 (N:N)
CREATE TABLE IF NOT EXISTS memory_item_tag (
  memory_id TEXT NOT NULL,
  tag_id INTEGER NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id) REFERENCES memory_tag(id) ON DELETE CASCADE,
  PRIMARY KEY (memory_id, tag_id)
);

-- 기억 간 관계 테이블
CREATE TABLE IF NOT EXISTS memory_link (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation_type TEXT CHECK (relation_type IN ('cause_of', 'derived_from', 'duplicates', 'contradicts', 'version_of')) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (source_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  FOREIGN KEY (target_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  UNIQUE(source_id, target_id, relation_type)
);

-- 앵커 테이블 (3-slot 구조, migration 004 호환)
CREATE TABLE IF NOT EXISTS anchor (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  slot TEXT CHECK (slot IN ('A', 'B', 'C')) NOT NULL,
  memory_id TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE SET NULL,
  UNIQUE(agent_id, slot)
);
CREATE INDEX IF NOT EXISTS idx_anchor_agent_slot ON anchor(agent_id, slot);
CREATE INDEX IF NOT EXISTS idx_anchor_memory_id ON anchor(memory_id) WHERE memory_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_anchor_agent_memory ON anchor(agent_id, memory_id) WHERE memory_id IS NOT NULL;

-- 관계 엔진 (migration 005 호환)
CREATE TABLE IF NOT EXISTS memory_relation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.7 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  metadata TEXT,
  FOREIGN KEY (source_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  FOREIGN KEY (target_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  UNIQUE(source_id, target_id, relation_type)
);
CREATE TABLE IF NOT EXISTS relation_type_registry (
  type_name TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  description TEXT,
  applicable_types TEXT,
  default_confidence REAL DEFAULT 0.7,
  search_boost REAL DEFAULT 1.0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
-- #1376: source·target 단일 인덱스는 source_type·target_type·UNIQUE 접두사와 같다.
-- relation_type·confidence 단독 조회는 없다. 기존 DB는 마이그레이션 055가 지운다.
CREATE INDEX IF NOT EXISTS idx_memory_relation_source_type ON memory_relation(source_id, relation_type);
CREATE INDEX IF NOT EXISTS idx_memory_relation_target_type ON memory_relation(target_id, relation_type);
CREATE INDEX IF NOT EXISTS idx_relation_type_registry_category ON relation_type_registry(category);
-- #1882: 값은 마이그레이션 038 이 넣는 것과 같다(shared/types/relation.ts 의 지도에서 나온다). 1.29.0 부터 이 수정 전까지의 판으로 새로 만든 DB 는 옛 8행이 남는다(1.28.0 이전 판에서 올린 DB 는 038 이 돌아 같다).
INSERT OR IGNORE INTO relation_type_registry (type_name, category, description, applicable_types, default_confidence, search_boost)
VALUES ('CAUSES', 'Causal', '인과 관계: 한 기억이 다른 기억의 원인이 되는 관계', '["episodic"]', 0.7, 1.2),
       ('FOLLOWS', 'Temporal', '시간적 순서: 한 기억이 다른 기억 이후에 발생하는 관계', '["episodic","procedural"]', 0.7, 1.0),
       ('DEPENDS_ON', 'Structural', '의존 관계: 한 기억이 다른 기억에 의존하는 관계', '["semantic","procedural"]', 0.7, 1.1),
       ('BELONGS_TO', 'Structural', '포함 관계: 한 기억이 다른 기억에 속하는 관계', '["episodic","semantic"]', 0.7, 1.0),
       ('CONTRASTS_WITH', 'Semantic', '대조 관계: 한 기억이 다른 기억과 대조되는 관계', '["episodic","semantic"]', 0.7, 0.9),
       ('REFERENCES', 'Semantic', '참조 관계: 한 기억이 다른 기억을 참조하는 관계', '["working","episodic","semantic","procedural"]', 0.7, 0.8),
       ('VERSION_OF', 'Structural', '버전 관계: 새 절차 기억이 이전 절차 기억을 대체하는 관계', '["procedural"]', 0.7, 1.0),
       ('extracted_from', 'Structural', '추출 근거 관계: 의미 기억이 원본 기억에서 추출된 관계', '[]', 0.7, 0.7),
       ('supported_by', 'Structural', '근거 관계: 한 기억이 다른 기억의 근거가 되는 관계', '[]', 0.7, 0.7);

-- 피드백 이벤트 테이블
CREATE TABLE IF NOT EXISTS feedback_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  event TEXT CHECK (event IN ('used', 'edited', 'neglected', 'helpful', 'not_helpful')) NOT NULL,
  score REAL,
  comment TEXT,
  session_id TEXT,
  agent_id TEXT,
  score_breakdown_json TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);

-- 작업기억 버퍼 테이블 (세션별)
CREATE TABLE IF NOT EXISTS wm_buffer (
  session_id TEXT PRIMARY KEY,
  items TEXT NOT NULL, -- JSON 배열로 저장
  token_budget INTEGER DEFAULT 4000,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL
);

-- Process Attribute (Issue #91): process별 주제/속성, recall 스코어링용
CREATE TABLE IF NOT EXISTS process_attribute (
  process_id TEXT PRIMARY KEY,
  topics TEXT NULL,
  workflow_names TEXT NULL,
  skill_names TEXT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 인덱스 생성
CREATE INDEX IF NOT EXISTS idx_memory_item_type ON memory_item(type);
CREATE INDEX IF NOT EXISTS idx_memory_item_created_at ON memory_item(created_at);
CREATE INDEX IF NOT EXISTS idx_memory_item_last_accessed ON memory_item(last_accessed);
CREATE INDEX IF NOT EXISTS idx_memory_item_pinned ON memory_item(pinned);
CREATE INDEX IF NOT EXISTS idx_memory_item_privacy_scope ON memory_item(privacy_scope);
CREATE INDEX IF NOT EXISTS idx_memory_item_importance ON memory_item(importance);
-- idx_memory_item_user_id, idx_memory_item_project_id 제거: memory_item(id)는 PK로 이미 인덱스됨 (리뷰 P8)
-- Procedural Memory Enhancement (v7.0) 인덱스
CREATE INDEX IF NOT EXISTS idx_memory_item_workflow_name ON memory_item(workflow_name);
CREATE INDEX IF NOT EXISTS idx_memory_item_skill_name ON memory_item(skill_name);
-- Procedural Version Management (Issue #57 Phase 2 B, migration 014)
CREATE INDEX IF NOT EXISTS idx_memory_item_procedural_version_series ON memory_item(type, version_series_id) WHERE type = 'procedural';
CREATE INDEX IF NOT EXISTS idx_memory_item_procedural_version ON memory_item(type, version_series_id, version) WHERE type = 'procedural';
-- Multi-agent (Issue #57 Phase 2 D, migration 015)
CREATE INDEX IF NOT EXISTS idx_memory_item_owner_id ON memory_item(owner_id);
-- Memori Attribution (Issue #87, migration 016)
CREATE INDEX IF NOT EXISTS idx_memory_item_process_id ON memory_item(process_id);
CREATE INDEX IF NOT EXISTS idx_memory_item_session_id ON memory_item(session_id);

CREATE INDEX IF NOT EXISTS idx_memory_item_is_consolidated
  ON memory_item(type, is_consolidated)
  WHERE type = 'episodic';
-- Fact metadata (Issue #88, migration 017)
CREATE INDEX IF NOT EXISTS idx_memory_item_last_mentioned_at ON memory_item(last_mentioned_at);
CREATE INDEX IF NOT EXISTS idx_memory_item_num_times ON memory_item(num_times);

CREATE INDEX IF NOT EXISTS idx_memory_tag_memory_id ON memory_item_tag(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_tag_tag_id ON memory_item_tag(tag_id);

CREATE INDEX IF NOT EXISTS idx_memory_link_source ON memory_link(source_id);
CREATE INDEX IF NOT EXISTS idx_memory_link_target ON memory_link(target_id);

CREATE INDEX IF NOT EXISTS idx_feedback_memory_id ON feedback_event(memory_id);
CREATE INDEX IF NOT EXISTS idx_feedback_event ON feedback_event(event);
CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON feedback_event(created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_session ON feedback_event(session_id);
CREATE INDEX IF NOT EXISTS idx_feedback_agent ON feedback_event(agent_id);
CREATE INDEX IF NOT EXISTS idx_feedback_memory_created_at ON feedback_event(memory_id, created_at);

CREATE INDEX IF NOT EXISTS idx_wm_buffer_expires_at ON wm_buffer(expires_at);

-- FTS5 가상 테이블 (전문 검색)
CREATE VIRTUAL TABLE IF NOT EXISTS memory_item_fts USING fts5(
  content,
  tags,
  source,
  reflection_notes,
  content='memory_item',
  content_rowid='rowid'
);

-- FTS5 트리거 (자동 동기화, reflection_notes 정규화 포함)
-- Note: normalize_reflection_notes 함수는 데이터베이스 초기화 시 등록되어야 함
CREATE TRIGGER IF NOT EXISTS memory_item_fts_insert AFTER INSERT ON memory_item BEGIN
  INSERT INTO memory_item_fts(rowid, content, tags, source, reflection_notes)
  VALUES (new.rowid, new.content, new.tags, new.source, normalize_reflection_notes(new.reflection_notes));
END;

CREATE TRIGGER IF NOT EXISTS memory_item_fts_delete AFTER DELETE ON memory_item BEGIN
  INSERT INTO memory_item_fts(memory_item_fts, rowid, content, tags, source, reflection_notes)
  VALUES('delete', old.rowid, old.content, old.tags, old.source, normalize_reflection_notes(old.reflection_notes));
END;

CREATE TRIGGER IF NOT EXISTS memory_item_fts_update AFTER UPDATE ON memory_item BEGIN
  INSERT INTO memory_item_fts(memory_item_fts, rowid, content, tags, source, reflection_notes)
  VALUES('delete', old.rowid, old.content, old.tags, old.source, normalize_reflection_notes(old.reflection_notes));
  INSERT INTO memory_item_fts(rowid, content, tags, source, reflection_notes)
  VALUES (new.rowid, new.content, new.tags, new.source, normalize_reflection_notes(new.reflection_notes));
END;

-- 임베딩 저장 테이블 (다중 제공자/차원 지원)
CREATE TABLE IF NOT EXISTS memory_embedding (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  embedding_provider TEXT NOT NULL DEFAULT 'tfidf',
  projection_type TEXT NOT NULL DEFAULT 'native',
  embedding BLOB, -- float32 LE; NULL/empty allowed when dimensions=0
  dim INTEGER NOT NULL, -- 원본 벡터 차원
  dimensions INTEGER DEFAULT 0, -- 저장된 벡터 차원 (패딩/축소 적용 후)
  model TEXT, -- 사용된 모델명
  precision INTEGER DEFAULT 32, -- 벡터 정밀도 (float32 등)
  normalized BOOLEAN DEFAULT FALSE, -- 정규화 여부
  version INTEGER DEFAULT 1, -- 임베딩 버전
  created_by TEXT DEFAULT 'system',
  content_hash TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  UNIQUE(memory_id, embedding_provider, projection_type)
);

-- 임베딩 테이블 인덱스
CREATE INDEX IF NOT EXISTS idx_memory_embedding_memory_id ON memory_embedding(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_embedding_memory_provider ON memory_embedding(memory_id, embedding_provider);
CREATE INDEX IF NOT EXISTS idx_memory_embedding_provider_projection ON memory_embedding(embedding_provider, projection_type);
CREATE INDEX IF NOT EXISTS idx_memory_embedding_dimensions ON memory_embedding(dimensions);
CREATE INDEX IF NOT EXISTS idx_memory_embedding_model ON memory_embedding(model);
CREATE INDEX IF NOT EXISTS idx_memory_embedding_version ON memory_embedding(version);

CREATE TRIGGER IF NOT EXISTS memory_item_embedding_content_update
AFTER UPDATE OF content ON memory_item
WHEN OLD.content IS NOT NEW.content
BEGIN
  DELETE FROM memory_embedding WHERE memory_id = NEW.id;
END;

-- 임베딩 모델 레지스트리 (제공자별 차원 및 메타데이터)
CREATE TABLE IF NOT EXISTS embedding_model_registry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  projection_type TEXT NOT NULL DEFAULT 'native',
  dimensions INTEGER NOT NULL,
  vec_table TEXT, -- sqlite-vec 테이블명
  priority INTEGER DEFAULT 100,
  status TEXT CHECK (status IN ('active','inactive','deprecated')) DEFAULT 'active',
  last_checked TIMESTAMP,
  metadata TEXT,
  UNIQUE(provider, projection_type),
  UNIQUE(provider, model),
  UNIQUE(vec_table)
);

-- VEC 가상 테이블 (벡터 검색) - sqlite-vec 확장 필요
-- 주의: sqlite-vec 확장이 설치되어 있어야 함
-- distance_metric=cosine 필수 (issue #713): 미명시 시 vec0 기본값은 L2인데
-- 검색 mapper는 `1 - distance`를 cosine similarity로 해석하고 threshold(0.8/0.6/0.4)도 같은 가정을 쓴다.
-- 정의는 src/infrastructure/database/sqlite/vec-schema.ts(VEC_TABLES)와 동기화되어야 하며,
-- vec-schema.spec.ts가 이 파일과의 정합을 검증한다.
-- memory_item_vec (legacy float[384]) 는 마이그레이션 056에서 제거했다 (#1383).
-- tfidf·lightweight 는 memory_item_vec_tfidf (512) 만 쓴다.

-- 제공자별 VEC 테이블들
-- 왜 각 제공자별로 다른 차원인가? 각 임베딩 제공자가 다른 차원을 생성함
-- TF-IDF: 512차원 (VECTOR_SEARCH.PROVIDER_DIMENSIONS.tfidf)
CREATE VIRTUAL TABLE IF NOT EXISTS memory_item_vec_tfidf USING vec0(embedding float[512] distance_metric=cosine);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_item_vec_minilm USING vec0(embedding float[384] distance_metric=cosine);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_item_vec_openai USING vec0(embedding float[1536] distance_metric=cosine);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_item_vec_gemini USING vec0(embedding float[768] distance_metric=cosine);
-- Mock 임베딩 제공자 (오프라인 벤치마크 전용, 결정론적 64차원 해시 벡터)
CREATE VIRTUAL TABLE IF NOT EXISTS memory_item_vec_mock USING vec0(embedding float[64] distance_metric=cosine);

-- VEC 테이블 트리거 (임베딩이 생성될 때 자동으로 VEC 테이블에 추가)
-- 제공자별 테이블에 저장하도록 수정
CREATE TRIGGER IF NOT EXISTS memory_embedding_vec_insert AFTER INSERT ON memory_embedding BEGIN
  INSERT INTO memory_item_vec_tfidf(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'tfidf' AND NEW.dimensions = 512 AND NEW.projection_type = 'native';

  INSERT INTO memory_item_vec_minilm(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'minilm' AND NEW.dimensions = 384 AND NEW.projection_type IN ('native', 'window:0', 'window:1', 'window:2', 'window:3', 'window:4', 'window:5', 'window:6', 'window:7', 'window:8', 'window:9', 'window:10', 'window:11', 'window:12', 'window:13', 'window:14', 'window:15');

  INSERT INTO memory_item_vec_openai(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'openai' AND NEW.dimensions = 1536 AND NEW.projection_type = 'native';

  INSERT INTO memory_item_vec_gemini(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'gemini' AND NEW.dimensions = 768 AND NEW.projection_type = 'native';

  INSERT INTO memory_item_vec_mock(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'mock' AND NEW.dimensions = 64 AND NEW.projection_type = 'native';
END;

CREATE TRIGGER IF NOT EXISTS memory_embedding_vec_update AFTER UPDATE ON memory_embedding BEGIN
  DELETE FROM memory_item_vec_tfidf WHERE rowid = NEW.id;
  DELETE FROM memory_item_vec_minilm WHERE rowid = NEW.id;
  DELETE FROM memory_item_vec_openai WHERE rowid = NEW.id;
  DELETE FROM memory_item_vec_gemini WHERE rowid = NEW.id;
  DELETE FROM memory_item_vec_mock WHERE rowid = NEW.id;

  INSERT INTO memory_item_vec_tfidf(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'tfidf' AND NEW.dimensions = 512 AND NEW.projection_type = 'native';

  INSERT INTO memory_item_vec_minilm(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'minilm' AND NEW.dimensions = 384 AND NEW.projection_type IN ('native', 'window:0', 'window:1', 'window:2', 'window:3', 'window:4', 'window:5', 'window:6', 'window:7', 'window:8', 'window:9', 'window:10', 'window:11', 'window:12', 'window:13', 'window:14', 'window:15');

  INSERT INTO memory_item_vec_openai(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'openai' AND NEW.dimensions = 1536 AND NEW.projection_type = 'native';

  INSERT INTO memory_item_vec_gemini(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'gemini' AND NEW.dimensions = 768 AND NEW.projection_type = 'native';

  INSERT INTO memory_item_vec_mock(rowid, embedding)
  SELECT NEW.id, NEW.embedding
  WHERE NEW.embedding_provider = 'mock' AND NEW.dimensions = 64 AND NEW.projection_type = 'native';
END;

CREATE TRIGGER IF NOT EXISTS memory_embedding_vec_delete AFTER DELETE ON memory_embedding BEGIN
  DELETE FROM memory_item_vec_tfidf WHERE rowid = OLD.id;
  DELETE FROM memory_item_vec_minilm WHERE rowid = OLD.id;
  DELETE FROM memory_item_vec_openai WHERE rowid = OLD.id;
  DELETE FROM memory_item_vec_gemini WHERE rowid = OLD.id;
  DELETE FROM memory_item_vec_mock WHERE rowid = OLD.id;
END;

-- Core Memory 테이블 (MIRIX Schema Expansion v2.0)
-- Core Memory는 에이전트의 핵심 정체성, 지침, 인격 데이터를 저장합니다.
CREATE TABLE IF NOT EXISTS core_memory (
  core_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL DEFAULT 'default',
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  always_load BOOLEAN NOT NULL DEFAULT 0,
  origin_source TEXT DEFAULT '{}', -- JSON 형식
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(agent_id, key)
);

-- Core Memory 인덱스
CREATE INDEX IF NOT EXISTS idx_core_memory_agent_id ON core_memory(agent_id);
CREATE INDEX IF NOT EXISTS idx_core_memory_key ON core_memory(key);
CREATE INDEX IF NOT EXISTS idx_core_memory_created_at ON core_memory(created_at);
CREATE INDEX IF NOT EXISTS idx_core_memory_always_load ON core_memory(always_load);
CREATE INDEX IF NOT EXISTS idx_core_memory_version ON core_memory(version);

-- Core Memory updated_at 자동 업데이트 트리거
CREATE TRIGGER IF NOT EXISTS core_memory_update_timestamp 
AFTER UPDATE ON core_memory
BEGIN
  UPDATE core_memory 
  SET updated_at = CURRENT_TIMESTAMP 
  WHERE core_id = NEW.core_id;
END;

-- Knowledge Vault 테이블 (MIRIX Schema Expansion v2.0)
-- Knowledge Vault는 변경 불가능한 영구 지식 저장소입니다.
CREATE TABLE IF NOT EXISTS knowledge_vault (
  vault_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL DEFAULT 'default',
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  immutable BOOLEAN NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  previous_version_id TEXT, -- 이전 버전의 vault_id 참조
  admin_override BOOLEAN NOT NULL DEFAULT 0, -- 향후 관리자 Override 기능용
  deleted_at TIMESTAMP, -- 향후 Soft Delete 기능용
  origin_source TEXT DEFAULT '{}', -- JSON 형식
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(agent_id, key, version)
);

-- Knowledge Vault 인덱스
CREATE INDEX IF NOT EXISTS idx_knowledge_vault_agent_id ON knowledge_vault(agent_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_vault_key ON knowledge_vault(key);
CREATE INDEX IF NOT EXISTS idx_knowledge_vault_version ON knowledge_vault(version);
CREATE INDEX IF NOT EXISTS idx_knowledge_vault_deleted_at ON knowledge_vault(deleted_at);
CREATE INDEX IF NOT EXISTS idx_knowledge_vault_agent_key ON knowledge_vault(agent_id, key);

-- Knowledge Vault updated_at 자동 업데이트 트리거
CREATE TRIGGER IF NOT EXISTS knowledge_vault_update_timestamp 
AFTER UPDATE ON knowledge_vault
BEGIN
  UPDATE knowledge_vault 
  SET updated_at = CURRENT_TIMESTAMP 
  WHERE vault_id = NEW.vault_id;
END;

-- Telemetry (006-observability-telemetry, migrations 027–029)
CREATE TABLE IF NOT EXISTS telemetry_events (
  id          TEXT PRIMARY KEY,
  event_type  TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  owner_id    TEXT,
  latency_ms  INTEGER,
  outcome     TEXT NOT NULL,
  error_code  TEXT,
  extra_data  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_te_event_type  ON telemetry_events(event_type);
CREATE INDEX IF NOT EXISTS idx_te_request_id  ON telemetry_events(request_id);
CREATE INDEX IF NOT EXISTS idx_te_owner_id    ON telemetry_events(owner_id);
CREATE INDEX IF NOT EXISTS idx_te_created_at  ON telemetry_events(created_at);
CREATE INDEX IF NOT EXISTS idx_te_outcome_err ON telemetry_events(outcome)
  WHERE outcome != 'success';
CREATE INDEX IF NOT EXISTS idx_te_event_type_created_at ON telemetry_events(event_type, created_at);

CREATE TABLE IF NOT EXISTS telemetry_daily_metrics (
  id              TEXT PRIMARY KEY,
  date            TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  owner_id        TEXT NOT NULL DEFAULT '',
  event_count     INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms  REAL,
  error_count     INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(date, event_type, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_tdm_date       ON telemetry_daily_metrics(date);
CREATE INDEX IF NOT EXISTS idx_tdm_event_type ON telemetry_daily_metrics(event_type);
CREATE INDEX IF NOT EXISTS idx_tdm_owner_id   ON telemetry_daily_metrics(owner_id);

-- 사용 집계 (migration 069, #1768): 접속 클라이언트, 접속 방식, 프로토콜 시대, 도구별 일별 횟수. 로컬에만 둔다.
-- 이 정의는 069-usage-daily-count.ts 의 usageDailyCountDdl() 과 같아야 한다(spec 이 대조한다).
CREATE TABLE IF NOT EXISTS usage_daily_count (
  day               TEXT    NOT NULL CHECK (length(day) = 10),
  client_name       TEXT    NOT NULL CHECK (client_name IN ('claude-code', 'cursor', 'opencode', 'other', 'unknown')),
  client_version    TEXT    NOT NULL CHECK (client_version = ''
                                       OR (length(client_version) <= 24
                                           AND client_version NOT GLOB '*[^0-9.]*'
                                           AND client_version NOT GLOB '*..*'
                                           AND client_version NOT GLOB '.*'
                                           AND client_version NOT GLOB '*.'
                                           AND length(client_version) - length(replace(client_version, '.', '')) = 2)),
  connection_method TEXT    NOT NULL CHECK (connection_method IN ('stdio', 'http-streamable', 'http-sse', 'websocket', 'rest')),
  era               TEXT    NOT NULL CHECK (era IN ('legacy', 'modern', 'none')),
  request_kind      TEXT    NOT NULL CHECK (request_kind IN ('initialize', 'tools/list', 'tools/call')),
  tool              TEXT    NOT NULL CHECK (length(tool) <= 64 AND tool NOT GLOB '*[^a-z0-9_]*'),
  outcome           TEXT    NOT NULL CHECK (outcome IN ('success', 'error')),
  error_code        INTEGER NOT NULL CHECK (error_code IN (0, -32602, -32603, -32003, -32009, -32601, -1)),
  count             INTEGER NOT NULL CHECK (count >= 1),
  PRIMARY KEY (day, client_name, client_version, connection_method, era, request_kind, tool, outcome, error_code),
  CHECK ((outcome = 'success') = (error_code = 0))
) WITHOUT ROWID;

-- 자동 병합이 덮어쓴 옛 본문 이력 (migration 072, #1923). 이 정의는 072-memory-content-history.ts 의 memoryContentHistoryDdl() 과 같아야 한다(spec 이 대조한다).
CREATE TABLE IF NOT EXISTS memory_content_history (
  id                         TEXT PRIMARY KEY,
  memory_id                  TEXT NOT NULL,
  reason                     TEXT NOT NULL CHECK (reason IN ('near_duplicate_merge')),
  content                    TEXT NOT NULL,
  content_sha256             TEXT NOT NULL,
  tags                       TEXT,
  importance                 REAL,
  num_times                  INTEGER,
  replaced_by_content_sha256 TEXT NOT NULL,
  fact_containment           REAL,
  word_containment           REAL,
  row_snapshot               TEXT,
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_memory_content_history_memory
  ON memory_content_history(memory_id, created_at);
CREATE TRIGGER IF NOT EXISTS trg_memory_content_history_purge
  AFTER UPDATE OF is_deleted ON memory_item
  WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
BEGIN
  DELETE FROM memory_content_history WHERE memory_id = NEW.id;
END;

-- 소리 첨부 받아쓰기 작업 (migration 079, #1937 spec 19.2). 이 정의는 079-attachment-transcription-job.ts 의
-- attachmentTranscriptionJobDdl() 과 같아야 한다(spec 이 대조한다). 외래키를 두지 않고 기억 삭제는 두 트리거가 맡는다.
-- 소리 sha256 은 고쳐 쓰지 않는 attachment_transcription_audio 에만 둔다(색인 없음, 옛 칸에 지문이 남지 않게).
CREATE TABLE IF NOT EXISTS attachment_transcription_job (
  id          TEXT PRIMARY KEY,
  memory_id   TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'cancelled')),
  spool_ext   TEXT NOT NULL CHECK (spool_ext IN ('wav', 'flac', 'ogg', 'mp3', 'm4a')),
  size_bytes  INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  text_budget INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  child       TEXT,
  created_at  TEXT NOT NULL,
  started_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_attachment_transcription_job_state
  ON attachment_transcription_job(state, created_at);
CREATE INDEX IF NOT EXISTS idx_attachment_transcription_job_memory
  ON attachment_transcription_job(memory_id);
CREATE TABLE IF NOT EXISTS attachment_transcription_audio (
  job_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_attachment_transcription_job_soft_delete
  AFTER UPDATE OF is_deleted ON memory_item
  WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
BEGIN
  UPDATE attachment_transcription_job SET state = 'cancelled'
    WHERE memory_id = NEW.id AND state IN ('queued', 'running', 'done');
END;
CREATE TRIGGER IF NOT EXISTS trg_attachment_transcription_job_hard_delete
  AFTER DELETE ON memory_item
BEGIN
  DELETE FROM attachment_transcription_audio
    WHERE job_id IN (SELECT id FROM attachment_transcription_job WHERE memory_id = OLD.id);
  UPDATE attachment_transcription_job SET state = 'cancelled'
    WHERE memory_id = OLD.id AND state IN ('queued', 'running', 'done');
END;

-- 그림 설명 작업 (migration 081, Issue #1937)
CREATE TABLE IF NOT EXISTS attachment_description_job (
  id              TEXT PRIMARY KEY,
  memory_id       TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('queued', 'running', 'cancelled')),
  next_attempt_at INTEGER NOT NULL,
  interrupts      INTEGER NOT NULL DEFAULT 0,
  unavailable     INTEGER NOT NULL DEFAULT 0,
  rejects         INTEGER NOT NULL DEFAULT 0,
  lease_owner     TEXT,
  lease_until     INTEGER,
  child           TEXT,
  created_at      TEXT NOT NULL,
  started_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_attachment_description_job_due
  ON attachment_description_job(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_attachment_description_job_memory
  ON attachment_description_job(memory_id);
CREATE TRIGGER IF NOT EXISTS trg_attachment_description_job_soft_delete
  AFTER UPDATE OF is_deleted ON memory_item
  WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
BEGIN
  UPDATE attachment_description_job SET state = 'cancelled'
    WHERE memory_id = NEW.id AND state IN ('queued', 'running');
END;
CREATE TRIGGER IF NOT EXISTS trg_attachment_description_job_hard_delete
  AFTER DELETE ON memory_item
BEGIN
  UPDATE attachment_description_job SET state = 'cancelled'
    WHERE memory_id = OLD.id AND state IN ('queued', 'running');
END;

-- 첨부 복사본 (migration 082, Issue #1937)
CREATE TABLE IF NOT EXISTS attachment_store_id (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  id  TEXT NOT NULL
);
INSERT OR IGNORE INTO attachment_store_id (one, id) VALUES (1, lower(hex(randomblob(16))));
CREATE TABLE IF NOT EXISTS memory_attachment (
  id            TEXT PRIMARY KEY,
  memory_id     TEXT NOT NULL,
  role          TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  store_folder  TEXT NOT NULL,
  media_type    TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (memory_id, source_sha256, role, store_folder)
);
CREATE INDEX IF NOT EXISTS idx_memory_attachment_sha ON memory_attachment (sha256);

-- Quality assurance (migration 009: 009-quality-assurance-schema.sql)
-- 품질 측정 이력: measurement_type 'batch'|'test'|'manual', status 'success'|'warning'|'error'
CREATE TABLE IF NOT EXISTS quality_measurement_history (
  id TEXT PRIMARY KEY,
  measurement_type TEXT NOT NULL CHECK (measurement_type IN ('batch', 'test', 'manual')),
  measured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  metrics TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'warning', 'error')) DEFAULT 'success',
  warnings TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 최신 품질 지표 (namespace, key, context 별)
CREATE TABLE IF NOT EXISTS quality_metrics (
  metric_namespace TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT 'default',
  metric_value REAL NOT NULL,
  measured_at TIMESTAMP NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pass', 'warning', 'fail')) DEFAULT 'pass',
  threshold_value REAL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (metric_namespace, metric_key, context)
);

-- 품질 임계값 (threshold_type 'min'|'max')
CREATE TABLE IF NOT EXISTS quality_thresholds (
  metric_namespace TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT 'default',
  threshold_value REAL NOT NULL,
  threshold_type TEXT NOT NULL CHECK (threshold_type IN ('min', 'max')),
  description TEXT,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (metric_namespace, metric_key, context)
);

CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_measured_at
  ON quality_measurement_history(measured_at);
CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_type
  ON quality_measurement_history(measurement_type);
CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_status
  ON quality_measurement_history(status);

CREATE INDEX IF NOT EXISTS idx_quality_metrics_namespace_key
  ON quality_metrics(metric_namespace, metric_key);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_context
  ON quality_metrics(context);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_status
  ON quality_metrics(status);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_measured_at
  ON quality_metrics(measured_at);

CREATE INDEX IF NOT EXISTS idx_quality_thresholds_namespace_key
  ON quality_thresholds(metric_namespace, metric_key);
CREATE INDEX IF NOT EXISTS idx_quality_thresholds_context
  ON quality_thresholds(context);

-- Meta memory statistics (migration 011: 011-meta-memory-stats-schema.sql)
-- recall 통계: memory_item 삭제 시 CASCADE
CREATE TABLE IF NOT EXISTS meta_memory_stats (
  memory_id TEXT PRIMARY KEY,
  recall_count INTEGER DEFAULT 0 NOT NULL,
  success_count INTEGER DEFAULT 0 NOT NULL,
  failure_count INTEGER DEFAULT 0 NOT NULL,
  avg_confidence REAL DEFAULT 0.0 NOT NULL,
  last_recalled_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_recall_count ON meta_memory_stats(recall_count DESC);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_avg_confidence ON meta_memory_stats(avg_confidence DESC);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_last_recalled_at ON meta_memory_stats(last_recalled_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_failure_count ON meta_memory_stats(failure_count DESC);

CREATE TRIGGER IF NOT EXISTS trigger_meta_memory_stats_updated_at
  AFTER UPDATE ON meta_memory_stats
  FOR EACH ROW
  WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE meta_memory_stats
  SET updated_at = CURRENT_TIMESTAMP
  WHERE memory_id = NEW.memory_id;
END;

-- Memory review candidates (migration 033, Issue #240)
CREATE TABLE IF NOT EXISTS memory_review_candidate (
  id TEXT PRIMARY KEY NOT NULL,
  memory_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','reviewed','dismissed','expired')),
  priority REAL NOT NULL,
  reason TEXT NOT NULL,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_at TEXT,
  dismissed_at TEXT,
  metadata_json TEXT,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_review_candidate_pending_memory_id
  ON memory_review_candidate(memory_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_memory_review_candidate_queue
  ON memory_review_candidate(status, priority DESC, due_at ASC);

-- Pending review queue health snapshots (migration 034, Issue #294)
CREATE TABLE IF NOT EXISTS memory_review_queue_health_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sampled_at TEXT NOT NULL,
  pending_total INTEGER NOT NULL,
  created_last_1h INTEGER NOT NULL,
  reviewed_last_1h INTEGER NOT NULL,
  dismissed_last_1h INTEGER NOT NULL,
  expired_last_1h INTEGER NOT NULL,
  created_last_24h INTEGER NOT NULL,
  reviewed_last_24h INTEGER NOT NULL,
  dismissed_last_24h INTEGER NOT NULL,
  expired_last_24h INTEGER NOT NULL,
  net_flow_1h INTEGER NOT NULL,
  processing_ratio_1h REAL
);
CREATE INDEX IF NOT EXISTS idx_memory_review_queue_health_sampled
  ON memory_review_queue_health_snapshot(sampled_at DESC);

-- Agent lifecycle persistence (migration 035, Issue #454)
CREATE TABLE IF NOT EXISTS agent_session (
  id TEXT PRIMARY KEY,
  adapter_name TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  contract_version INTEGER NOT NULL,
  owner_id TEXT,
  project_id TEXT,
  process_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('ACTIVE','COMPACTING','STOPPING','COMPLETED','DEGRADED','ABANDONED')
  ),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  last_event_at TEXT NOT NULL,
  max_sequence_no INTEGER NOT NULL DEFAULT 0,
  agent_metadata_json TEXT,
  summary_memory_id TEXT,
  degraded_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (summary_memory_id) REFERENCES memory_item(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_session_status_last_event
  ON agent_session(status, last_event_at);
CREATE INDEX IF NOT EXISTS idx_agent_session_scope
  ON agent_session(owner_id, project_id, process_id);

CREATE TABLE IF NOT EXISTS agent_observation (
  id TEXT PRIMARY KEY,
  adapter_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('SESSION_START','USER_PROMPT','TOOL_RESULT','PRE_COMPACT','STOP')
  ),
  sequence_no INTEGER NOT NULL CHECK (sequence_no >= 0),
  tool_name TEXT,
  outcome TEXT,
  payload_json TEXT,
  payload_sha256 TEXT NOT NULL,
  redaction_metadata_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (
    status IN ('ACCEPTED','REDACTED','DUPLICATE','DROPPED','DEGRADED','INVALID')
  ),
  drop_reason TEXT,
  late_arrival INTEGER NOT NULL DEFAULT 0 CHECK (late_arrival IN (0, 1)),
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  expires_at TEXT,
  FOREIGN KEY (session_id) REFERENCES agent_session(id) ON DELETE CASCADE,
  UNIQUE(adapter_name, event_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_observation_timeline
  ON agent_observation(session_id, sequence_no, occurred_at, received_at, id);
CREATE INDEX IF NOT EXISTS idx_agent_observation_expires_at
  ON agent_observation(expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_observation_status_drop
  ON agent_observation(status, drop_reason);

CREATE TABLE IF NOT EXISTS memory_provenance (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  session_id TEXT,
  observation_id TEXT,
  derivation_type TEXT NOT NULL,
  source_deleted INTEGER NOT NULL DEFAULT 0 CHECK (source_deleted IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (session_id IS NOT NULL OR observation_id IS NOT NULL),
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  UNIQUE(memory_id, observation_id, derivation_type)
);
CREATE INDEX IF NOT EXISTS idx_memory_provenance_memory
  ON memory_provenance(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_provenance_session
  ON memory_provenance(session_id);
CREATE INDEX IF NOT EXISTS idx_memory_provenance_observation
  ON memory_provenance(observation_id);

-- Reviewable semantic/procedural promotion candidates (migration 036, Issue #465)
CREATE TABLE IF NOT EXISTS agent_memory_promotion_candidate (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  summary_memory_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('semantic', 'procedural')),
  category TEXT NOT NULL CHECK (category IN ('decision', 'error_resolution', 'procedure')),
  content TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence_observation_ids_json TEXT NOT NULL,
  merge_target_memory_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  memory_id TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_at TEXT,
  FOREIGN KEY (session_id) REFERENCES agent_session(id) ON DELETE CASCADE,
  FOREIGN KEY (summary_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  FOREIGN KEY (merge_target_memory_id) REFERENCES memory_item(id) ON DELETE SET NULL,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memory_promotion_queue
  ON agent_memory_promotion_candidate(status, confidence DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_memory_promotion_session
  ON agent_memory_promotion_candidate(session_id, created_at);

-- Explainable forgetting audit log (migration 037, Issue #669)
CREATE TABLE IF NOT EXISTS memory_forgetting_event (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('soft', 'hard', 'review', 'undelete')),
  reason TEXT NOT NULL,
  policy TEXT NOT NULL,
  forget_score REAL,
  ttl_days INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  metadata_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_forgetting_event_memory_id
  ON memory_forgetting_event(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_forgetting_event_action
  ON memory_forgetting_event(action);
CREATE INDEX IF NOT EXISTS idx_memory_forgetting_event_created_at
  ON memory_forgetting_event(created_at);

-- Append-only tamper-evident audit chain (migrations 040 and 042)
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor_id TEXT,
  owner_id TEXT,
  agent_id TEXT,
  transport TEXT NOT NULL CHECK (transport IN ('mcp_stdio', 'mcp_http', 'mcp_ws', 'rest', 'http_admin')),
  tool_or_endpoint TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('read', 'write', 'delete', 'admin', 'auth_denied')),
  target_uri TEXT,
  result_status TEXT NOT NULL CHECK (result_status IN ('success', 'failure', 'denied')),
  evidence_mode TEXT NOT NULL CHECK (evidence_mode IN ('full', 'redacted', 'metadata_only', 'unavailable')),
  request_seen INTEGER NOT NULL CHECK (request_seen IN (0, 1)),
  response_seen INTEGER NOT NULL CHECK (response_seen IN (0, 1)),
  tool_args_state TEXT NOT NULL CHECK (tool_args_state IN ('captured', 'redacted', 'omitted')),
  output_state TEXT NOT NULL CHECK (output_state IN ('captured', 'truncated', 'omitted')),
  audit_verdict TEXT NOT NULL CHECK (audit_verdict IN ('pass', 'fail', 'incomplete')),
  coverage_gap TEXT CHECK (coverage_gap IS NULL OR coverage_gap IN (
    'audit_write_failed', 'actor_unverified', 'payload_redacted', 'output_truncated', 'retention_conflict'
  )),
  previous_hash TEXT,
  current_hash TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_log_filter ON audit_log(action, transport, timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_id, timestamp);
CREATE TRIGGER IF NOT EXISTS audit_log_prevent_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
CREATE TRIGGER IF NOT EXISTS audit_log_prevent_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- Durable batch job execution history (migration 044, Issue #833)
CREATE TABLE IF NOT EXISTS job_run (
  id TEXT PRIMARY KEY,
  job_name TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  duration_ms INTEGER NOT NULL,
  processed INTEGER,
  error_count INTEGER,
  details_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_run_job_started
  ON job_run(job_name, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_run_started
  ON job_run(started_at);

-- Structured per-run logs (migration 045, Issue #834)
CREATE TABLE IF NOT EXISTS job_run_log (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
  message TEXT NOT NULL,
  context_json TEXT,
  FOREIGN KEY (run_id) REFERENCES job_run(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_job_run_log_run_ts
  ON job_run_log(run_id, ts ASC, id ASC);

-- LLM usage observability (migration 058, Issue #1546)
CREATE TABLE IF NOT EXISTS llm_usage_attempt (
  id                  TEXT PRIMARY KEY,
  logical_request_id  TEXT NOT NULL,
  attempt_index       INTEGER NOT NULL,
  feature             TEXT NOT NULL,
  provider            TEXT NOT NULL,
  model               TEXT NOT NULL,
  outcome             TEXT NOT NULL,
  failure_reason      TEXT,
  attempt_coverage    TEXT NOT NULL,
  input_tokens        INTEGER,
  output_tokens       INTEGER,
  usage_unknown       INTEGER NOT NULL DEFAULT 0,
  latency_ms          INTEGER,
  run_id              TEXT,
  pacific_date        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_attempt_pacific_feature
  ON llm_usage_attempt(pacific_date, feature);
CREATE INDEX IF NOT EXISTS idx_llm_usage_attempt_logical
  ON llm_usage_attempt(logical_request_id);

CREATE TABLE IF NOT EXISTS llm_usage_logical (
  id                  TEXT PRIMARY KEY,
  logical_request_id  TEXT NOT NULL UNIQUE,
  feature             TEXT NOT NULL,
  provider            TEXT,
  model               TEXT,
  final_path          TEXT NOT NULL,
  final_reason        TEXT,
  attempt_count       INTEGER NOT NULL,
  rate_limited_count  INTEGER NOT NULL,
  run_id              TEXT,
  pacific_date        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_logical_pacific_feature
  ON llm_usage_logical(pacific_date, feature);

-- Supersede candidates (migration 059, Issue #1548; partial 과 old_evidence_quote 는 migration 073, #1943): 판정 기록만 남기고 memory_item 은 바꾸지 않는다
CREATE TABLE IF NOT EXISTS memory_supersede_candidate (
  id                     TEXT PRIMARY KEY,
  old_memory_id          TEXT NOT NULL,
  new_memory_id          TEXT NOT NULL,
  owner_id               TEXT,
  project_id             TEXT,
  privacy_scope          TEXT NOT NULL,
  memory_type            TEXT NOT NULL,
  verdict                TEXT NOT NULL CHECK (verdict IN ('confirmed', 'partial', 'pending', 'compatible')),
  rationale              TEXT NOT NULL,
  evidence_quote         TEXT,
  old_evidence_quote     TEXT,
  rejudge_requested_at   TEXT,
  old_content_sha256     TEXT NOT NULL,
  new_content_sha256     TEXT NOT NULL,
  provider               TEXT NOT NULL,
  model                  TEXT NOT NULL,
  prompt_version         TEXT NOT NULL,
  input_hash             TEXT NOT NULL UNIQUE,
  llm_logical_request_id TEXT,
  created_at             TEXT NOT NULL,
  dismissed_at           TEXT,
  FOREIGN KEY (old_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  FOREIGN KEY (new_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_memory_supersede_candidate_old
  ON memory_supersede_candidate(old_memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_supersede_candidate_new
  ON memory_supersede_candidate(new_memory_id);

-- Supersede audit events (migration 060, Issue #1551; kept 는 migration 074, #1943): 기억이 지워져도 남도록 FK 를 걸지 않는다
CREATE TABLE IF NOT EXISTS memory_supersede_event (
  id                 TEXT PRIMARY KEY,
  action             TEXT NOT NULL CHECK (action IN ('applied', 'restored', 'dismissed', 'kept')),
  old_memory_id      TEXT NOT NULL,
  new_memory_id      TEXT NOT NULL,
  candidate_id       TEXT,
  actor              TEXT NOT NULL,
  reason             TEXT,
  old_content_sha256 TEXT NOT NULL,
  new_content_sha256 TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_supersede_event_old
  ON memory_supersede_event(old_memory_id);

-- Supersede judge parse failures (migration 075, Issue #1939): 같은 입력이 일정 횟수 실패하면 스캔이 건너뛴다
CREATE TABLE IF NOT EXISTS memory_supersede_judge_failure (
  old_memory_id  TEXT NOT NULL,
  new_memory_id  TEXT NOT NULL,
  input_hash     TEXT NOT NULL,
  failure_count  INTEGER NOT NULL DEFAULT 1,
  last_reason    TEXT NOT NULL,
  last_failed_at TEXT NOT NULL,
  PRIMARY KEY (old_memory_id, new_memory_id, input_hash),
  FOREIGN KEY (old_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
  FOREIGN KEY (new_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_memory_supersede_judge_failure_new
  ON memory_supersede_judge_failure(new_memory_id);

-- Consolidation restart cache (migration 076, Issue #1972): 재기동 뒤에도 군집 판정 점수와 라벨 뗀 군집용 벡터를 다시 계산하지 않는다. 둘 다 본문에서 다시 만들 수 있는 값
CREATE TABLE IF NOT EXISTS cluster_judge_score (
  cache_key    TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  score        REAL NOT NULL,
  last_used_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cluster_judge_score_scope_used
  ON cluster_judge_score(scope, last_used_at);

CREATE TABLE IF NOT EXISTS consolidation_label_free_vector (
  memory_id   TEXT PRIMARY KEY,
  content_key TEXT NOT NULL,
  embedding   BLOB NOT NULL,
  updated_at  TEXT NOT NULL,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);

-- Procedural execution evidence (migration 061, Issue #1550): 실행한 행이 지워져도 남도록 FK 를 걸지 않는다
CREATE TABLE IF NOT EXISTS procedural_execution_evidence (
  id             TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL UNIQUE,
  memory_id      TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  case_id        TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('replay', 'held_out')),
  environment    TEXT NOT NULL,
  tool_version   TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  detail         TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_procedural_execution_evidence_memory
  ON procedural_execution_evidence(memory_id, environment, tool_version);
CREATE TRIGGER IF NOT EXISTS procedural_execution_evidence_prevent_update
BEFORE UPDATE ON procedural_execution_evidence
BEGIN
  SELECT RAISE(ABORT, 'procedural_execution_evidence is append-only');
END;
CREATE TRIGGER IF NOT EXISTS procedural_execution_evidence_prevent_delete
BEFORE DELETE ON procedural_execution_evidence
BEGIN
  SELECT RAISE(ABORT, 'procedural_execution_evidence is append-only');
END;

-- Runtime setting override (migration 063, Issue #1582): 이력은 override 행이 지워져도 남도록 FK 를 걸지 않는다
CREATE TABLE IF NOT EXISTS setting_override (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS setting_override_event (
  id             TEXT PRIMARY KEY,
  setting_key    TEXT NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('set', 'revert')),
  previous_value TEXT,
  new_value      TEXT,
  actor          TEXT NOT NULL,
  reason         TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_setting_override_event_key
  ON setting_override_event(setting_key, created_at);
CREATE TRIGGER IF NOT EXISTS setting_override_event_prevent_update
BEFORE UPDATE ON setting_override_event
BEGIN
  SELECT RAISE(ABORT, 'setting_override_event is append-only');
END;
CREATE TRIGGER IF NOT EXISTS setting_override_event_prevent_delete
BEFORE DELETE ON setting_override_event
BEGIN
  SELECT RAISE(ABORT, 'setting_override_event is append-only');
END;

-- Ranking weight proposal (migration 064, Issue #1584): 행은 고치지 않고 preview_json/previewed_at 만 한 번 채운다
CREATE TABLE IF NOT EXISTS ranking_weight_proposal (
  id            TEXT PRIMARY KEY,
  actor         TEXT NOT NULL,
  reason        TEXT NOT NULL,
  current_json  TEXT NOT NULL,
  proposed_json TEXT NOT NULL,
  patch         TEXT NOT NULL,
  preview_json  TEXT,
  previewed_at  TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ranking_weight_proposal_created
  ON ranking_weight_proposal(created_at);
CREATE TRIGGER IF NOT EXISTS ranking_weight_proposal_guard_update
BEFORE UPDATE ON ranking_weight_proposal
WHEN OLD.preview_json IS NOT NULL OR OLD.previewed_at IS NOT NULL
  OR NEW.preview_json IS NULL OR NEW.previewed_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.actor IS NOT OLD.actor OR NEW.reason IS NOT OLD.reason
  OR NEW.current_json IS NOT OLD.current_json OR NEW.proposed_json IS NOT OLD.proposed_json
  OR NEW.patch IS NOT OLD.patch OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'ranking_weight_proposal is append-only');
END;
CREATE TRIGGER IF NOT EXISTS ranking_weight_proposal_prevent_delete
BEFORE DELETE ON ranking_weight_proposal
BEGIN
  SELECT RAISE(ABORT, 'ranking_weight_proposal is append-only');
END;

-- Rejection gate baseline (migration 066, Issue #1681): 임계값을 잰 조건의 append-only 기록. 시드는 마이그레이션에서만 넣는다
CREATE TABLE IF NOT EXISTS rejection_gate_baseline (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  threshold                REAL    NOT NULL CHECK (threshold >= 0 AND threshold <= 1),
  n_items                  INTEGER NOT NULL CHECK (n_items >= 0),
  measured_at              TEXT    NOT NULL,
  judge_model              TEXT    NOT NULL,
  label_set_id             TEXT,
  source                   TEXT    NOT NULL CHECK (source IN ('measurement', 'setting_change', 'startup', 'reference_fill')),
  reference_window_start   TEXT,
  reference_window_end     TEXT,
  reference_decided_n      INTEGER,
  reference_rejection_rate REAL,
  reference_knee_mass      REAL,
  captured_at              TEXT    NOT NULL,
  CHECK (
    (reference_window_start IS NULL AND reference_window_end IS NULL AND reference_decided_n IS NULL
      AND reference_rejection_rate IS NULL AND reference_knee_mass IS NULL)
    OR (reference_window_start IS NOT NULL AND reference_window_end IS NOT NULL AND reference_decided_n IS NOT NULL
      AND reference_rejection_rate IS NOT NULL AND reference_knee_mass IS NOT NULL)
  )
);
CREATE TRIGGER IF NOT EXISTS rejection_gate_baseline_prevent_update
BEFORE UPDATE ON rejection_gate_baseline
BEGIN
  SELECT RAISE(ABORT, 'rejection_gate_baseline is append-only');
END;
CREATE TRIGGER IF NOT EXISTS rejection_gate_baseline_prevent_delete
BEFORE DELETE ON rejection_gate_baseline
BEGIN
  SELECT RAISE(ABORT, 'rejection_gate_baseline is append-only');
END;

-- 초기 데이터 삽입 (선택사항)
-- INSERT OR IGNORE INTO memory_item (id, type, content, importance, privacy_scope, pinned)
-- VALUES ('welcome', 'semantic', 'Memento MCP Server에 오신 것을 환영합니다!', 1.0, 'private', TRUE);
