import type { Response } from 'express';

export interface SSETransport {
  res: Response;
  sessionId: string;
  /** 이 연결을 연 API 토큰의 id. `/messages` 는 같은 토큰의 요청만 받는다 */
  ownerKeyId: string | undefined;
  keepAliveInterval: NodeJS.Timeout;
}

export type McpRequestMessage = {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse = {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
};

