/**
 * 마이그레이션 타입 정의
 */

import type Database from 'better-sqlite3';

/**
 * 마이그레이션 인터페이스
 */
export interface Migration {
  /**
   * 마이그레이션 버전 (예: "002")
   */
  version: string;

  /**
   * 마이그레이션 이름 (예: "mirix-schema-expansion")
   */
  name: string;

  /**
   * 마이그레이션 설명
   */
  description: string;

  /**
   * 마이그레이션 실행 (Up)
   * @param db 데이터베이스 인스턴스
   */
  up(db: Database.Database): Promise<void>;

  /**
   * 마이그레이션 롤백 (Down)
   * @param db 데이터베이스 인스턴스
   */
  down(db: Database.Database): Promise<void>;

  /**
   * 마이그레이션 전 검증
   * @param db 데이터베이스 인스턴스
   * @param context 이번 실행의 사전 백업 등 실행기가 아는 사실
   * @throws {Error} 검증 실패 시
   */
  validateBefore(db: Database.Database, context?: MigrationContext): Promise<void>;

  /**
   * 마이그레이션 후 검증
   * @param db 데이터베이스 인스턴스
   * @throws {Error} 검증 실패 시
   */
  validateAfter(db: Database.Database): Promise<void>;
}

/** 실행기가 validateBefore 에 넘기는 사실. */
export interface MigrationContext {
  /** 이번 실행에서 만들고 integrity_check 를 통과한 사전 백업 경로. 없으면 null. */
  verifiedBackupPath: string | null;
}

/**
 * 마이그레이션 실행 결과
 */
export interface MigrationResult {
  /**
   * 마이그레이션 버전
   */
  version: string;

  /**
   * 마이그레이션 이름
   */
  name: string;

  /**
   * 성공 여부
   */
  success: boolean;

  /**
   * 실행 시작 시간
   */
  startTime: Date;

  /**
   * 실행 종료 시간
   */
  endTime?: Date;

  /**
   * 에러 메시지 (실패 시)
   */
  error?: string;

  /**
   * 롤백 성공 여부 (실패 후 롤백 시도 시)
   */
  rollbackSuccess?: boolean;

  /** 배치 시작 전 사전 백업이 실패해 아무 마이그레이션도 돌지 않았다. */
  backupFailed?: boolean;

  /** 다른 실행기가 이미 적용해 건너뛰었다 (#1905). */
  skipped?: boolean;

  /** 다른 실행기의 쓰기 잠금을 busy_timeout 안에 얻지 못했다 (#1905). */
  lockTimeout?: boolean;
}

/**
 * 마이그레이션 실행 옵션
 */
export interface MigrationOptions {
  /**
   * 백업 생성 여부 (기본: true)
   */
  createBackup?: boolean;

  /**
   * true 면 runMigrations 가 첫 실패에서 멈춘다. 실패한 마이그레이션은 이 값과 무관하게
   * SQL ROLLBACK 으로 되돌린다(down() 은 부르지 않는다, #1905).
   */
  autoRollback?: boolean;

  /**
   * 검증 수행 여부 (기본: true)
   */
  validate?: boolean;

  /**
   * 로그 파일 경로 (기본: data/logs/migration_{timestamp}.log)
   */
  logFile?: string;
}

/**
 * 스키마 버전 정보
 */
export interface SchemaVersion {
  /**
   * 스키마 버전
   */
  version: string;

  /**
   * 적용 시간
   */
  appliedAt: Date;

  /**
   * 마이그레이션 이름
   */
  migrationName: string;

  /**
   * 마이그레이션 체크섬
   */
  checksum?: string;

  /**
   * 적용한 사용자/시스템
   */
  appliedBy: string;

  /**
   * 마이그레이션 설명 (선택적)
   */
  description?: string;
}

