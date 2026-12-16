import { describe, expect, it } from 'vitest';

import { parseAdminMemoryItemIdParam } from '../../../domains/memory/services/admin-memory-item-preview-service.js';
import { FeedbackTool } from '../../../domains/memory/tools/feedback-tool.js';
import { ForgetTool } from '../../../domains/memory/tools/forget-tool.js';
import { PinTool } from '../../../domains/memory/tools/pin-tool.js';
import { UnpinTool } from '../../../domains/memory/tools/unpin-tool.js';
import { validateSource } from '../source-uri.js';

const ACCEPTED = [
  'mem_1762772305000_ab12cd34e',
  'mem_3f2b8a1c-9d4e-4f6a-8b2c-1a2b3c4d5e6f',
  '3f2b8a1c-9d4e-4f6a-8b2c-1a2b3c4d5e6f',
];
const REJECTED = ['mem_a b', 'mem_a/b', 'mem_a%2F', 'mem_a.b', 'mem_', 'mem_abc\n', '3f2b8a1c-9d4e-4f6a-8b2c-1a2b3c4d5e6', '3f2b8a1c9d4e4f6a8b2c1a2b3c4d5e6f'];

type Schema = { pattern?: string; properties?: Record<string, Schema>; items?: Schema };

function idPatterns(schema: Schema): string[] {
  const own = schema.pattern?.includes('mem_') ? [schema.pattern] : [];
  const children = [...Object.values(schema.properties ?? {}), ...(schema.items ? [schema.items] : [])];
  return [...own, ...children.flatMap(idPatterns)];
}

const patterns = [new ForgetTool(), new PinTool(), new UnpinTool(), new FeedbackTool()].flatMap(
  (tool) => idPatterns(tool.getDefinition().inputSchema as Schema),
);

describe('memory id shape (#2067)', () => {
  it('checks every tool schema that takes a memory id', () => {
    expect(patterns).toHaveLength(7);
  });

  it.each(ACCEPTED)('accepts %s everywhere', (id) => {
    for (const pattern of patterns) {
      expect(new RegExp(pattern, 'v').test(id), pattern).toBe(true);
      expect(new RegExp(pattern, 'u').test(id), pattern).toBe(true);
    }
    expect(validateSource(`memento://memory/${id}`).type).toBe('memento');
    expect(parseAdminMemoryItemIdParam(id)).toEqual({ memoryId: id });
  });

  it.each(REJECTED)('rejects %j everywhere', (id) => {
    for (const pattern of patterns) {
      expect(new RegExp(pattern, 'v').test(id), pattern).toBe(false);
      expect(new RegExp(pattern, 'u').test(id), pattern).toBe(false);
    }
    expect(parseAdminMemoryItemIdParam(id)).toHaveProperty('error');
  });

  it('accepts 220 characters after mem_ and rejects 221', () => {
    for (const [length, valid] of [[220, true], [221, false]] as const) {
      const id = `mem_${'a'.repeat(length)}`;
      for (const pattern of patterns) {
        expect(new RegExp(pattern, 'v').test(id), pattern).toBe(valid);
        expect(new RegExp(pattern, 'u').test(id), pattern).toBe(valid);
      }
      expect(validateSource(`memento://memory/${id}`).isValid).toBe(valid);
    }
  });

  it.each(REJECTED.filter((id) => !id.endsWith('\n')))('rejects %j as a source uri', (id) => {
    expect(validateSource(`memento://memory/${id}`).isValid).toBe(false);
  });
});
