import { describe, expect, it } from 'vitest';

import { getAllTools } from './index.js';
import { ACCESS, TOOL_ACCESS, toolAccess, UNDECLARED_TOOL_ACCESS } from './tool-access.js';

describe('tool access declarations', () => {
  it('declares every registered tool, and nothing that is not registered', () => {
    const registered = getAllTools().map((tool) => tool.name).sort();
    expect(Object.keys(TOOL_ACCESS).sort()).toEqual(registered);
  });

  it('treats an undeclared name as needing both read and write', () => {
    expect(toolAccess('some_future_tool')).toBe(UNDECLARED_TOOL_ACCESS);
    expect(UNDECLARED_TOOL_ACCESS).toMatchObject({ reads: true, writes: true });
    expect(toolAccess('toString')).toBe(UNDECLARED_TOOL_ACCESS);
  });

  it('marks every tool that returns stored memory text as a read', () => {
    for (const name of ['recall', 'memory_injection', 'get_memory_neighbors', 'search_local', 'procedural_diff', 'export']) {
      expect(toolAccess(name).reads, name).toBe(true);
    }
  });

  it('never marks a delete that is not also a write', () => {
    for (const [name, access] of Object.entries(TOOL_ACCESS)) {
      if (access.deletes) expect(access.writes, name).toBe(true);
    }
  });

  it('cannot be changed at run time', () => {
    expect(Object.isFrozen(ACCESS)).toBe(true);
    expect(Object.isFrozen(TOOL_ACCESS)).toBe(true);
    for (const access of [...Object.values(ACCESS), ...Object.values(TOOL_ACCESS)]) expect(Object.isFrozen(access)).toBe(true);
  });
});
