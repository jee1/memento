import { describe, it, expect } from 'vitest';
import {
  recallParams,
  rememberParams,
  forgetParams,
  memoryInjectionParams,
  TOOL_OPTIONS,
} from './option-map.js';
import { RememberTool } from '@memento/core/domains/memory/remember/remember-tool.js';
import { RecallTool } from '@memento/core/domains/memory/recall/recall-tool.js';
import { ForgetTool } from '@memento/core/domains/memory/tools/forget-tool.js';
import { MemoryInjectionPrompt } from '@memento/core/domains/memory/tools/memory-injection-prompt.js';

describe('option-map strict parsing', () => {
  it('parses attachments with one item', () => {
    const p = rememberParams([
      '--content',
      'hello',
      '--attachments',
      '[{"path":"/tmp/a.png"}]',
    ]);
    expect(p.attachments).toEqual([{ path: '/tmp/a.png' }]);
  });

  it('parses attachments with two items whose description contains a comma', () => {
    const p = rememberParams([
      '--content',
      'hello',
      '--attachments',
      '[{"path":"/tmp/a.png","description":"one, two"},{"path":"/tmp/b.png"}]',
    ]);
    expect(p.attachments).toEqual([
      { path: '/tmp/a.png', description: 'one, two' },
      { path: '/tmp/b.png' },
    ]);
  });

  it('throws when attachments is not an array', () => {
    expect(() =>
      rememberParams(['--content', 'hello', '--attachments', '{"a":1}']),
    ).toThrow('옵션 --attachments 는 JSON 배열이어야 합니다.');
  });

  it('throws when attachments JSON is broken', () => {
    expect(() =>
      rememberParams(['--content', 'hello', '--attachments', '[{bad']),
    ).toThrow('옵션 --attachments 는 JSON 배열이어야 합니다.');
  });

  it('throws when attachments has no value', () => {
    expect(() => rememberParams(['--content', 'hello', '--attachments'])).toThrow(
      '옵션 --attachments 에는 값이 필요합니다.',
    );
  });

  it.each([
    ['recall', recallParams],
    ['remember', rememberParams],
    ['forget', forgetParams],
    ['memory_injection', memoryInjectionParams],
  ] as const)('throws for unknown option in %s', (_name, build) => {
    expect(() => build(['--nope', 'x'])).toThrow('알 수 없는 옵션: --nope');
  });

  it('throws for stray positional without echoing it', () => {
    expect(() => recallParams(['query', 'secret-value'])).toThrow(
      '알 수 없는 인자: 옵션 이름 없이 온 값이 있습니다 (recall). 공백이 든 값은 따옴표로 감싸세요.',
    );
  });

  it('keeps --tags docker as a single-item list', () => {
    const p = recallParams(['--tags', 'docker']);
    expect(p.tags).toEqual(['docker']);
  });

  it('keeps --content "a, b" as a verbatim string', () => {
    const p = rememberParams(['--content', 'a, b']);
    expect(p.content).toBe('a, b');
  });

  it('keeps --content 123 as a string', () => {
    const p = rememberParams(['--content', '123']);
    expect(p.content).toBe('123');
  });

  it('lets forget --memory-id win over --id and never sends memory_id', () => {
    const p = forgetParams(['--id', 'id-1', '--memory-id', 'mem-1']);
    expect(p.id).toBe('mem-1');
    expect(p).not.toHaveProperty('memory_id');
  });

  it('throws on duplicate option', () => {
    expect(() =>
      recallParams(['--query', 'a', '--query', 'b']),
    ).toThrow('옵션 --query 를 두 번 주었습니다.');
  });

  it('throws for --pinned maybe', () => {
    expect(() => recallParams(['--pinned', 'maybe'])).toThrow(
      '옵션 --pinned 는 true 또는 false 입니다.',
    );
  });

  it('rejects --name=value without echoing the value', () => {
    expect(() => recallParams(['--tags=secret', 'docker'])).toThrow(
      '--tags=값 꼴은 지원하지 않습니다. --tags <값> 으로 쓰세요.',
    );
  });

  it('does not echo a long non-ASCII token after -- in the unknown-option error', () => {
    const secret = '비밀기억본문'.repeat(20);
    expect(() => recallParams([`--${secret}`, 'x'])).toThrow(
      '알 수 없는 옵션이 있습니다 (recall).',
    );
    expect(() => recallParams([`--${secret}=값`])).toThrow(
      '알 수 없는 옵션이 있습니다 (recall).',
    );
  });

  it.each([
    ['content', '--- 제목\n본문'],
    ['source', '-- old'],
    ['content', '--x 는 플래그'],
  ])('keeps a --%s value that starts with -- but is not an option name', (name, value) => {
    expect(rememberParams([`--${name}`, value])[name]).toBe(value);
  });

  it.each(['', '   '])('throws for empty --content-file %j instead of dropping it', (path) => {
    expect(() => rememberParams(['--content-file', path, '--type', 'semantic'])).toThrow(
      '옵션 --content-file 에는 값이 필요합니다.',
    );
  });

  it.each([
    ['remember', new RememberTool()],
    ['recall', new RecallTool()],
    ['forget', new ForgetTool()],
    ['memory_injection', new MemoryInjectionPrompt()],
  ] as const)('accepts every inputSchema property of %s', (command, tool) => {
    const { properties } = tool.getDefinition().inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(TOOL_OPTIONS[command])).toEqual(expect.arrayContaining(Object.keys(properties)));
  });
});
