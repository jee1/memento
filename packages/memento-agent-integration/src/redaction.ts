import type {
  AgentEventEnvelope,
  RedactionCount,
} from './types.js';
import { redactValue, type RedactionCounts } from './text-redaction.js';

type RedactionResult =
  | {
    action: 'ACCEPTED' | 'REDACTED';
    event: AgentEventEnvelope;
    metadata: RedactionCount[];
  }
  | {
    action: 'DROPPED';
    reason: 'PRIVATE_KEY_MATERIAL' | 'SENSITIVE_PATH' | 'BINARY_CONTENT';
    metadata: RedactionCount[];
  };

type BlockingRule = 'PRIVATE_KEY_MATERIAL' | 'SENSITIVE_PATH' | 'BINARY_CONTENT';

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----/i;
const SENSITIVE_PATHS = [
  /(?:^|[/\\])\.env(?:\.[^/\\]+)?$/i,
  /(?:^|[/\\])\.ssh[/\\]/i,
  /(?:^|[/\\])(?:\.aws|\.config[/\\]gcloud|\.azure)[/\\]/i,
  /(?:^|[/\\])(?:\.npmrc|\.pypirc|\.git-credentials|kubeconfig)$/i,
  /service-account[^/\\]{0,200}\.json$/i,
];

function metadata(counts: RedactionCounts): RedactionCount[] {
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([rule, count]) => ({ rule, count }));
}

function scanBlocked(value: unknown): BlockingRule | undefined {
  if (typeof value === 'string') {
    if (value.includes('\u0000')) return 'BINARY_CONTENT';
    if (PRIVATE_KEY.test(value)) return 'PRIVATE_KEY_MATERIAL';
    if (SENSITIVE_PATHS.some((pattern) => pattern.test(value))) return 'SENSITIVE_PATH';
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const blocked = scanBlocked(item);
      if (blocked) return blocked;
    }
    return undefined;
  }
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) {
      const blocked = scanBlocked(item);
      if (blocked) return blocked;
    }
  }
  return undefined;
}

export function redactAgentEvent(event: AgentEventEnvelope): RedactionResult {
  const blocked = scanBlocked(event.payload);
  if (blocked) {
    return {
      action: 'DROPPED',
      reason: blocked,
      metadata: [{ rule: blocked, count: 1 }],
    };
  }

  const counts: RedactionCounts = new Map();
  const redacted = redactValue(event, counts) as AgentEventEnvelope;
  return {
    action: counts.size === 0 ? 'ACCEPTED' : 'REDACTED',
    event: redacted,
    metadata: metadata(counts),
  };
}
