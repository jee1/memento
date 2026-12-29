import type { AgentEventEnvelope } from '../../types.js';
import type { StripRule } from './strip.js';

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

export type CaseId = Brand<string, 'CaseId'>;
export type InjId = Brand<string, 'InjId'>;
export type SessionId = Brand<string, 'SessionId'>;

export const caseId = (value: string): CaseId => value as CaseId;
export const injId = (value: string): InjId => value as InjId;
export const sessionId = (value: string): SessionId => value as SessionId;

export type DirectiveMode = 'live' | 'shadow';

export type CaseSearchSkipReason = 'task-notification' | 'skip-prefix' | 'bundle-only' | 'no-topic';

export type DirectiveConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly mode: DirectiveMode;
      readonly pinnedFile: string | null;
      /** 이 글로 시작하는 발화는 사례 검색을 건너뛴다. 없으면 건너뛰는 접두사가 없다. */
      readonly skipPrefixes?: readonly string[];
      /** 발화에서 떼어 낼 도구 안내 묶음. 떼고 남은 글로 사례를 검색한다. 없으면 떼지 않는다. */
      readonly stripBlocks?: readonly StripRule[];
      readonly logDir: string;
    };

export interface RecallRequest {
  readonly query: string;
  readonly type: 'semantic';
  readonly tags: readonly string[];
  readonly limit: number;
}

/** 서버 `recall` 도구의 `result` 원본을 그대로 돌려준다. 해석은 select.ts 가 한다. */
export type RecallPort = (request: RecallRequest, signal: AbortSignal) => Promise<unknown>;

export interface DirectiveDeps {
  readonly config: DirectiveConfig;
  readonly recall: RecallPort | null;
  readonly now: () => number;
  /** live 모드 stdout. 기본은 Claude Code/Codex `hookSpecificOutput` 래퍼. */
  readonly formatStdout?: (context: string) => string;
}

export interface DirectiveRunInput {
  readonly eventType: AgentEventEnvelope['event_type'];
  readonly sessionId: string;
  readonly cwd: string;
  readonly prompt: string;
}

/** recall 항목의 첨부 파일 위치. `copyAt` 은 보관한 복사본의 자리다. index 와 hostPath 말고는 없기도 한다. */
export interface CaseLocation {
  readonly index: number;
  readonly hostPath: string;
  readonly state?: 'present' | 'missing' | 'changed';
  readonly transcription?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  readonly described?: 'queued' | 'running' | 'failed';
  readonly copyAt?: string;
}

export interface CaseCandidate {
  readonly id: CaseId;
  readonly text: string;
  readonly final_score: number;
  readonly locations?: readonly CaseLocation[];
}

export interface LoggedCase {
  readonly id: CaseId;
  readonly sha1: string;
  readonly text: string;
  readonly final_score: number;
}

/** 로그 줄은 `inj_id` 가 있으면 주입, `reset` 이 있으면 초기화다. */
export interface InjectionLine {
  readonly inj_id: InjId;
  readonly ts: string;
  readonly session_id: SessionId;
  readonly cwd: string;
  readonly mode: DirectiveMode;
  readonly prompt_sha1: string;
  readonly cases: readonly LoggedCase[];
  readonly candidates?: ReadonlyArray<Pick<CaseCandidate, 'id' | 'final_score'>>;
  /** 300자를 넘어 건너뛴 case id. 예산 때문에 못 고른 case 는 기록하지 않는다. */
  readonly skipped: readonly CaseId[];
  readonly fallback: boolean;
  /** 사례 검색을 했는지, 건너뛰었다면 왜인지. 이 칸이 생기기 전 로그 줄에는 없다. */
  readonly case_search?: 'searched' | `skipped:${CaseSearchSkipReason}`;
  /** 도구 안내 묶음을 떼고 남은 글로 검색한 턴. 질의가 발화와 다르다는 표시. */
  readonly case_query_stripped?: true;
  readonly context_text: string;
  readonly pinned_skipped?: true;
}

export interface ResetLine {
  readonly session_id: SessionId;
  readonly reset: true;
  readonly ts: string;
}

export type LogLine = InjectionLine | ResetLine;
