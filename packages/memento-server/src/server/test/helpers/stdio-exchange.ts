import {
  InMemoryTransport,
  type JSONRPCMessage,
  type JSONRPCRequest,
  type JSONRPCResponse,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMementoMcpServer } from '../../mcp-server-factory.js';
import type { TestDatabaseContext } from './test-database.js';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';

export function modernMeta(): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': { name: 'spec', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
}

export type StdioEra = 'legacy' | 'modern';

/** 요청 하나를 해당 era 의 stdio 서버로 보내고 응답을 돌려준다. legacy 는 initialize 핸드셰이크를 먼저 한다. */
export async function stdioRequest(
  ctx: TestDatabaseContext,
  era: StdioEra,
  method: string,
  params: Record<string, unknown> = {},
  clientName = 'spec',
): Promise<JSONRPCResponse> {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<string, (response: JSONRPCResponse) => void>();
  clientTransport.onmessage = (message) => {
    if (!('id' in message) || !('result' in message || 'error' in message)) return;
    pending.get(String(message.id))?.(message as JSONRPCResponse);
    pending.delete(String(message.id));
  };
  await clientTransport.start();

  const handle = serveStdio(
    () => createMementoMcpServer({
      readyPromise: Promise.resolve(),
      getDb: () => ctx.db,
      getServices: () => ctx.services,
    }),
    { legacy: 'serve', transport: serverTransport },
  );

  const send = (message: JSONRPCRequest): Promise<JSONRPCResponse> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${message.method}`)), 5000);
      pending.set(String(message.id), (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      void clientTransport.send(message as JSONRPCMessage);
    });

  try {
    if (era === 'legacy' && method !== 'initialize') {
      await send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: clientName, version: '1' } },
      });
      await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    }
    const requestParams = era === 'modern' ? { ...params, _meta: { ...modernMeta(), ...(params._meta as Record<string, unknown> | undefined) } } : params;
    return await send({ jsonrpc: '2.0', id: 2, method, params: requestParams });
  } finally {
    await handle.close();
  }
}
