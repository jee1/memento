import type { RecallPort } from '@memento/agent-integration';

import { type HookRejection, isMementoRejection } from './api-key.js';

interface ToolCallResponse {
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
  readonly result?: {
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly text?: unknown }>;
  };
}

/**
 * `/mcp` 에 `tools/call` JSON-RPC 한 번을 보내 `recall` 을 부른다. initialize 없이 단발로 응답을 받는다.
 * 실패(비 2xx, JSON-RPC error, 모양 불일치, abort)는 던지고, 엔진이 폴백 줄을 남긴다.
 */
export function createDirectiveRecallPort(options: {
  readonly port: number;
  readonly apiKey?: string;
  /** 401, 403 은 recall 실패로 삼켜지므로 따로 알린다. */
  readonly onAuthFailure?: (rejection: HookRejection) => void;
}): RecallPort {
  return async (request, signal) => {
    const response = await fetch(`http://127.0.0.1:${options.port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'X-Memento-Caller': 'hook',
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'recall', arguments: request },
      }),
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      const fromMemento = isMementoRejection(await response.json().catch(() => null));
      options.onAuthFailure?.({ status: response.status, fromMemento, recall: true });
    }
    if (!response.ok) throw new Error(`recall HTTP ${response.status}`);
    const body = await response.json() as ToolCallResponse;
    // granular scope 거절은 HTTP 200 에 JSON-RPC -32003 으로 온다.
    if (body.error?.code === -32003) options.onAuthFailure?.({ status: 403, fromMemento: true, recall: true });
    if (body.error) throw new Error(`recall JSON-RPC error: ${String(body.error.message)}`);
    const text = body.result?.content?.[0]?.text;
    if (body.result?.isError || typeof text !== 'string') throw new Error('recall returned no text content');
    return JSON.parse(text) as unknown;
  };
}
