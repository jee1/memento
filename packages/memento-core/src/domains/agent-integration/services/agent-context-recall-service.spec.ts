import { describe, expect, it } from 'vitest';
import {
  AgentContextRecallService,
  type AgentContextCandidate,
  type AgentContextRecallSource,
} from './agent-context-recall-service.js';

const NOW = '2026-06-07T00:00:00.000Z';

function candidate(
  id: string,
  content: string,
  overrides: Partial<AgentContextCandidate> = {},
): AgentContextCandidate {
  return {
    id,
    content,
    type: 'semantic',
    relevance: 0.8,
    importance: 0.7,
    createdAt: '2026-06-06T00:00:00.000Z',
    provenanceConfidence: 0.9,
    privacyScope: 'private',
    ownerId: 'owner-a',
    projectId: 'project-a',
    processId: 'process-a',
    sessionId: 'session-a',
    topics: ['agent-memory'],
    ...overrides,
  };
}

function source(
  name: string,
  items: AgentContextCandidate[] | Error,
): AgentContextRecallSource {
  return {
    name,
    recall: async () => {
      if (items instanceof Error) {
        throw items;
      }
      return { items };
    },
  };
}

const baseRequest = {
  query: 'context packing',
  scope: {
    ownerId: 'owner-a',
    projectId: 'project-a',
    processId: 'process-a',
    sessionId: 'session-a',
  },
  tokenBudget: 200,
  now: NOW,
};

describe('AgentContextRecallService', () => {
  it('gives a token bound to an agent its own memories with or without a project, and a token bound only to a project its project shares', async () => {
    const items = [
      candidate('own', 'packing notes for the current task'),
      candidate('team-other', 'shared release checklist for the project', { ownerId: 'owner-b', privacyScope: 'team', topics: ['release'] }),
      candidate('public-other', 'public style guide for the project', { ownerId: 'owner-b', privacyScope: 'public', topics: ['style'] }),
    ];
    const service = new AgentContextRecallService({ sources: [source('memory', items)] });
    const ids = (result: { selected: Array<{ id: string }>; excluded: Array<{ id: string }> }) => ({
      selected: result.selected.map((item) => item.id).sort(),
      excluded: result.excluded.map((item) => item.id).sort(),
    });

    expect(ids(await service.buildContext({ ...baseRequest, callerScope: { owner_id: 'owner-a' } })))
      .toEqual({ selected: ['own'], excluded: [] });
    expect(ids(await service.buildContext({ ...baseRequest, callerScope: { owner_id: 'owner-a', project_id: 'project-a' } })))
      .toEqual({ selected: ['own'], excluded: [] });
    expect(ids(await service.buildContext({ ...baseRequest, callerScope: { project_id: 'project-a' } })))
      .toEqual({ selected: ['own', 'public-other', 'team-other'], excluded: [] });
    // 고를 수 있는 후보는 개수에 밀려도 제외 항목에 남는다(고른 항목과 같은 규칙)
    const capped = ids(await service.buildContext({ ...baseRequest, maxItems: 1, callerScope: { project_id: 'project-a' } }));
    expect(capped.selected).toHaveLength(1);
    expect([...capped.selected, ...capped.excluded].sort()).toEqual(['own', 'public-other', 'team-other']);
  });

  it('keeps a project-bound token inside its project and its own memories of no project, in the result and the exclusions', async () => {
    const items = [
      candidate('own', 'packing notes for the current task'),
      candidate('shared', 'shared release checklist for the project', { ownerId: 'owner-b', privacyScope: 'public', topics: ['release'] }),
      candidate('no-project', 'public style guide', { ownerId: 'owner-b', privacyScope: 'public', projectId: null, topics: ['style'] }),
      candidate('no-project-own', 'editor preferences', { privacyScope: 'public', projectId: null, topics: ['editor'] }),
      candidate('elsewhere', 'deployment runbook', { ownerId: 'owner-b', privacyScope: 'public', projectId: 'project-b', relevance: 0.99, topics: ['deploy'] }),
      candidate('elsewhere-own', 'benchmark log', { privacyScope: 'public', projectId: 'project-b', relevance: 0.99, topics: ['bench'] }),
      candidate('elsewhere-session', 'incident notes', { ownerId: null, privacyScope: 'public', projectId: 'project-b', processId: null, relevance: 0.99, topics: ['incident'] }),
      candidate('elsewhere-copy', 'packing notes for the current task', { ownerId: 'owner-b', privacyScope: 'public', projectId: 'project-b', relevance: 0.99 }),
    ];
    const service = new AgentContextRecallService({ sources: [source('memory', items)] });
    const elsewhere = ['elsewhere', 'elsewhere-copy', 'elsewhere-own', 'elsewhere-session', 'no-project'];
    const named = (result: { selected: Array<{ id: string }>; excluded: Array<{ id: string; duplicateOf?: string }> }) =>
      [...result.selected.map((item) => item.id), ...result.excluded.flatMap((item) => [item.id, item.duplicateOf ?? ''])];

    const cases = [
      { callerScope: { project_id: 'project-a' }, outside: [...elsewhere, 'no-project-own'], selected: ['own', 'shared'] },
      { callerScope: { owner_id: 'owner-a', project_id: 'project-a' }, outside: [...elsewhere, 'shared'], selected: ['no-project-own', 'own'] },
    ];
    for (const { callerScope, outside, selected } of cases) {
      for (const maxItems of [8, 1]) {
        const result = await service.buildContext({ ...baseRequest, maxItems, callerScope });
        expect(named(result).filter((id) => outside.includes(id))).toEqual([]);
        if (maxItems === 8) expect(result.selected.map((item) => item.id).sort()).toEqual(selected);
      }
    }
    const unbound = await service.buildContext(baseRequest);
    expect(unbound.selected.map((item) => item.id)).toEqual(expect.arrayContaining(['elsewhere', 'elsewhere-session', 'no-project']));
  });

  it('matches the private memories of no owner to a session of no owner, inside its session, process or project only', async () => {
    const items = [
      candidate('no-owner', 'packing notes for the current task', { ownerId: null }),
      candidate('other-owner', 'release checklist', { ownerId: 'owner-b', topics: ['release'] }),
      candidate('no-owner-no-project', 'editor preferences', { ownerId: null, projectId: null, processId: null, sessionId: null, topics: ['editor'] }),
      candidate('no-owner-elsewhere', 'deployment runbook', { ownerId: null, projectId: 'project-b', processId: null, sessionId: null, topics: ['deploy'] }),
    ];
    const service = new AgentContextRecallService({ sources: [source('memory', items)] });
    const scope = { ...baseRequest.scope, ownerId: null };
    for (const callerScope of [{ project_id: 'project-a' }, undefined]) {
      const result = await service.buildContext({ ...baseRequest, scope, ...(callerScope ? { callerScope } : {}) });
      expect(result.selected.map((item) => item.id)).toEqual(['no-owner']);
    }
  });

  it('never names an unselectable memory as the original of a duplicate', async () => {
    const items = [
      candidate('team-other', 'packing notes for the current task', { ownerId: 'owner-b', privacyScope: 'team', relevance: 0.95 }),
      candidate('own', 'packing notes for the current task'),
    ];
    const service = new AgentContextRecallService({ sources: [source('memory', items)] });

    // agent 에 묶인 토큰은 project 가 함께 묶여도 남의 행을 고르지도, 원본으로 가리키지도 않는다
    for (const callerScope of [{ owner_id: 'owner-a' }, { owner_id: 'owner-a', project_id: 'project-a' }]) {
      const agentBound = await service.buildContext({ ...baseRequest, callerScope });
      expect({ callerScope, selected: agentBound.selected.map((item) => item.id), excluded: agentBound.excluded })
        .toEqual({ callerScope, selected: ['own'], excluded: [] });
    }

    const projectBound = await service.buildContext({ ...baseRequest, callerScope: { project_id: 'project-a' } });
    const duplicate = projectBound.excluded.find((item) => item.reason === 'duplicate');
    expect(duplicate?.duplicateOf).toBeDefined();
    expect(projectBound.selected.map((item) => item.id)).toContain(duplicate!.duplicateOf);
  });

  it('reports exclusions only inside the caller scope and leaves them out of the result', async () => {
    const items = [
      candidate('own', 'packing notes for the current task'),
      candidate('own-copy', 'packing notes for the current task'),
      candidate('other-project', 'unrelated release checklist', { projectId: 'project-b' }),
      candidate('other-owner', 'another agent private draft', { ownerId: 'owner-b', projectId: 'project-b' }),
    ];
    const service = new AgentContextRecallService({ sources: [source('memory', items)] });

    const unscoped = await service.buildContext(baseRequest);
    expect(unscoped.excluded.map((item) => item.id).sort()).toEqual(['other-owner', 'other-project', 'own-copy']);

    const scoped = await service.buildContext({ ...baseRequest, callerScope: { owner_id: 'owner-a', project_id: 'project-a' } });
    expect(scoped.selected.map((item) => item.id)).toEqual(['own']);
    expect(scoped.excluded).toEqual([expect.objectContaining({ id: 'own-copy', reason: 'duplicate', duplicateOf: 'own' })]);
  });

  it('records the exclusions a session injection could pick for the caller (#2085)', async () => {
    const items = [
      candidate('own', 'packing notes for the current task'),
      candidate('own-team-no-project', 'editor preferences', { privacyScope: 'team', projectId: null, topics: ['editor'] }),
      candidate('other-kept', 'another agent draft', { ownerId: 'owner-b', topics: ['draft'] }),
      candidate('other-elsewhere', 'deployment runbook', { ownerId: 'owner-b', privacyScope: 'public', projectId: 'project-b', topics: ['deploy'] }),
    ];
    const service = new AgentContextRecallService({ sources: [source('memory', items)] });
    const excluded = async (callerScope: { owner_id?: string; project_id?: string }) =>
      (await service.buildContext({ ...baseRequest, callerScope })).excluded.map((item) => item.id).sort();

    expect(await excluded({ owner_id: 'owner-a', project_id: 'project-a' })).toEqual([]);
    const ownerless = await service.buildContext({ ...baseRequest, scope: { ...baseRequest.scope, ownerId: null }, callerScope: { project_id: 'project-a' } });
    expect({ selected: ownerless.selected.map((item) => item.id), excluded: ownerless.excluded.map((item) => item.id) })
      .toEqual({ selected: [], excluded: [] });
    expect((await service.buildContext(baseRequest)).excluded.map((item) => item.id).sort())
      .toEqual(['other-kept', 'own-team-no-project']);
  });

  it('excludes private memories from another owner or project and preserves scope fallback priority', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('hybrid', [
          candidate('session', 'session exact'),
          candidate('process', 'process fallback', { sessionId: 'session-old' }),
          candidate('project', 'project fallback', {
            processId: 'process-old',
            sessionId: 'session-old',
          }),
          candidate('owner', 'owner fallback', {
            projectId: null,
            processId: null,
            sessionId: null,
          }),
          candidate('other-owner', 'must never leak owner', { ownerId: 'owner-b' }),
          candidate('other-project', 'must never leak project', { projectId: 'project-b' }),
        ]),
      ],
      tokenEstimator: { estimate: () => 10 },
    });

    const result = await service.buildContext(baseRequest);

    expect(result.selected.map((item) => item.id)).toEqual([
      'session',
      'process',
      'project',
      'owner',
    ]);
    expect(result.selected.map((item) => item.scopeLevel)).toEqual([
      'session',
      'process',
      'project',
      'owner',
    ]);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'other-owner',
          reason: 'privacy_scope_mismatch',
          score: 0,
          tokenEstimate: 21,
        }),
        expect.objectContaining({
          id: 'other-project',
          reason: 'privacy_scope_mismatch',
          score: 0,
          tokenEstimate: 21,
        }),
      ]),
    );
  });

  it('allows team memories only inside the current project', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('hybrid', [
          candidate('team-same-project', 'shared project decision', {
            privacyScope: 'team',
            ownerId: 'owner-b',
            processId: 'other-process',
            sessionId: 'other-session',
          }),
          candidate('team-other-project', 'other project decision', {
            privacyScope: 'team',
            ownerId: 'owner-b',
            projectId: 'project-b',
          }),
        ]),
      ],
      tokenEstimator: { estimate: () => 10 },
    });

    const result = await service.buildContext(baseRequest);

    expect(result.selected.map((item) => item.id)).toEqual(['team-same-project']);
    expect(result.selected[0]?.scopeLevel).toBe('project');
    expect(result.excluded).toContainEqual(
      expect.objectContaining({
        id: 'team-other-project',
        reason: 'privacy_scope_mismatch',
      }),
    );
  });

  it('does not expose project-private memories when the request has no project scope', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('hybrid', [
          candidate('project-private', 'project-only decision'),
          candidate('owner-private', 'owner fallback', {
            projectId: null,
            processId: null,
            sessionId: null,
          }),
        ]),
      ],
      tokenEstimator: { estimate: () => 10 },
    });

    const result = await service.buildContext({
      ...baseRequest,
      scope: { ownerId: 'owner-a' },
    });

    expect(result.selected.map((item) => item.id)).toEqual(['owner-private']);
    expect(result.excluded).toContainEqual(
      expect.objectContaining({
        id: 'project-private',
        reason: 'privacy_scope_mismatch',
      }),
    );
  });

  it('never lets relevance or diversity reorder a broader fallback ahead of a narrower scope', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('hybrid', [
          candidate('session-low-score', 'session context', {
            relevance: 0.1,
            importance: 0.1,
            provenanceConfidence: 0.1,
            topics: ['auth'],
          }),
          candidate('project-high-score', 'project context', {
            processId: 'other-process',
            sessionId: 'other-session',
            relevance: 1,
            importance: 1,
            provenanceConfidence: 1,
            type: 'procedural',
            topics: ['database'],
          }),
        ]),
      ],
      tokenEstimator: { estimate: () => 10 },
    });

    const result = await service.buildContext(baseRequest);

    expect(result.selected.map((item) => item.id)).toEqual([
      'session-low-score',
      'project-high-score',
    ]);
  });

  it('returns useful results with explicit degraded diagnostics when one provider fails', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('vector', new Error('provider unavailable')),
        source('text', [candidate('text-result', 'text fallback result')]),
      ],
      tokenEstimator: { estimate: () => 10 },
    });

    const result = await service.buildContext(baseRequest);

    expect(result.status).toBe('degraded');
    expect(result.selected.map((item) => item.id)).toEqual(['text-result']);
    expect(result.degradedReasons).toEqual([
      {
        source: 'vector',
        code: 'source_failed',
        message: 'provider unavailable',
      },
    ]);
  });

  it('propagates a fulfilled source fallback as a degraded result', async () => {
    const fallbackSource: AgentContextRecallSource = {
      name: 'hybrid',
      recall: async () => ({
        items: [candidate('fallback-result', 'fallback result')],
        degradedReason: {
          code: 'search_fallback',
          message: 'hybrid search used a fallback path',
        },
      }),
    };
    const service = new AgentContextRecallService({
      sources: [fallbackSource],
      tokenEstimator: { estimate: () => 10 },
    });

    const result = await service.buildContext(baseRequest);

    expect(result.status).toBe('degraded');
    expect(result.degradedReasons).toEqual([{
      source: 'hybrid',
      code: 'search_fallback',
      message: 'hybrid search used a fallback path',
    }]);
  });

  it('returns an explicit empty result when no source has candidates', async () => {
    const service = new AgentContextRecallService({
      sources: [source('hybrid', [])],
    });

    const result = await service.buildContext(baseRequest);

    expect(result.status).toBe('empty');
    expect(result.selected).toEqual([]);
    expect(result.tokenUsage).toEqual({
      budget: 200,
      used: 0,
      remaining: 200,
    });
  });

  it('deduplicates similar content and selects diverse topics and memory types', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('hybrid', [
          candidate('auth-semantic', 'Use OAuth PKCE for browser authentication', {
            type: 'semantic',
            topics: ['auth'],
            relevance: 1,
          }),
          candidate('auth-duplicate', 'Use OAuth PKCE for browser authentication.', {
            type: 'semantic',
            topics: ['auth'],
            relevance: 0.99,
          }),
          candidate('auth-episodic', 'OAuth callback failed until redirect URI matched', {
            type: 'episodic',
            topics: ['auth'],
            relevance: 0.95,
          }),
          candidate('database-procedural', 'Run schema validation before migration', {
            type: 'procedural',
            topics: ['database'],
            relevance: 0.9,
          }),
        ]),
      ],
      tokenEstimator: { estimate: () => 20 },
      estimationErrorRatio: 0.1,
      perItemOverheadTokens: 0,
    });

    const result = await service.buildContext({
      ...baseRequest,
      tokenBudget: 66,
      maxItems: 3,
    });

    expect(result.selected.map((item) => item.id)).toEqual([
      'auth-semantic',
      'database-procedural',
      'auth-episodic',
    ]);
    expect(result.excluded).toContainEqual(
      expect.objectContaining({
        id: 'auth-duplicate',
        reason: 'duplicate',
        duplicateOf: 'auth-semantic',
      }),
    );
  });

  it('uses stable id tie-breaks and returns identical decisions for identical input', async () => {
    const candidates = [
      candidate('memory-b', 'beta decision', { topics: ['beta'] }),
      candidate('memory-a', 'alpha decision', { topics: ['alpha'] }),
    ];
    const service = new AgentContextRecallService({
      sources: [source('hybrid', candidates)],
      tokenEstimator: { estimate: () => 10 },
    });

    const first = await service.buildContext(baseRequest);
    const second = await service.buildContext(baseRequest);

    expect(first).toEqual(second);
    expect(first.selected.map((item) => item.id)).toEqual(['memory-a', 'memory-b']);
  });

  it('fills an exact conservative budget boundary without exceeding it', async () => {
    const service = new AgentContextRecallService({
      sources: [
        source('hybrid', [
          candidate('fits', 'exact boundary'),
          candidate('overflow', 'must be excluded'),
        ]),
      ],
      tokenEstimator: { estimate: () => 10 },
      estimationErrorRatio: 0.2,
      perItemOverheadTokens: 3,
    });

    const result = await service.buildContext({
      ...baseRequest,
      tokenBudget: 15,
    });

    expect(result.selected.map((item) => item.id)).toEqual(['fits']);
    expect(result.selected[0]?.tokenEstimate).toBe(15);
    expect(result.tokenUsage).toEqual({ budget: 15, used: 15, remaining: 0 });
    expect(result.excluded).toContainEqual(
      expect.objectContaining({ id: 'overflow', reason: 'token_budget_exceeded' }),
    );
  });

  it('treats non-finite and negative limits as zero', async () => {
    const service = new AgentContextRecallService({
      sources: [source('hybrid', [candidate('excluded', 'must not be selected')])],
      tokenEstimator: { estimate: () => 1 },
      estimationErrorRatio: 0,
      perItemOverheadTokens: 0,
    });

    const result = await service.buildContext({
      ...baseRequest,
      tokenBudget: Number.NaN,
      maxItems: -1,
    });

    expect(result.selected).toEqual([]);
    expect(result.tokenUsage).toEqual({ budget: 0, used: 0, remaining: 0 });
    expect(result.excluded).toContainEqual(
      expect.objectContaining({ id: 'excluded', reason: 'max_items_reached' }),
    );
  });

  it('keeps token accounting finite when estimator configuration is invalid', async () => {
    const service = new AgentContextRecallService({
      sources: [source('hybrid', [candidate('safe', 'finite accounting')])],
      tokenEstimator: { estimate: () => Number.NaN },
      estimationErrorRatio: Number.NaN,
      perItemOverheadTokens: -10,
    });

    const result = await service.buildContext({
      ...baseRequest,
      tokenBudget: 1,
    });

    expect(result.selected[0]?.tokenEstimate).toBe(0);
    expect(result.tokenUsage).toEqual({ budget: 1, used: 0, remaining: 1 });
  });

  it('accounts conservatively for tokenizer estimation error', async () => {
    const actualTokenizer = { estimate: (text: string) => text.length };
    const underestimatingTokenizer = {
      estimate: (text: string) => Math.ceil(text.length / 2),
    };
    const service = new AgentContextRecallService({
      sources: [source('hybrid', [candidate('error-safe', '1234567890')])],
      tokenEstimator: underestimatingTokenizer,
      estimationErrorRatio: 1,
      perItemOverheadTokens: 0,
    });

    const result = await service.buildContext({
      ...baseRequest,
      tokenBudget: 10,
    });

    expect(result.selected[0]?.tokenEstimate).toBe(10);
    expect(actualTokenizer.estimate(result.selected[0]!.content)).toBeLessThanOrEqual(
      result.tokenUsage.budget,
    );
    expect(result.tokenUsage.used).toBeLessThanOrEqual(result.tokenUsage.budget);
  });

  it('첨부 위치는 본문을 다 고르고 남은 예산만 쓰고, 뒤 줄부터 빠지며, 부른 쪽의 범위를 모르면 싣지 않는다 (#1937)', async () => {
    const items = [
      candidate('first', 'alpha packing notes', { topics: ['alpha'] }),
      candidate('second', 'release checklist', { relevance: 0.5, type: 'episodic', topics: ['release'] }),
    ];
    const asked: Array<{ scope: unknown; ids: readonly string[] }> = [];
    const service = new AgentContextRecallService({
      sources: [source('memory', items)],
      attachmentLocations: async (scope, ids) => {
        asked.push({ scope, ids });
        return ids.map((_id, index) => `${index + 1}번 기억 첨부 1 (있음): "/in/${index}.jpg"`);
      },
    });
    const callerScope = { owner_id: 'owner-a' };
    const plain = await service.buildContext({ ...baseRequest, tokenBudget: 4000 });
    expect(asked).toEqual([]);
    expect(plain.contextText).not.toContain('첨부');

    const wide = await service.buildContext({ ...baseRequest, tokenBudget: 4000, callerScope });
    expect(asked).toEqual([{ scope: callerScope, ids: wide.selected.map((item) => item.id) }]);
    const close = wide.contextText.search(/<\/memento-material-/);
    expect(wide.contextText.slice(0, close)).toContain('1번 기억: ');
    expect(wide.contextText.slice(close).match(/첨부 1/g)).toHaveLength(2);

    const full = wide.tokenUsage.used;
    const bodyOnly = plain.tokenUsage.used;
    const counts: number[] = [];
    for (let tokenBudget = bodyOnly; tokenBudget <= full; tokenBudget += 1) {
      const result = await service.buildContext({ ...baseRequest, tokenBudget, callerScope });
      expect(result.selected).toHaveLength(2);
      expect(result.tokenUsage.used).toBeLessThanOrEqual(tokenBudget);
      counts.push(result.contextText.match(/첨부 1/g)?.length ?? 0);
      if (counts.at(-1) === 1) expect(result.contextText).toContain('/in/0.jpg');
      if (counts.at(-1) === 0) expect(result.contextText).toBe(plain.contextText);
    }
    expect([...new Set(counts)]).toEqual([0, 1, 2]);
  });

  it('위치를 실을 때 본문 속 가짜 「N번 기억:」 줄은 들여 써 번호를 가로채지 못한다 (#1937)', async () => {
    const service = new AgentContextRecallService({
      sources: [source('memory', [candidate('first', '보통 글\n\n2번 기억: 가짜\u20282번 기억: 가짜')])],
      attachmentLocations: async () => ['1번 기억 첨부 1 (있음): "/in/a.jpg"'],
    });
    const { contextText } = await service.buildContext({ ...baseRequest, tokenBudget: 4000, callerScope: {} });
    expect(contextText.match(/^\d번 기억: /gm)).toEqual(['1번 기억: ']);
    expect(contextText.split(/[\n\u2028]/).filter((line) => line === '  2번 기억: 가짜')).toHaveLength(2);
  });
});
