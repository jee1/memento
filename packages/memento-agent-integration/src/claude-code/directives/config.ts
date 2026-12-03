import { join } from 'node:path';

import { DEFAULT_STRIP_RULES, parseStripRules } from './strip.js';
import type { DirectiveConfig } from './types.js';

const expandHome = (path: string, home: string): string =>
  path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;

const isOff = (value: string | undefined): boolean => ['0', 'false', 'off', 'no', 'disabled'].includes((value ?? '').trim().toLowerCase());

export function parseDirectiveConfig(env: NodeJS.ProcessEnv, homedir: string): DirectiveConfig {
  const flag = env.MEMENTO_DIRECTIVES?.trim().toLowerCase();
  if (flag !== '1' && flag !== 'true') return { enabled: false };
  const pinned = env.MEMENTO_DIRECTIVES_PINNED_FILE?.trim();
  const logDir = env.MEMENTO_DIRECTIVES_LOG_DIR?.trim() || '~/.claude/state/directive-log';
  const skipPrefixes = (env.MEMENTO_DIRECTIVES_SKIP_PREFIXES ?? '')
    .split('|')
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix !== '');
  return {
    enabled: true,
    mode: env.MEMENTO_DIRECTIVES_MODE?.trim().toLowerCase() === 'live' ? 'live' : 'shadow',
    pinnedFile: pinned ? expandHome(pinned, homedir) : null,
    logDir: expandHome(logDir, homedir),
    skipPrefixes,
    // 설정한 규칙이 먼저 걸린다. 기본 규칙은 그 뒤에 더해지고 MEMENTO_DIRECTIVES_DEFAULT_STRIP=0 으로 끈다.
    stripBlocks: [
      ...parseStripRules(env.MEMENTO_DIRECTIVES_STRIP_BLOCKS),
      ...(isOff(env.MEMENTO_DIRECTIVES_DEFAULT_STRIP) ? [] : DEFAULT_STRIP_RULES),
    ],
  };
}
