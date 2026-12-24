import { resolve } from 'node:path';

import { defaultGit, normalizeRemote } from '../shared/git-scope.js';
import type { AgentEventScope } from '../types.js';
import type { ClaudeScopeOptions } from './types.js';

function explicit(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function processFromBranch(branch: string | undefined): string | undefined {
  if (!branch) return undefined;
  const issue = branch.match(/(?:^|\/)(issue-\d+)(?:-|$)/i);
  return issue?.[1]?.toLowerCase() ?? branch;
}

export function detectClaudeCodeScope(
  cwd: string,
  options: ClaudeScopeOptions = {},
): AgentEventScope {
  const env = options.env ?? process.env;
  const git = options.git ?? defaultGit;
  const project = explicit(env.MEMENTO_PROJECT_ID)
    ?? normalizeRemote(git(['config', '--get', 'remote.origin.url'], cwd))
    ?? explicit(git(['rev-parse', '--show-toplevel'], cwd))
    ?? resolve(cwd);
  const processId = explicit(env.MEMENTO_PROCESS_ID)
    ?? processFromBranch(explicit(git(['branch', '--show-current'], cwd)));

  return {
    ...(explicit(env.MEMENTO_OWNER_ID) ? { owner_id: explicit(env.MEMENTO_OWNER_ID) } : {}),
    ...(project ? { project_id: project } : {}),
    ...(processId ? { process_id: processId } : {}),
  };
}
