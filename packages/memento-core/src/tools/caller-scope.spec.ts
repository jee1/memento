import { describe, expect, it } from 'vitest';
import { boundOwnerArgumentMismatch, callerRecordOwnerId, pinnedBoundValue } from './caller-scope.js';

const AGENT = { boundAgentId: 'agent-a' };
const PROJECT = { boundProjectId: 'proj-a' };
const BOTH = { boundAgentId: 'agent-c', boundProjectId: 'proj-c' };
const UNBOUND = {};

describe('callerRecordOwnerId', () => {
  it('records the bound agent, nobody for a project-only token, and the requested owner otherwise', () => {
    expect(callerRecordOwnerId(AGENT, undefined, 'header')).toBe('agent-a');
    expect(callerRecordOwnerId(AGENT, 'default', 'header')).toBe('agent-a');
    expect(callerRecordOwnerId(BOTH, undefined, 'header')).toBe('agent-c');
    expect(callerRecordOwnerId(PROJECT, 'agent-w', 'header')).toBeNull();
    expect(callerRecordOwnerId(UNBOUND, 'agent-w', 'header')).toBe('agent-w');
    expect(callerRecordOwnerId(UNBOUND, undefined, 'header')).toBe('header');
    expect(callerRecordOwnerId(UNBOUND, undefined)).toBeNull();
  });

  it('refuses another agent for a token bound to an agent', () => {
    expect(() => callerRecordOwnerId(AGENT, 'agent-b')).toThrow(/token-bound agent/);
  });
});

describe('boundOwnerArgumentMismatch', () => {
  it('lets a project-only token filter reads by owner but not choose the owner of a write', () => {
    expect(boundOwnerArgumentMismatch(PROJECT, { owner_id: 'agent-b' }, false)).toBeNull();
    expect(boundOwnerArgumentMismatch(PROJECT, { owner_id: 'agent-b' }, true)).toBe('owner_id');
    expect(boundOwnerArgumentMismatch(PROJECT, { context: { agent_id: 'agent-b' } }, true)).toBe('agent_id');
    expect(boundOwnerArgumentMismatch(PROJECT, { owner_id: null, content: 'x' }, true)).toBeNull();
  });

  it('holds a token bound to an agent to that agent in every tool', () => {
    expect(boundOwnerArgumentMismatch(AGENT, { owner_id: 'agent-a' }, true)).toBeNull();
    expect(boundOwnerArgumentMismatch(AGENT, { owner_id: ['agent-a', 'agent-b'] }, false)).toBe('owner_id');
    expect(boundOwnerArgumentMismatch(BOTH, { agentId: 'agent-b' }, false)).toBe('agentId');
  });

  it('leaves unbound callers alone', () => {
    expect(boundOwnerArgumentMismatch(UNBOUND, { owner_id: 'anyone', agent_id: 'other' }, true)).toBeNull();
  });
});

describe('pinnedBoundValue', () => {
  it('pins every shape that holds only the bound value to that one value', () => {
    for (const value of [undefined, null, 'proj-a', [], ['proj-a'], ['proj-a', 'proj-a']]) {
      expect(pinnedBoundValue(value, 'proj-a')).toBe('proj-a');
    }
  });

  it('refuses any shape that holds another value', () => {
    for (const value of ['proj-b', ' proj-a', 'PROJ-A', ['proj-b'], ['proj-a', 'proj-b'], [['proj-a']], 1, '']) {
      expect(pinnedBoundValue(value, 'proj-a')).toBeUndefined();
    }
    expect(pinnedBoundValue('agent-w', null)).toBeUndefined();
    expect(pinnedBoundValue([], null)).toBeNull();
  });
});
