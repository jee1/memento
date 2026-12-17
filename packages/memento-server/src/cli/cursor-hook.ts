import { homedir } from 'node:os';
import type { Readable } from 'node:stream';

import {
  parseDirectiveConfig,
  runCursorHook,
} from '@memento/agent-integration';

import {
  readServerInfo,
  resolveServerInfoConfigDir,
} from '../server/server-info.js';
import { type HookRejection, hookAuthFailureHint, resolveCliApiKey } from './api-key.js';
import { resolveDirectiveRecallPort } from './resolve-directive-recall.js';

async function readStream(stream: Readable): Promise<string> {
  let input = '';
  for await (const chunk of stream) input += String(chunk);
  return input;
}

/** Cursor beforeSubmitPrompt → case 지침 주입 (capture 없음). */
export async function runCursorHookCommand(
  stream: Readable = process.stdin,
): Promise<number> {
  const input = await readStream(stream);
  const configDir = resolveServerInfoConfigDir();
  const serverInfo = await readServerInfo(configDir);
  // 서버로 보내지 않는 설정(서버 없음, 지침 폴더)이면 ADMIN_API_KEY 알림을 내지 않는다.
  const sends = serverInfo && !process.env.MEMENTO_DIRECTIVES_CASES_DIR?.trim()
    && parseDirectiveConfig(process.env, homedir()).enabled;
  const apiKey = resolveCliApiKey(process.env, sends ? {} : { warn: () => {} });
  let rejected: HookRejection | undefined;
  const result = await runCursorHook({
    input,
    directives: {
      config: parseDirectiveConfig(process.env, homedir()),
      recall: resolveDirectiveRecallPort({
        env: process.env,
        home: homedir(),
        ...(serverInfo ? { serverPort: serverInfo.port } : {}),
        apiKey,
        onAuthFailure: (rejection) => { rejected = rejection; },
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
