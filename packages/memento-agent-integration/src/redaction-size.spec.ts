import { describe, expect, it } from 'vitest';
import {
  applySizePolicy,
  buildBatch,
  redactAgentEvent,
  utf8Size,
  validateBatch,
} from './index.js';
import { eventFixture } from './test-fixtures.js';

describe('fail-closed redaction', () => {
  it('redacts key-based secrets, inline credentials, email, phone, and high-entropy secrets', () => {
    const rawSecrets = [
      ['sk', 'live', '123456789012345678901234'].join('_'),
      'person@example.com',
      '+1 (415) 555-2671',
      'A9f3K2mP8qR4sT7vW1xY6zB0cD5eF9gH',
    ];
    const input = eventFixture('TOOL_RESULT', {
      payload: {
        tool_name: 'exec_command',
        outcome: 'error',
        input: {
          api_key: rawSecrets[0],
          command: `login person@example.com +1 (415) 555-2671 ${rawSecrets[3]}`,
        },
      },
    });

    const result = redactAgentEvent(input);
    const serialized = JSON.stringify(result);

    expect(result.action).toBe('REDACTED');
    expect(result.metadata).toEqual(expect.arrayContaining([
      { rule: 'API_KEY', count: 1 },
      { rule: 'EMAIL', count: 1 },
      { rule: 'PHONE', count: 1 },
      { rule: 'HIGH_ENTROPY_SECRET', count: 1 },
    ]));
    for (const secret of rawSecrets) {
      expect(serialized).not.toContain(secret);
    }
  });

  it.each([
    ['Store api_key=release-secret-20260614-7fcb9c', 'API_KEY'],
    ['Store api key: release-secret-20260614-7fcb9c', 'API_KEY'],
    ['Store access_token=release-secret-20260614-7fcb9c', 'TOKEN'],
    ['Store token=release-secret-20260614-7fcb9c', 'TOKEN'],
    ['Store authorization=Bearer release-secret-20260614-7fcb9c', 'TOKEN'],
    ['Store password=release-secret-20260614-7fcb9c', 'PASSWORD'],
    ['Store credential=release-secret-20260614-7fcb9c', 'CREDENTIAL'],
    ['Store client_secret=release-secret-20260614-7fcb9c', 'CREDENTIAL'],
  ] as const)('redacts inline credential assignment: %s', (content, rule) => {
    const rawSecret = 'release-secret-20260614-7fcb9c';
    const result = redactAgentEvent(eventFixture('USER_PROMPT', {
      payload: { content, content_format: 'text' },
    }));

    expect(result.action).toBe('REDACTED');
    expect(JSON.stringify(result)).not.toContain(rawSecret);
    expect(result.metadata).toContainEqual({ rule, count: 1 });
  });

  it('redacts OpenAI-style hyphenated API keys embedded in text', () => {
    const rawSecret = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
    const result = redactAgentEvent(eventFixture('USER_PROMPT', {
      payload: {
        content: `Use ${rawSecret} for the request`,
        content_format: 'text',
      },
    }));

    expect(result.action).toBe('REDACTED');
    expect(JSON.stringify(result)).not.toContain(rawSecret);
    expect(result.metadata).toContainEqual({ rule: 'API_KEY', count: 1 });
  });

  it.each([
    ['AKIAABCDEFGHIJKLMNOP', 'API_KEY'],
    ['ASIA0123456789ABCDEF', 'API_KEY'],
    [`ghp_${'a'.repeat(36)}`, 'TOKEN'],
    [`xoxb-${'0'.repeat(12)}`, 'TOKEN'],
    [`AIza${'a'.repeat(35)}`, 'API_KEY'],
    ['a'.repeat(32), 'HIGH_ENTROPY_SECRET'],
    ['F'.repeat(32), 'HIGH_ENTROPY_SECRET'],
  ] as const)('redacts standalone credential format (%s -> %s)', (rawSecret, rule) => {
    const result = redactAgentEvent(eventFixture('USER_PROMPT', {
      payload: {
        content: `Observed ${rawSecret} in output`,
        content_format: 'text',
      },
    }));

    expect(result.action).toBe('REDACTED');
    expect(JSON.stringify(result)).not.toContain(rawSecret);
    const ruleEntry = result.metadata.find((entry) => entry.rule === rule);
    expect(ruleEntry?.count ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('leaves ordinary prose and short hex strings untouched', () => {
    const shortHex = 'a'.repeat(31);
    const content = `the quick brown fox ${shortHex}`;
    const result = redactAgentEvent(eventFixture('USER_PROMPT', {
      payload: {
        content,
        content_format: 'text',
      },
    }));

    expect(result.action).toBe('ACCEPTED');
    if (result.action !== 'DROPPED') {
      expect(result.event.payload).toMatchObject({ content });
    }
  });

  it('preserves hex digests in identifier keys while redacting hex secrets in payload content', () => {
    const eventId = `claude-userpromptsubmit-${'0123456789abcdef'.repeat(2)}`;
    const clean = redactAgentEvent(eventFixture('USER_PROMPT', {
      event_id: eventId,
      payload: {
        content: 'remember this',
        content_format: 'text',
      },
    }));

    expect(clean.action).toBe('ACCEPTED');
    if (clean.action !== 'DROPPED') {
      expect(clean.event.event_id).toBe(eventId);
    }

    const bodySecret = 'deadbeef'.repeat(8);
    const withHexSecret = redactAgentEvent(eventFixture('USER_PROMPT', {
      event_id: eventId,
      payload: {
        content: `token ${bodySecret}`,
        content_format: 'text',
      },
    }));

    expect(withHexSecret.action).toBe('REDACTED');
    if (withHexSecret.action !== 'DROPPED') {
      expect(withHexSecret.event.event_id).toBe(eventId);
      expect(JSON.stringify(withHexSecret.event.payload)).not.toContain(bodySecret);
    }
  });

  it('preserves the pre-compact token budget control field', () => {
    const result = redactAgentEvent(eventFixture('PRE_COMPACT', {
      payload: {
        context_summary: 'Current implementation context',
        token_budget: 4096,
      },
    }));

    expect(result.action).toBe('ACCEPTED');
    if (result.action !== 'DROPPED') {
      expect(result.event.payload).toMatchObject({ token_budget: 4096 });
    }
  });

  it('drops an observation containing private key material without echoing it', () => {
    const privateKey = '-----BEGIN PRIVATE KEY-----\nraw-private-material\n-----END PRIVATE KEY-----';

    const result = redactAgentEvent(eventFixture('STOP', {
      payload: { outcome: 'failed', error: privateKey },
    }));

    expect(result).toEqual({
      action: 'DROPPED',
      reason: 'PRIVATE_KEY_MATERIAL',
      metadata: [{ rule: 'PRIVATE_KEY_MATERIAL', count: 1 }],
    });
    expect(JSON.stringify(result)).not.toContain('raw-private-material');
  });

  it('drops sensitive path and binary content observations fail-closed', () => {
    expect(redactAgentEvent(eventFixture('TOOL_RESULT', {
      payload: {
        tool_name: 'read',
        outcome: 'success',
        input: { path: '/home/user/.ssh/id_rsa' },
        output: { content: 'secret' },
      },
    }))).toEqual({
      action: 'DROPPED',
      reason: 'SENSITIVE_PATH',
      metadata: [{ rule: 'SENSITIVE_PATH', count: 1 }],
    });

    expect(redactAgentEvent(eventFixture('TOOL_RESULT', {
      payload: {
        tool_name: 'read',
        outcome: 'success',
        output: { content: 'abc\u0000def' },
      },
    }))).toEqual({
      action: 'DROPPED',
      reason: 'BINARY_CONTENT',
      metadata: [{ rule: 'BINARY_CONTENT', count: 1 }],
    });
  });
});

describe('deterministic size and batch policy', () => {
  it('accepts an event below 32KiB unchanged', () => {
    const event = eventFixture('USER_PROMPT');

    expect(applySizePolicy(event)).toEqual({
      action: 'ACCEPTED',
      event,
      bytes: utf8Size(event),
    });
  });

  it('deterministically reduces oversized optional content while preserving required fields', () => {
    const event = eventFixture('TOOL_RESULT', {
      payload: {
        tool_name: 'exec_command',
        outcome: 'error',
        input: { command: `npm test ${'i'.repeat(20_000)}` },
        output: {
          summary: 'failed',
          content: 'o'.repeat(40_000),
        },
        file_changes: Array.from({ length: 500 }, (_, index) => `file-${index}.ts`),
      },
    });

    const first = applySizePolicy(event);
    const second = applySizePolicy(event);

    expect(first).toEqual(second);
    expect(first.action).toBe('REDUCED');
    if (first.action === 'REDUCED') {
      expect(first.bytes).toBeLessThanOrEqual(32 * 1024);
      expect(first.event.payload).toMatchObject({
        tool_name: 'exec_command',
        outcome: 'error',
      });
    }
  });

  it('empties an oversized text output but keeps the record of the call', () => {
    const event = eventFixture('TOOL_RESULT', {
      payload: { tool_name: 'mcp__memento__recall', outcome: 'success', input: { query: 'q' }, output: 'o'.repeat(40_000) },
    });

    const result = applySizePolicy(event);

    expect(result.action).toBe('REDUCED');
    if (result.action === 'REDUCED') {
      expect(result.event.payload).toEqual({ tool_name: 'mcp__memento__recall', outcome: 'success' });
    }
  });

  it('drops an irreducibly oversized event', () => {
    const event = eventFixture('TOOL_RESULT', {
      payload: {
        tool_name: 't'.repeat(40_000),
        outcome: 'error',
      },
    });

    expect(applySizePolicy(event)).toEqual({
      action: 'DROPPED',
      reason: 'PAYLOAD_TOO_LARGE',
    });
  });

  it('limits batches to 50 events and 512KiB', () => {
    const events = Array.from({ length: 51 }, (_, index) =>
      eventFixture('USER_PROMPT', { event_id: `evt-${index}` }));

    const byCount = buildBatch(events);
    expect(byCount.events).toHaveLength(50);
    expect(byCount.remaining).toHaveLength(1);
    expect(byCount.bytes).toBeLessThanOrEqual(512 * 1024);

    const largeEvents = Array.from({ length: 20 }, (_, index) =>
      eventFixture('USER_PROMPT', {
        event_id: `large-${index}`,
        payload: { content: 'x'.repeat(30_000), content_format: 'text' },
      }));
    const byBytes = buildBatch(largeEvents);
    expect(byBytes.events.length).toBeLessThan(20);
    expect(byBytes.bytes).toBeLessThanOrEqual(512 * 1024);
    expect(byBytes.remaining.length).toBeGreaterThan(0);
  });

  it('rejects externally supplied batches over either limit', () => {
    const tooMany = Array.from({ length: 51 }, (_, index) =>
      eventFixture('USER_PROMPT', { event_id: `evt-${index}` }));
    const tooLarge = Array.from({ length: 20 }, (_, index) =>
      eventFixture('USER_PROMPT', {
        event_id: `large-${index}`,
        payload: { content: 'x'.repeat(30_000), content_format: 'text' },
      }));

    expect(validateBatch(tooMany)).toEqual({
      valid: false,
      reason: 'BATCH_TOO_LARGE',
    });
    expect(validateBatch(tooLarge)).toEqual({
      valid: false,
      reason: 'BATCH_TOO_LARGE',
    });
    expect(validateBatch(tooMany.slice(0, 1))).toEqual({ valid: true });
  });
});
