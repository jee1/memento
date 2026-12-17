import { homedir } from 'node:os';
import type { Readable } from 'node:stream';

import { parseDirectiveConfig } from '@memento/agent-integration';
import type {
  AgentEventEnvelope,
  CaptureReason,
  Transport,
  runClaudeCodeHook,
} from '@memento/agent-integration';

import {
  readServerInfo,
  resolveServerInfoConfigDir,
} from '../server/server-info.js';
import {
  type HookRejection, hookAuthFailureHint, isMementoRejection, resolveCliApiKey,
} from './api-key.js';
import { resolveDirectiveRecallPort } from './resolve-directive-recall.js';

type Fetcher = (
  input: string,
  init: RequestInit,
) => Promise<Pick<Response, 'ok' | 'json' | 'status'>>;

interface HttpTransportOptions {
  port: number;
  apiKey?: string;
  fetcher?: Fetcher;
  /** 401, 403 을 받았을 때. 안내 글은 호출자가 stderr 에 적는다. */
  onAuthFailure?: (rejection: HookRejection) => void;
}

const CAPTURE_REASONS = new Set<CaptureReason>([
  'NONE',
  'AUTH_FAILED',
  'SERVER_UNAVAILABLE',
  'TIMEOUT',
  'QUEUE_OVERFLOW',
  'INVALID_ENVELOPE',
  'INVALID_PAYLOAD',
  'UNSUPPORTED_CONTRACT_VERSION',
  'UNSUPPORTED_EVENT_TYPE',
  'SESSION_NOT_STARTED',
  'INVALID_SESSION_STATE',
  'IDEMPOTENCY_CONFLICT',
  'SENSITIVE_PATH',
  'BINARY_CONTENT',
  'PRIVATE_KEY_MATERIAL',
  'PAYLOAD_TOO_LARGE',
  'BATCH_TOO_LARGE',
  'SCHEMA_NOT_READY',
  'INTERNAL_ERROR',
]);

function route(event: AgentEventEnvelope): {
  path: string;
  body: unknown;
} {
  if (event.event_type === 'SESSION_START') {
    return { path: '/api/v1/agent/sessions', body: event };
  }
  if (event.event_type === 'PRE_COMPACT') {
    return {
      path: `/api/v1/agent/sessions/${encodeURIComponent(event.session_id)}:pre-compact`,
      body: event,
    };
  }
  if (event.event_type === 'STOP') {
    return {
      path: `/api/v1/agent/sessions/${encodeURIComponent(event.session_id)}:stop`,
      body: event,
    };
  }
  return {
    path: '/api/v1/agent/observations:ingest',
    body: { events: [event] },
  };
}

export function createAgentHookHttpTransport(
  options: HttpTransportOptions,
): Transport {
  const fetcher = options.fetcher ?? fetch;
  return async (events, signal) => {
    const event = events[0];
    if (!event) return { ok: true };
    const request = route(event);
    try {
      const response = await fetcher(
        `http://127.0.0.1:${options.port}${request.path}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(options.apiKey
              ? { Authorization: `Bearer ${options.apiKey}` }
              : {}),
          },
          body: JSON.stringify(request.body),
          signal,
        },
      );
      if (response.ok) return { ok: true };
      // Memento 의 거절은 reason_code(FORBIDDEN, AGENT_ID_MISMATCH 등)와 상관없이 AUTH_FAILED 다.
      if (response.status === 401 || response.status === 403) {
        const fromMemento = isMementoRejection(await response.json().catch(() => null));
        options.onAuthFailure?.({ status: response.status, fromMemento });
        return { ok: false, reason: fromMemento ? 'AUTH_FAILED' : 'SERVER_UNAVAILABLE' };
      }
      const payload = await response.json() as { reason_code?: unknown };
      const reason = typeof payload.reason_code === 'string'
        && CAPTURE_REASONS.has(payload.reason_code as CaptureReason)
        ? payload.reason_code as CaptureReason
        : 'SERVER_UNAVAILABLE';
      return { ok: false, reason };
    } catch {
      return { ok: false, reason: signal.aborted ? 'TIMEOUT' : 'SERVER_UNAVAILABLE' };
    }
  };
}

async function readStream(stream: Readable): Promise<string> {
  let input = '';
  for await (const chunk of stream) input += String(chunk);
  return input;
}

/** Claude Code·Codex hook 이 공유하는 stdin → HTTP 전송 실행부. */
export async function runAgentHookCommand(
  runHook: typeof runClaudeCodeHook,
  stream: Readable,
): Promise<number> {
  const input = await readStream(stream);
  const configDir = resolveServerInfoConfigDir();
  const serverInfo = await readServerInfo(configDir);
  // 보낼 서버가 없으면 ADMIN_API_KEY 알림을 내지 않는다.
  const apiKey = resolveCliApiKey(process.env, serverInfo ? {} : { warn: () => {} });
  let rejected: HookRejection | undefined;
  // 이벤트 거절의 안내가 recall 거절보다 넓어 먼저 남긴다.
  const onAuthFailure = (rejection: HookRejection): void => {
    if (!rejected || rejected.recall) rejected = rejection;
  };
  const transport: Transport = serverInfo
    ? createAgentHookHttpTransport({ port: serverInfo.port, apiKey, onAuthFailure })
    : async () => ({ ok: false, reason: 'SERVER_UNAVAILABLE' });
  const result = await runHook({
    input,
    transport,
    timeoutMs: 1_000,
    maxRetries: 0,
    env: process.env,
    directives: {
      config: parseDirectiveConfig(process.env, homedir()),
      recall: resolveDirectiveRecallPort({
        env: process.env,
        home: homedir(),
        ...(serverInfo ? { serverPort: serverInfo.port } : {}),
        apiKey,
        onAuthFailure,
      }),
      now: Date.now,
    },
  });
  if (result.stderr) process.stderr.write(result.stderr);
  if (rejected) process.stderr.write(`Memento: ${hookAuthFailureHint(rejected, apiKey)}\n`);
  if (result.stdout) {
    await new Promise<void>((resolve) => process.stdout.write(result.stdout, () => resolve()));
  }
  return result.exitCode;
}
