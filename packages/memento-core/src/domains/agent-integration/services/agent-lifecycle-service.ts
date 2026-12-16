import { randomUUID } from 'crypto';
import { DAY_MS } from '../../../shared/utils/date.js';
import type { AgentIntegrationRepository } from '../repositories/agent-integration-repository.js';
import type {
  AgentDashboardAggregate,
  AgentSession,
  AgentSessionPage,
  CaptureResult,
  MemoryProvenance,
  ObservationPage,
  PersistedAgentEventInput,
  ProvenanceTrace,
} from '../types.js';
import { executeAgentCaptureTransaction, sessionMatchesEvent } from './agent-capture-transaction.js';
import {
  AgentIntegrationError,
  type AgentIntegrationReasonCode,
} from './agent-integration-error.js';
import { buildProvenanceTrace } from './agent-provenance-graph.js';

export type { AgentIntegrationReasonCode };
export { AgentIntegrationError };

export interface AgentLifecycleServiceOptions {
  retentionDays?: number;
  abandonedTtlMs?: number;
  terminalGraceMs?: number;
  now?: () => Date;
}

export interface AgentSessionSummarizer {
  summarize(sessionId: string): unknown;
}

function boundedNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

/** 정리 한 묶음의 세션 수 상한. 한 묶음이 이벤트 루프를 200ms 넘게 막지 않게 실측으로 정했다. */
export const EXPIRED_SESSION_BATCH_SIZE = 16;
/** 관찰이 많은 세션이 끼면 묶음을 이 시간에서 끝내고 양보한다. */
const EXPIRED_SESSION_BATCH_BUDGET_MS = 50;

export class AgentLifecycleService {
  private readonly retentionDays: number;
  private readonly abandonedTtlMs: number;
  private readonly terminalGraceMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly repository: AgentIntegrationRepository,
    options: AgentLifecycleServiceOptions = {},
    private readonly sessionSummarizer?: AgentSessionSummarizer,
  ) {
    this.retentionDays = boundedNumber(options.retentionDays, 30, 1, 90);
    this.abandonedTtlMs = boundedNumber(
      options.abandonedTtlMs,
      DAY_MS,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.terminalGraceMs = boundedNumber(
      options.terminalGraceMs,
      5 * 60 * 1000,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    this.now = options.now ?? (() => new Date());
  }

  schemaReady(): boolean {
    return this.repository.schemaReady();
  }

  capture(event: PersistedAgentEventInput): CaptureResult {
    if (!this.schemaReady()) {
      throw new AgentIntegrationError(
        'Agent integration schema is not ready',
        'SCHEMA_NOT_READY',
        503,
        true,
      );
    }

    const receivedAt = this.now();
    // 요청은 그 이벤트의 세션만 만료를 판정한다. 전체 정리는 예약 실행이 맡는다
    const session = this.repository.getSession(event.sessionId);
    if (session && sessionMatchesEvent(session, event)) {
      this.abandonExpired(receivedAt, session.id);
    }

    const result: CaptureResult = this.repository.runInTransaction(() =>
      executeAgentCaptureTransaction(
        this.repository,
        {
          retentionDays: this.retentionDays,
          terminalGraceMs: this.terminalGraceMs,
        },
        event,
        receivedAt.toISOString(),
      ),
    );
    if (event.eventType === 'STOP') {
      this.trySummarize(event.sessionId);
    }
    return result;
  }

  getSession(id: string): AgentSession | null {
    return this.repository.getSession(id);
  }

  listSessions(
    query?: Parameters<AgentIntegrationRepository['listSessions']>[0],
  ): AgentSessionPage {
    return this.repository.listSessions(query);
  }

  getDashboardAggregate(): AgentDashboardAggregate {
    return this.repository.getDashboardAggregate();
  }

  listObservations(
    sessionId: string,
    query?: Parameters<AgentIntegrationRepository['listObservations']>[1],
  ): ObservationPage {
    return this.repository.listObservations(sessionId, query);
  }

  /** 모든 만료 세션을 묶음 단위로 한 번에 정리한다. 양보 없이 끝까지 돈다. */
  abandonExpiredSessions(at = this.now()): number {
    let total = 0;
    for (;;) {
      const { abandoned, more } = this.abandonExpiredBatch(at);
      total += abandoned;
      if (!more) return total;
    }
  }

  /**
   * 예약 실행(agent_session_sweep)과 운영자 경로의 정리. 한 묶음을 끝낼 때마다 이벤트 루프에 양보해
   * 다른 요청이 답을 받는다. shouldStop 이 참이면 다음 묶음을 돌지 않는다.
   */
  async sweepExpiredSessions(shouldStop: () => boolean = () => false): Promise<number> {
    // 멈추라는 뒤에는 DB 를 읽지 않는다. 에이전트 표가 없는 DB 에서는 정리할 세션도 없다
    if (shouldStop() || !this.schemaReady()) return 0;
    const at = this.now();
    let total = 0;
    while (!shouldStop()) {
      const { abandoned, more } = this.abandonExpiredBatch(at);
      total += abandoned;
      if (!more) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return total;
  }

  /**
   * 오래 쉰 세션을 묶음 크기만큼 한 번에 고르고, 하나씩 닫아 바로 확정한 뒤 요약한다. 도중에 프로세스가 끝나도
   * 요약이 빠지는 세션은 하나이고, 닫힌 세션은 다음 정리가 다시 고르지 않는다. 시간 예산을 채우면 일찍 멈춘다.
   */
  private abandonExpiredBatch(at: Date): { abandoned: number; more: boolean } {
    const startedAt = Date.now();
    const candidates = this.repository.listExpiredSessionIds(this.expiryCutoff(at), EXPIRED_SESSION_BATCH_SIZE);
    let abandoned = 0;
    for (const [index, sessionId] of candidates.entries()) {
      if (index > 0 && Date.now() - startedAt >= EXPIRED_SESSION_BATCH_BUDGET_MS) return { abandoned, more: true };
      if (this.abandonExpired(at, sessionId)) abandoned += 1;
    }
    return { abandoned, more: candidates.length === EXPIRED_SESSION_BATCH_SIZE };
  }

  private expiryCutoff(at: Date): string {
    return new Date(at.getTime() - this.abandonedTtlMs).toISOString();
  }

  /** 그 세션이 아직 만료 대상이면 닫아 확정하고 요약한다. */
  private abandonExpired(at: Date, sessionId: string): boolean {
    const closed = this.repository.markExpiredSessionAbandoned(this.expiryCutoff(at), at.toISOString(), sessionId);
    if (closed) this.trySummarize(sessionId);
    return closed;
  }

  private trySummarize(sessionId: string): void {
    try {
      this.sessionSummarizer?.summarize(sessionId);
    } catch {
      // 실패는 summarizer 가 기록한다. 중복 STOP 은 다시 요약하지만 정리는 이미 닫힌 세션을 다시 고르지 않는다.
    }
  }

  linkProvenance(input: {
    memoryId: string;
    sessionId?: string | null;
    observationId?: string | null;
    derivationType: string;
  }): MemoryProvenance {
    if (!input.sessionId && !input.observationId) {
      throw new AgentIntegrationError(
        'Provenance requires a session or observation source',
        'INTERNAL_ERROR',
        400,
      );
    }
    if (input.sessionId && !this.repository.getSession(input.sessionId)) {
      throw new AgentIntegrationError(
        'Provenance session source was not found',
        'SESSION_NOT_STARTED',
        404,
      );
    }
    if (input.observationId) {
      const observation = this.repository.getObservation(input.observationId);
      if (!observation) {
        throw new AgentIntegrationError(
          'Provenance observation source was not found',
          'SESSION_NOT_STARTED',
          404,
        );
      }
      if (input.sessionId && observation.sessionId !== input.sessionId) {
        throw new AgentIntegrationError(
          'Provenance observation does not belong to the supplied session',
          'INVALID_SESSION_STATE',
          409,
        );
      }
    }
    return this.repository.createProvenance({
      ...input,
      id: randomUUID(),
      createdAt: this.now().toISOString(),
    });
  }

  getProvenance(query: {
    memoryId?: string;
    observationId?: string;
    direction?: 'sources' | 'derived' | 'both';
    maxDepth?: number;
  }): ProvenanceTrace {
    const rows = this.repository.listProvenance(query);
    return buildProvenanceTrace(rows, query);
  }

  enforceRetention(at = this.now()): { payloadsCleared: number } {
    return { payloadsCleared: this.repository.clearExpiredObservationPayloads(at.toISOString()) };
  }

  deleteSession(sessionId: string): boolean {
    return this.repository.runInTransaction(() => this.repository.deleteSession(sessionId));
  }

  exportSession(sessionId: string) {
    return this.repository.exportSession(sessionId);
  }
}
