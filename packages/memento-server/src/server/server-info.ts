import { request } from 'http';
import { homedir } from 'os';
import { readFile, writeFile, unlink, mkdir } from 'fs/promises';
import { join } from 'path';

import {
  authFailureHint, cleanServerText, foreignRejectionHint, isMementoRejection, resolveCliApiKey,
} from '../cli/api-key.js';

interface ServerInfo {
  port: number;
  pid: number;
  startedAt: string;
}

type ConfigDirResolutionOptions = {
  env?: NodeJS.ProcessEnv;
  homedirPath?: string;
};

function serverInfoPath(configDir: string): string {
  return join(configDir, 'server.json');
}

export function resolveServerInfoConfigDir(
  options: ConfigDirResolutionOptions = {}
): string {
  const env = options.env ?? process.env;
  const explicit = env.MEMENTO_CONFIG_DIR?.trim();
  if (explicit) {
    return explicit;
  }

  // Docker 이미지는 비루트 사용자로 실행되므로 HOME 기반 경로가 비어 있거나
  // 부모 디렉터리가 생성되지 않은 경우를 대비해 앱 작업 디렉터리 하위를 기본값으로 사용한다.
  if (env.DOCKER === 'true') {
    return '/app/.memento';
  }

  return join(options.homedirPath ?? process.env.HOME ?? homedir(), '.memento');
}

export async function writeServerInfo(configDir: string, port: number): Promise<void> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  await mkdir(configDir, { recursive: true });
  const info: ServerInfo = { port, pid: process.pid, startedAt: new Date().toISOString() };
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  await writeFile(serverInfoPath(configDir), JSON.stringify(info, null, 2), 'utf-8');
}

export async function readServerInfo(configDir: string): Promise<ServerInfo | null> {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const raw = await readFile(serverInfoPath(configDir), 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.port !== 'number' ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.startedAt !== 'string'
    ) {
      return null;
    }
    return parsed as unknown as ServerInfo;
  } catch {
    return null;
  }
}

export async function deleteServerInfo(configDir: string): Promise<void> {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await unlink(serverInfoPath(configDir));
  } catch {
    // ignore if file doesn't exist
  }
}

export async function isServerAlive(info: ServerInfo): Promise<boolean> {
  // Step 1: PID existence check
  try {
    process.kill(info.pid, 0);
  } catch {
    return false;
  }
  // Step 2: HTTP /health check (prevents PID reuse false positives)
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// 전역 fetch 는 timeout signal 과 상관없이 응답 머리를 300초까지만 기다려서 node:http 로 보낸다
function postWaiting(
  url: string,
  init: { headers: Record<string, string>; body: string; signal: AbortSignal },
): Promise<Response> {
  const { headers, body, signal } = init;
  return new Promise((done, fail) => {
    const onError = (error: Error): void => fail(signal.aborted ? signal.reason : error);
    const req = request(url, { method: 'POST', headers, signal, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', onError);
      res.on('end', () => {
        // 204 처럼 본문을 못 담는 상태면 Response 가 던진다
        try {
          done(new Response(Buffer.concat(chunks).toString('utf8'), { status: res.statusCode ?? 500 }));
        } catch (error) {
          fail(error);
        }
      });
    });
    req.on('error', onError);
    req.end(body);
  });
}

export async function callToolViaHttp(
  port: number,
  toolName: string,
  params: Record<string, unknown>,
  // 첨부 업로드는 서버가 330초까지 허용하므로 클라이언트 timeout 도 함께 늘린다
  timeoutMs = params.attachments !== undefined ? 340_000 : 30_000,
): Promise<unknown> {
  const apiKey = resolveCliApiKey();
  const url = `http://localhost:${port}/tools/${toolName}`;
  const init = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  };
  const res = params.attachments === undefined ? await fetch(url, init) : await postWaiting(url, init);

  const rejected = res.status === 401 || res.status === 403 ? res.status : undefined;
  const body = await (rejected ? res.json().catch(() => ({})) : res.json()) as Record<string, unknown>;

  if (rejected && !isMementoRejection(body)) {
    throw new Error(foreignRejectionHint(rejected, 'Memento 서버가 켜져 있는지, server.json 의 port 를 확인하세요.'));
  }
  if (!res.ok) {
    const message = typeof body.message === 'string'
      ? cleanServerText(body.message, apiKey, 2000)
      : `HTTP ${res.status}: Tool ${toolName} failed`;
    // 403 은 서버 글이 거절 이유(스코프, 바인딩)를 이미 말한다
    throw new Error(res.status === 401 ? `${message}\n${authFailureHint(401, apiKey)}` : message);
  }

  return body.result;
}
