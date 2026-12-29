import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

const root = resolve(process.cwd());
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const dashboardHtml = read('static/dashboard.html');
const tabsPanels = read('static/js/dashboard-tabs-panels.js');
const shared = read('static/js/supersede-candidates-panel-shared.js');
const panel = read('static/js/supersede-candidates-panel.js');
const adminFetch = read('static/js/memento-admin-fetch.js');
const PANEL_FILES = ['static/js/supersede-candidates-panel-shared.js', 'static/js/supersede-candidates-panel.js'];

class FakeEl {
  attributes: Record<string, string> = {};
  children: FakeEl[] = [];
  dataset: Record<string, string> = {};
  listeners: Record<string, Array<(ev?: unknown) => void>> = {};
  classes = new Set<string>();
  className = '';
  value = '';
  disabled = false;
  open = false;
  private ownText = '';
  constructor(readonly tag: string) {}
  classList = {
    toggle: (name: string, force?: boolean) => {
      if (force === false || (force === undefined && this.classes.has(name))) this.classes.delete(name);
      else this.classes.add(name);
    },
    contains: (name: string) => this.classes.has(name),
    add: (name: string) => {
      this.classes.add(name);
    },
    remove: (name: string) => {
      this.classes.delete(name);
    },
  };
  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join(' ');
  }
  set textContent(text: string) {
    this.ownText = text;
    this.children = [];
  }
  set innerHTML(html: string) {
    this.ownText = '';
    this.children = [];
    const stack: FakeEl[] = [this];
    for (const match of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>/g)) {
      if (match[1]) {
        stack.pop();
      } else {
        const el = new FakeEl(match[2]!);
        el.className = /class="([^"]*)"/.exec(match[3]!)?.[1] ?? '';
        el.className.split(' ').filter(Boolean).forEach((name) => el.classes.add(name));
        stack.at(-1)!.appendChild(el);
        stack.push(el);
      }
    }
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  removeChild(child: FakeEl) {
    this.children.splice(this.children.indexOf(child), 1);
  }
  appendChild(child: FakeEl) {
    this.children.push(child);
    return child;
  }
  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeEl[] {
    return this.descendants().filter((el) => el.classes.has(selector.slice(1)));
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  focused = false;
  focus() {
    this.focused = true;
  }
  addEventListener(event: string, handler: (ev?: unknown) => void) {
    (this.listeners[event] ??= []).push(handler);
  }
  descendants(): FakeEl[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
}

const XSS_PAYLOAD = '<img src=x onerror=window.__sc_xss=1>';

const OLD_CONTENT = '옛 기억 '.repeat(60) + '\n마지막 조건 ' + XSS_PAYLOAD;
const NEW_CONTENT = '새 기억 '.repeat(60) + '\n최종 지시 ' + XSS_PAYLOAD;
const CANDIDATE = {
  id: 'c1',
  lifecycle_status: 'not_applied',
  verdict: 'confirmed',
  project_id: XSS_PAYLOAD,
  old_content_preview: OLD_CONTENT.slice(0, 200),
  new_content_preview: NEW_CONTENT.slice(0, 200),
  old_memory_id: 'mem_old',
  new_memory_id: 'mem_new',
  old_superseded_by: null as string | null,
  rationale: XSS_PAYLOAD,
  evidence_quote: XSS_PAYLOAD,
  provider: 'gemini',
  model: 'm',
  judged_at: '2026-11-01',
  supersede_apply_enabled: true,
};

function memoryResponse(content: string) {
  return { ok: true, status: 200, json: async () => ({ memory: { content } }) };
}
type MemoryResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

async function flushPromises() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

function createHarness(
  loadMemory = async (id: string): Promise<MemoryResponse> => memoryResponse(id === 'mem_old' ? OLD_CONTENT : NEW_CONTENT),
  candidates = [CANDIDATE],
  applyResponse: MemoryResponse = { ok: true, status: 200, json: async () => ({}) },
) {
  const elements = new Map<string, FakeEl>();
  for (const id of ['sc-detail', 'sc-table-body', 'sc-status-line', 'sc-refresh-btn', 'sc-filter-apply', 'sc-filter-project', 'sc-filter-lifecycle']) {
    elements.set(id, new FakeEl('div'));
  }
  const section = new FakeEl('details');
  section.open = true;
  elements.set('rc-supersede-section', section);
  const tbody = elements.get('sc-table-body')!;
  const detail = elements.get('sc-detail')!;
  const restoreBodies: string[] = [];
  const applyBodies: string[] = [];
  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.includes('/supersede/restore')) {
      if (init?.body) {
        restoreBodies.push(init.body);
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.includes('/supersede-candidates/') && /\/(apply|dismiss|keep)$/.test(url)) {
      applyBodies.push(init?.body ?? '');
      return applyResponse;
    }
    if (url.startsWith('/admin/memory/items/') && !url.includes('/supersede')) {
      return loadMemory(decodeURIComponent(url.split('/').at(-1)!));
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [...candidates], pagination: { total_count: candidates.length, page: 1, page_size: 25 } }),
    };
  });

  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new FakeEl(tag),
    },
    mementoAdminFetch: fetchMock,
    window: {} as Record<string, unknown>,
    prompt: vi.fn(() => '거절 사유'),
    __sc_xss: undefined as number | undefined,
  };
  sandbox.window = sandbox;
  sandbox.prompt = vi.fn(() => '거절 사유');
  vm.createContext(sandbox);
  vm.runInContext(shared, sandbox);
  vm.runInContext(panel, sandbox);

  const load = async () => {
    (sandbox.initSupersedeCandidatesPanel as () => void)();
    await flushPromises();
  };
  const selectRow = async (index: number) => {
    tbody.children[index]!.listeners.click![0]!();
    await flushPromises();
  };

  return {
    tbody,
    detail,
    section,
    elements,
    fetchMock,
    restoreBodies,
    applyBodies,
    sandbox,
    load,
    selectRow,
    /** 목록을 읽고 사람이 첫 행을 고른 상태까지 만든다. */
    init: async () => {
      await load();
      if (tbody.children.length && !detail.querySelector('.sc-btn-apply')) await selectRow(0);
    },
  };
}

describe('supersede candidates dashboard panel (#1618)', () => {
  it('wires tab, panel markup, and admin list URL', () => {
    const reviewPanel = dashboardHtml.slice(
      dashboardHtml.indexOf('id="tab-review-candidates"'),
      dashboardHtml.indexOf('id="tab-memory-finder"'),
    );
    expect(reviewPanel).toContain('<details id="rc-supersede-section"');
    expect(reviewPanel).toContain('id="sc-table-body"');
    expect(dashboardHtml).not.toContain('data-tab="supersede"');
    expect(dashboardHtml).not.toContain('id="tab-supersede-candidates"');
    expect(dashboardHtml).toContain('/static/js/supersede-candidates-panel.js');
    expect(tabsPanels).not.toContain("'supersede'");
    expect(shared).toContain('/admin/memory/supersede-candidates');
    expect(shared).toContain('mementoAdminFetch');
    expect(shared).toContain('대체 승인이 꺼져 있어');
    expect(panel).toContain('/supersede/restore');
  });

  it('loads the list only while the section is open', async () => {
    const page = createHarness();
    page.section.open = false;
    await page.init();
    expect(page.fetchMock).not.toHaveBeenCalled();

    page.section.open = true;
    page.section.listeners.toggle!.forEach((handler) => handler());
    await flushPromises();
    expect(page.fetchMock.mock.calls.map(([url]) => url)).toContain('/admin/memory/supersede-candidates?page_size=25&page=1');
  });

  it('shows verdicts and lifecycle states in Korean', async () => {
    const page = createHarness();
    await page.init();
    expect(page.tbody.textContent).toContain('확정 대체');
    expect(page.tbody.textContent).not.toContain('confirmed');
    expect(page.tbody.textContent).toContain('미적용');
  });

  it('does not assign candidate list cells through innerHTML', () => {
    expect(panel).not.toMatch(/tr\.innerHTML/);
  });

  it('renders list previews as text without executing HTML in candidate content', async () => {
    const page = createHarness();
    await page.init();
    expect(page.fetchMock).toHaveBeenCalled();
    expect(page.tbody.children).toHaveLength(1);
    const row = page.tbody.children[0]!;
    expect(row.textContent).toContain(XSS_PAYLOAD);
    expect(row.descendants().some((node) => node.tag === 'img')).toBe(false);
    expect(page.sandbox.__sc_xss).toBeUndefined();
  });

  it('shows both complete bodies beyond the 200-character list previews as text', async () => {
    const page = createHarness();
    await page.init();
    const bodies = page.detail.querySelectorAll('.sc-preview');
    expect(bodies.map((el) => el.textContent)).toEqual([OLD_CONTENT, NEW_CONTENT]);
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(false);
    expect(page.fetchMock.mock.calls.map(([url]) => url)).toContain('/admin/memory/items/mem_old');
    expect(page.fetchMock.mock.calls.map(([url]) => url)).toContain('/admin/memory/items/mem_new');
    expect(page.detail.descendants().some((node) => node.tag === 'img')).toBe(false);
    expect(page.sandbox.__sc_xss).toBeUndefined();
  });

  it('#1640: shows evidence_quote as textContent without interpreting HTML', async () => {
    const page = createHarness();
    await page.init();
    const quoteEl = page.detail.querySelector('.sc-evidence-quote')!;
    expect(quoteEl.textContent).toBe(`옛 글 인용: 인용 근거 없음 / 새 글 인용: ${XSS_PAYLOAD}`);
    expect(quoteEl.descendants().some((node) => node.tag === 'img')).toBe(false);
    expect(page.sandbox.__sc_xss).toBeUndefined();
  });

  it.each([null, '', '   '])('#1640: shows missing evidence label when quote is %j', async (quote) => {
    const page = createHarness(undefined, [{ ...CANDIDATE, evidence_quote: quote }]);
    await page.init();
    expect(page.detail.querySelector('.sc-evidence-quote')!.textContent).toBe('옛 글 인용: 인용 근거 없음 / 새 글 인용: 인용 근거 없음');
  });

  it('#1943: marks a live pointer whose latest verdict says keep both as 복원 검토', async () => {
    const page = createHarness(undefined, [{ ...CANDIDATE, verdict: 'compatible', lifecycle_status: 'applied', restore_review: true }]);
    await page.init();
    expect(page.detail.querySelector('.sc-judge')!.textContent).toContain('적용됨, 복원 검토');
  });

  it('#1943: shows 숨김 유지 only for 복원 검토 rows', async () => {
    const review = createHarness(undefined, [{ ...CANDIDATE, verdict: 'partial', lifecycle_status: 'applied', restore_review: true }]);
    await review.init();
    expect(review.detail.querySelector('.sc-btn-keep')!.disabled).toBe(false);
    expect(review.detail.querySelector('.sc-btn-keep')!.classes.has('hidden')).toBe(false);

    const plain = createHarness();
    await plain.init();
    expect(plain.detail.querySelector('.sc-btn-keep')!.disabled).toBe(true);
    expect(plain.detail.querySelector('.sc-btn-keep')!.classes.has('hidden')).toBe(true);
  });

  it('#1943: shows the old-side quote next to the new-side quote', async () => {
    const page = createHarness(undefined, [{ ...CANDIDATE, verdict: 'partial', evidence_quote: '4층', old_evidence_quote: '3층' }]);
    await page.init();
    expect(page.detail.querySelector('.sc-evidence-quote')!.textContent).toBe('옛 글 인용: 3층 / 새 글 인용: 4층');
  });

  it('blocks approval until both memory bodies finish loading', async () => {
    let finishNew!: (response: MemoryResponse) => void;
    const page = createHarness(async (id) => id === 'mem_old'
      ? memoryResponse(OLD_CONTENT)
      : new Promise((resolve) => { finishNew = resolve; }));
    await page.init();
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(true);
    expect(page.detail.textContent).toContain('본문을 불러오는 중');
    finishNew(memoryResponse(NEW_CONTENT));
    await flushPromises();
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(false);
    expect(page.detail.textContent).not.toContain('본문을 불러오는 중');
  });

  it.each(['mem_old', 'mem_new'])('blocks approval and explains a missing body: %s', async (missingId) => {
    const page = createHarness(async (id) => id === missingId
      ? { ok: false, status: 404, json: async () => ({ error: 'Memory not found' }) }
      : memoryResponse(OLD_CONTENT));
    await page.init();
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(true);
    expect(page.detail.textContent).toContain('전체 본문을 불러오지 못해 승인할 수 없습니다');
    expect(page.detail.textContent).toContain('삭제되었거나 조회에 실패');
  });

  it.each(['network', 'invalid-json', 'missing-content'])('blocks approval on %s errors', async (failure) => {
    const page = createHarness(async () => {
      if (failure === 'network') throw new Error('offline');
      return { ok: true, status: 200, json: async () => {
        if (failure === 'invalid-json') throw new SyntaxError('invalid JSON');
        return { memory: {} };
      } };
    });
    await page.init();
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(true);
    expect(page.detail.textContent).toContain('전체 본문을 불러오지 못해 승인할 수 없습니다');
  });

  it.each([
    { supersede_apply_enabled: false },
    { lifecycle_status: 'applied' },
    { lifecycle_status: 'dismissed' },
    { lifecycle_status: 'target_deleted' },
    { lifecycle_status: 'dangling_pointer' },
    { old_superseded_by: 'mem_other_target', new_memory_id: 'mem_new' },
  ])('preserves existing apply restrictions after loading: %j', async (overrides) => {
    const page = createHarness(undefined, [{ ...CANDIDATE, ...overrides }]);
    await page.init();
    expect(page.detail.querySelectorAll('.sc-preview').map((el) => el.textContent)).toEqual([OLD_CONTENT, NEW_CONTENT]);
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(true);
  });

  it('keeps a late response from overwriting the newly selected candidate', async () => {
    const pending: Array<(response: MemoryResponse) => void> = [];
    const page = createHarness(async (id) => id.startsWith('mem_other')
      ? memoryResponse('다른 후보 전체 본문')
      : new Promise((resolve) => pending.push(resolve)), [
      CANDIDATE,
      { ...CANDIDATE, id: 'c2', old_memory_id: 'mem_other_old', new_memory_id: 'mem_other_new' },
    ]);
    await page.init();
    page.tbody.children[1]!.listeners.click![0]!();
    await flushPromises();
    pending.forEach((finish) => finish(memoryResponse('이전 후보 본문')));
    await flushPromises();
    expect(page.detail.querySelectorAll('.sc-preview').map((el) => el.textContent)).toEqual([
      '다른 후보 전체 본문', '다른 후보 전체 본문',
    ]);
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(false);
  });

  const judgedAgain = { ok: false, status: 409, json: async () => ({ code: 'judged_again' }) };
  const OTHER = { ...CANDIDATE, id: 'c-other', old_memory_id: 'mem_other_old', new_memory_id: 'mem_other_new' };
  it.each([
    { name: 'selects the new row of the same pair', after: [OTHER, { ...CANDIDATE, id: 'c-new' }], selected: 'c-new', message: '지금 판정을 확인' },
    { name: 'selects nothing when the pair left the list', after: [OTHER], selected: undefined, message: '목록에 없습니다' },
  ])('#1992: after judged_again the panel $name', async ({ after, selected, message }) => {
    const rows = [CANDIDATE];
    const page = createHarness(undefined, rows, judgedAgain);
    await page.init();
    rows.splice(0, rows.length, ...after);
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();

    const marked = page.tbody.children.filter((tr) => tr.classes.has('sc-row-selected')).map((tr) => tr.dataset.id);
    expect(marked).toEqual(selected ? [selected] : []);
    expect(page.detail.querySelector('.sc-btn-apply') !== null).toBe(Boolean(selected));
    expect(page.elements.get('sc-status-line')!.textContent).toContain(message);
  });

  it('#2201: 목록을 처음 읽거나 새로고침해도 사람이 고르기 전에는 아무 후보도 선택하지 않는다', async () => {
    const page = createHarness(undefined, [CANDIDATE, OTHER]);
    await page.load();
    page.elements.get('sc-refresh-btn')!.listeners.click![0]!();
    await flushPromises();
    expect(page.detail.textContent).toBe('목록에서 후보를 선택하세요.');
    expect(page.tbody.children.filter((tr) => tr.classes.has('sc-row-selected'))).toEqual([]);
  });

  const successes = [
    { action: '승인', button: '.sc-btn-apply', row: CANDIDATE },
    { action: '거절', button: '.sc-btn-dismiss', row: CANDIDATE },
    { action: '숨김 유지', button: '.sc-btn-keep', row: { ...CANDIDATE, lifecycle_status: 'applied', restore_review: true } },
    { action: '되돌리기', button: '.sc-btn-restore', row: { ...CANDIDATE, lifecycle_status: 'applied' } },
  ];
  // 처리한 행이 필터에서 빠지는 목록과, 남는 목록 두 가지
  it.each(successes.flatMap((s) => [{ ...s, stays: false }, { ...s, stays: true }]))(
    '#2201: $action 성공 뒤에는 아무 후보도 선택하지 않는다 (처리한 행이 남음: $stays)',
    async ({ button, row, stays }) => {
      const rows = [row, OTHER];
      const page = createHarness(undefined, rows);
      await page.init();
      if (!stays) rows.splice(0, 1);
      page.detail.querySelector(button)!.listeners.click![0]!();
      await flushPromises();

      expect(page.tbody.children).toHaveLength(stays ? 2 : 1);
      expect(page.tbody.children.filter((tr) => tr.classes.has('sc-row-selected'))).toEqual([]);
      expect(page.detail.querySelector('.sc-btn-apply')).toBeNull();
    },
  );

  it('#1994: judged_again 뒤 목록을 못 읽으면 불러오기 실패를 남긴다', async () => {
    const page = createHarness();
    await page.init();
    page.fetchMock
      .mockImplementationOnce(async () => judgedAgain)
      .mockImplementationOnce(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();

    expect(page.elements.get('sc-status-line')!.textContent).toContain('불러오지 못했습니다');
  });

  it('#1994: 낡은 행의 기각이 judged_again 이면 같은 쌍의 새 행을 고르고 처리하지 않았다고 알린다', async () => {
    const rows = [CANDIDATE];
    const page = createHarness(undefined, rows, judgedAgain);
    await page.init();
    rows.splice(0, rows.length, OTHER, { ...CANDIDATE, id: 'c-new' });
    page.detail.querySelector('.sc-btn-dismiss')!.listeners.click![0]!();
    await flushPromises();

    expect(page.tbody.children.filter((tr) => tr.classes.has('sc-row-selected')).map((tr) => tr.dataset.id)).toEqual(['c-new']);
    expect(page.elements.get('sc-status-line')!.textContent).toContain('처리하지 않았습니다');
  });

  it('#1645 I1: blocks apply for compatible verdict after bodies load', async () => {
    const page = createHarness(undefined, [{ ...CANDIDATE, verdict: 'compatible' }]);
    await page.init();
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(true);
    const hint = page.detail.descendants().find((el) => el.classes.has('sc-apply-hint'));
    expect(hint && !hint.classes.has('hidden')).toBe(true);
    expect(hint?.textContent).toContain('비승인');
  });

  it('#1645 I1: dangling restore sends expected_new_memory_id from old_superseded_by', async () => {
    const page = createHarness(undefined, [
      {
        ...CANDIDATE,
        lifecycle_status: 'dangling_pointer',
        old_superseded_by: 'mem_gone',
        new_memory_id: 'mem_list_new',
      },
    ]);
    await page.init();
    expect(page.detail.querySelector('.sc-btn-restore')!.disabled).toBe(false);
    expect(page.detail.querySelector('.sc-btn-dismiss')!.disabled).toBe(false);
    page.detail.querySelector('.sc-btn-restore')!.listeners.click![0]!();
    await flushPromises();
    expect(page.restoreBodies.some((b) => b.includes('"expected_new_memory_id":"mem_gone"'))).toBe(true);
    expect(page.restoreBodies.some((b) => b.includes('"reason":"거절 사유"'))).toBe(true);
  });

  it('#1647 I1: target_deleted keeps dismiss disabled until restore; hint names order', async () => {
    const page = createHarness(undefined, [{ ...CANDIDATE, lifecycle_status: 'target_deleted', old_superseded_by: 'mem_new' }]);
    await page.init();
    const hint = page.detail.descendants().find((el) => el.classes.has('sc-apply-hint'));
    expect(hint?.textContent).toContain('먼저 되돌린 뒤 거절하세요');
    expect(hint?.textContent).toContain('복구되기 전까지 서버에서 거절');
    expect(shared).toContain('먼저 되돌린 뒤 거절하세요');
    expect(page.detail.querySelector('.sc-btn-dismiss')!.disabled).toBe(true);
    expect(page.detail.querySelector('.sc-btn-restore')!.disabled).toBe(false);
  });

  it('#1647 I1: restored row enables dismiss after pointer cleared', async () => {
    const page = createHarness(undefined, [{ ...CANDIDATE, lifecycle_status: 'restored', old_superseded_by: null }]);
    await page.init();
    expect(page.detail.querySelector('.sc-btn-dismiss')!.disabled).toBe(false);
  });

  it('#1646: not_applied row with old_superseded_by pointing elsewhere blocks apply', async () => {
    const page = createHarness(undefined, [
      {
        ...CANDIDATE,
        lifecycle_status: 'not_applied',
        old_superseded_by: 'mem_live_target',
        new_memory_id: 'mem_other_new',
      },
    ]);
    await page.init();
    expect(page.detail.querySelector('.sc-btn-apply')!.disabled).toBe(true);
    const hint = page.detail.descendants().find((el) => el.classes.has('sc-apply-hint'));
    expect(hint?.textContent).toContain('이미 다른 대상');
  });

  it('#1983: partial 은 확인 창에서 동의한 때만 확인 값을 실어 승인한다', async () => {
    const page = createHarness(undefined, [{ ...CANDIDATE, verdict: 'partial', rationale: '[옛 기억에만 남는 사실 1개: 보존 기간] 일부' }]);
    const confirm = vi.fn(() => false);
    page.sandbox.confirm = confirm;
    await page.init();
    const applyBtn = page.detail.querySelector('.sc-btn-apply')!;
    expect(applyBtn.disabled).toBe(false);

    applyBtn.listeners.click![0]!();
    await flushPromises();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('보존 기간'));
    expect(page.applyBodies).toEqual([]);

    confirm.mockReturnValue(true);
    applyBtn.listeners.click![0]!();
    await flushPromises();
    expect(page.applyBodies.map((body) => JSON.parse(body))).toEqual([{ reason: 'dashboard', accept_lost_facts: true }]);
  });

  it('#1983: confirmed 승인은 확인 창 없이 확인 값도 보내지 않는다', async () => {
    const page = createHarness();
    await page.init();
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    expect(page.applyBodies.map((body) => JSON.parse(body))).toEqual([{ reason: 'dashboard' }]);
  });
});

describe('supersede candidates panel: request failures', () => {
  type Harness = ReturnType<typeof createHarness>;
  const brokenBody = async () => {
    throw new SyntaxError('Unexpected token <');
  };
  const failures: Array<{ failure: string; respond: () => Promise<MemoryResponse> }> = [
    { failure: 'network', respond: () => Promise.reject(new TypeError('Failed to fetch')) },
    { failure: '500', respond: async () => ({ ok: false, status: 500, json: brokenBody }) },
    { failure: '200 non-JSON', respond: async () => ({ ok: true, status: 200, json: brokenBody }) },
  ];
  const status = (page: Harness) => page.elements.get('sc-status-line')!.textContent;
  const click = async (page: Harness, id: string) => {
    page.elements.get(id)!.listeners.click![0]!();
    await flushPromises();
  };
  const reads = [
    { path: '새로고침', run: (page: Harness) => click(page, 'sc-refresh-btn') },
    { path: '필터', run: (page: Harness) => click(page, 'sc-filter-apply') },
    {
      path: '펼치기',
      run: async (page: Harness) => {
        page.section.listeners.toggle![0]!();
        await flushPromises();
      },
    },
    { path: '초기화', run: (page: Harness) => page.init() },
  ];

  it.each(reads.flatMap((read) => failures.map((f) => ({ ...read, ...f }))))(
    '$path: $failure 면 불러오기 실패와 다시 할 방법을 알린다',
    async ({ run, respond }) => {
      const page = createHarness();
      await page.init();
      page.fetchMock.mockImplementation(respond);
      await run(page);
      expect(status(page)).toContain('불러오지 못했습니다');
      expect(status(page)).toContain('「새로고침」');
    },
  );

  const writes = [
    { button: '.sc-btn-apply', row: CANDIDATE },
    { button: '.sc-btn-restore', row: { ...CANDIDATE, lifecycle_status: 'applied' } },
    { button: '.sc-btn-dismiss', row: CANDIDATE },
    { button: '.sc-btn-keep', row: { ...CANDIDATE, lifecycle_status: 'applied', restore_review: true } },
  ];

  it.each(writes.flatMap((write) => failures.map((f) => ({ ...write, ...f }))))(
    '$button: $failure 면 결과 미확인을 알리고, 다시 누를 때만 다시 보낸다',
    async ({ button, row, respond }) => {
      const page = createHarness(undefined, [row]);
      await page.init();
      page.fetchMock.mockClear();
      page.fetchMock.mockImplementation(respond);
      const press = async () => {
        page.detail.querySelector(button)!.listeners.click![0]!();
        await flushPromises();
      };

      await press();
      expect(status(page)).toContain('결과를 확인하지 못했습니다');
      expect(status(page)).toContain('「새로고침」');
      expect(page.fetchMock).toHaveBeenCalledTimes(1);

      await press();
      expect(page.fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('4xx 거절은 다시 누르라고 하지 않고 코드만 알린다', async () => {
    const page = createHarness(undefined, [CANDIDATE], {
      ok: false,
      status: 403,
      json: async () => ({ code: 'SUPERSEDE_APPLY_DISABLED' }),
    });
    await page.init();
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    expect(status(page)).toBe('요청 실패: SUPERSEDE_APPLY_DISABLED');
  });

  const other = { ...CANDIDATE, id: 'c2', old_memory_id: 'mem_other_old', new_memory_id: 'mem_other_new' };
  const serve = (page: Harness, rows: unknown[], write: () => Promise<MemoryResponse>) => {
    page.fetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (init?.body) return write();
      if (url.startsWith('/admin/memory/items/')) return memoryResponse(OLD_CONTENT);
      return { ok: true, status: 200, json: async () => ({ candidates: [...rows] }) };
    });
  };
  const pressDismiss = async (page: Harness) => {
    page.detail.querySelector('.sc-btn-dismiss')!.listeners.click![0]!();
    await flushPromises();
  };
  const selectedOldId = (page: Harness) => page.detail.querySelector('.sc-memory-id')?.textContent;

  it.each([
    { after: '그 쌍이 목록에서 빠졌으면 아무 행도 고르지 않는다', rows: [other], selected: undefined },
    { after: '그 쌍이 남아 있으면 순서가 밀려도 같은 쌍을 고른다', rows: [other, { ...CANDIDATE, id: 'c3' }], selected: 'mem_old' },
  ])('결과 미확인 뒤의 새로고침: $after', async ({ rows, selected }) => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    serve(page, rows, () => Promise.reject(new TypeError('Failed to fetch')));
    await pressDismiss(page);
    await click(page, 'sc-refresh-btn');
    expect(selectedOldId(page)).toBe(selected);
  });

  it('쓰기는 성공하고 목록 조회만 실패하면 처리했다고 알리고 낡은 버튼을 치운다', async () => {
    const page = createHarness();
    await page.init();
    page.fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
      if (init?.body) return { ok: true, status: 200, json: async () => ({}) };
      throw new TypeError('Failed to fetch');
    });
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    expect(status(page)).toContain('요청은 처리했지만');
    expect(status(page)).toContain('「새로고침」');
    expect(page.detail.querySelector('.sc-btn-apply')).toBeNull();
  });

  it('늦게 실패한 이전 목록 요청은 새 요청의 결과를 덮지 않는다', async () => {
    const page = createHarness();
    await page.init();
    let failFirst = (_error: Error) => {};
    page.fetchMock.mockImplementationOnce(() => new Promise<never>((_resolve, reject) => { failFirst = reject; }));
    await click(page, 'sc-refresh-btn');
    await click(page, 'sc-filter-apply');
    failFirst(new TypeError('Failed to fetch'));
    await flushPromises();
    expect(status(page)).toBe('총 1건');
  });

  it('judged_again 뒤 목록을 읽는 동안 다른 행을 눌러도 처리하려던 쌍을 고른다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    let finishList = () => {};
    serve(page, [CANDIDATE, other], async () => {
      page.fetchMock.mockImplementationOnce(() => new Promise((done) => {
        finishList = () => done({ ok: true, status: 200, json: async () => ({ candidates: [CANDIDATE, other] }) });
      }));
      return { ok: false, status: 409, json: async () => ({ code: 'judged_again' }) };
    });
    await pressDismiss(page);
    page.tbody.children[1]!.listeners.click![0]!();
    finishList();
    await flushPromises();
    expect(selectedOldId(page)).toBe('mem_old');
  });

  it('처리 뒤 목록을 못 읽었으면 표를 비우고, 새로고침은 확인하지 않은 다른 후보를 고르지 않는다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    page.fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
      if (init?.body) return { ok: true, status: 200, json: async () => ({}) };
      throw new TypeError('Failed to fetch');
    });
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    expect(page.tbody.children).toHaveLength(0);
    serve(page, [other], async () => ({ ok: true, status: 200, json: async () => ({}) }));
    await click(page, 'sc-refresh-btn');
    expect(selectedOldId(page)).toBeUndefined();
  });

  it('쓰기 전에 시작한 조회가 늦게 성공해도 결과 미확인 안내와 고정한 쌍을 지우지 않는다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    let finishOld = () => {};
    page.fetchMock.mockImplementationOnce(() => new Promise((done) => {
      finishOld = () => done({ ok: true, status: 200, json: async () => ({ candidates: [CANDIDATE, other] }) });
    }));
    await click(page, 'sc-refresh-btn');
    serve(page, [other], () => Promise.reject(new TypeError('Failed to fetch')));
    await pressDismiss(page);
    finishOld();
    await flushPromises();
    expect(status(page)).toContain('결과를 확인하지 못했습니다');
    await click(page, 'sc-refresh-btn');
    expect(selectedOldId(page)).toBeUndefined();
  });

  it('승인 뒤 재조회 중의 새로고침, 필터, 펼치기는 조회를 더 보내지 않고 처리 중이라고 알린다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    let finishList = () => {};
    serve(page, [other], async () => {
      page.fetchMock.mockImplementationOnce(() => new Promise((done) => {
        finishList = () => done({ ok: true, status: 200, json: async () => ({ candidates: [other] }) });
      }));
      return { ok: true, status: 200, json: async () => ({}) };
    });
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    page.fetchMock.mockClear();
    await click(page, 'sc-refresh-btn');
    await click(page, 'sc-filter-apply');
    page.section.listeners.toggle![0]!();
    await flushPromises();
    expect(page.fetchMock).not.toHaveBeenCalled();
    expect(status(page)).toContain('처리하는 중');
    finishList();
    await flushPromises();
    expect(status(page)).toContain('승인했습니다');
    expect(selectedOldId(page)).toBeUndefined();
  });

  it('결과 미확인 뒤 처리하려던 행을 다시 눌러도 새로고침은 다른 후보를 고르지 않는다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    serve(page, [other], () => Promise.reject(new TypeError('Failed to fetch')));
    await pressDismiss(page);
    page.tbody.children[0]!.listeners.click![0]!();
    await click(page, 'sc-refresh-btn');
    expect(selectedOldId(page)).toBeUndefined();
  });

  it('처리 중에 다른 행이나 버튼을 누르면 처리 중이라고 알리고 선택을 바꾸지 않는다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.init();
    serve(page, [CANDIDATE, other], () => new Promise<never>(() => {}));
    await pressDismiss(page);
    page.fetchMock.mockClear();
    page.tbody.children[1]!.listeners.click![0]!();
    expect(status(page)).toContain('처리하는 중');
    expect(selectedOldId(page)).toBe('mem_old');
    await pressDismiss(page);
    expect(status(page)).toContain('처리하는 중');
    expect(page.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { reload: 'ok', rows: ['mem_other_old'], message: '요청 실패: SUPERSEDE_APPLY_DISABLED' },
    { reload: 'fail', rows: [], message: '요청 실패: SUPERSEDE_APPLY_DISABLED 목록도 불러오지 못했어요.' },
  ])('#2201: 필터 조회 중에 누른 쓰기가 실패하면 새 필터로 다시 읽는다 ($reload)', async ({ reload, rows, message }) => {
    const page = createHarness(undefined, [CANDIDATE]);
    await page.init();
    page.fetchMock.mockImplementationOnce(() => new Promise<never>(() => {}));
    page.elements.get('sc-filter-project')!.value = 'other';
    await click(page, 'sc-filter-apply');
    const listUrls: string[] = [];
    page.fetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (init?.body) return { ok: false, status: 403, json: async () => ({ code: 'SUPERSEDE_APPLY_DISABLED' }) };
      listUrls.push(url);
      if (reload === 'fail') throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ candidates: [other] }) };
    });
    await pressDismiss(page);

    expect(listUrls[0]).toContain('project_id=other');
    expect(page.tbody.children.map((tr) => tr.dataset.id)).toEqual(rows.length ? ['c2'] : []);
    expect(status(page)).toContain(message);
    expect(page.detail.querySelector('.sc-btn-apply')).toBeNull();
  });

  it('#2201: 목록을 못 읽어 비운 뒤 새로고침해도 앞서 고른 후보를 다시 열지 않는다', async () => {
    const page = createHarness(undefined, [CANDIDATE]);
    await page.init();
    page.fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
      if (init?.body) return { ok: false, status: 409, json: async () => ({ code: 'judged_again' }) };
      throw new TypeError('Failed to fetch');
    });
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    expect(page.tbody.children.map((tr) => tr.dataset.id)).toEqual([]);
    page.fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ candidates: [CANDIDATE] }) }));
    await click(page, 'sc-refresh-btn');
    expect(page.tbody.children.map((tr) => tr.dataset.id)).toEqual([CANDIDATE.id]);
    expect(page.detail.querySelector('.sc-btn-apply')).toBeNull();
  });

  it('#2201: 옛 기억이 같은 두 후보의 버튼 이름은 새 글로 갈린다', async () => {
    const twin = { ...CANDIDATE, id: 'twin', new_memory_id: 'mem_twin', new_content_preview: '다른 새 글' };
    const page = createHarness(undefined, [CANDIDATE, twin]);
    await page.load();
    const names = page.tbody.children.map((tr) => tr.querySelector('.sc-row-button')!.attributes['aria-label']);
    expect(new Set(names).size).toBe(2);
  });

  it('#2201: 첫 칸 버튼의 click(Enter, Space 는 브라우저가 click 으로 바꾼다)은 행을 고르고 초점을 그 버튼에 남긴다', async () => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.load();
    const button = page.tbody.children[1]!.querySelector('.sc-row-button')!;
    expect(button).not.toBeNull();
    expect(button.attributes['aria-pressed']).toBe('false');
    expect(button.attributes['aria-label']).toContain('후보 선택: ');
    page.tbody.children[1]!.listeners.click![0]!({ target: button });
    await flushPromises();
    expect(selectedOldId(page)).toBe('mem_other_old');
    const selectedRow = page.tbody.children[1]!;
    expect(selectedRow.classes.has('sc-row-selected')).toBe(true);
    const selectedButton = selectedRow.querySelector('.sc-row-button')!;
    expect(selectedButton.focused).toBe(true);
    expect(selectedButton.attributes['aria-pressed']).toBe('true');
    expect(page.tbody.children[0]!.querySelector('.sc-row-button')!.attributes['aria-pressed']).toBe('false');
  });

  it.each(['Enter', ' '])('#2201: 키보드 %j 길게 누름의 반복은 무시하고 기본 동작만 막는다', async (key) => {
    const page = createHarness(undefined, [CANDIDATE, other]);
    await page.load();
    const preventDefault = vi.fn();
    page.tbody.children[0]!.listeners.keydown![0]!({ key, repeat: true, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    const allow = vi.fn();
    page.tbody.children[0]!.listeners.keydown![0]!({ key, repeat: false, preventDefault: allow });
    expect(allow).not.toHaveBeenCalled();
  });

  it.each([
    { button: '.sc-btn-dismiss', row: CANDIDATE },
    { button: '.sc-btn-keep', row: { ...CANDIDATE, lifecycle_status: 'applied', restore_review: true } },
    { button: '.sc-btn-restore', row: { ...CANDIDATE, lifecycle_status: 'applied' } },
  ])('#2201: $button 성공은 처리했다고 알린다', async ({ button, row }) => {
    const page = createHarness(undefined, [row]);
    await page.init();
    page.detail.querySelector(button)!.listeners.click![0]!();
    await flushPromises();
    expect(status(page)).toContain('처리했어요');
  });

  it.each([
    { action: '승인', button: '.sc-btn-apply', row: CANDIDATE },
    { action: '거절', button: '.sc-btn-dismiss', row: CANDIDATE },
    { action: '되돌리기', button: '.sc-btn-restore', row: { ...CANDIDATE, lifecycle_status: 'applied' } },
  ])('#2201: 후보가 하나뿐인 목록에서 $action 성공 뒤에는 다음 후보를 안내하지 않는다', async ({ button, row }) => {
    const rows = [row];
    const page = createHarness(undefined, rows);
    await page.init();
    rows.splice(0, rows.length);
    page.detail.querySelector(button)!.listeners.click![0]!();
    await flushPromises();
    expect(status(page)).toContain('표시할 후보가 없어요');
    expect(status(page)).not.toContain('다음 후보');
  });

  it('쓰기 성공 뒤 응답 본문을 못 기다리면 응답이 없어 기다리기를 멈췄다고 알린다', async () => {
    const page = createHarness(undefined, [CANDIDATE]);
    await page.init();
    page.fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: () => Promise.reject(new DOMException('aborted', 'AbortError')),
    }));
    page.detail.querySelector('.sc-btn-apply')!.listeners.click![0]!();
    await flushPromises();
    expect(status(page)).toContain('응답이 없어 기다리기를 멈췄어요');
  });

  it.each([
    { button: '.sc-btn-apply', row: CANDIDATE },
    { button: '.sc-btn-restore', row: { ...CANDIDATE, lifecycle_status: 'applied' } },
  ])('#2201: $button 성공 뒤 목록이 400 이면 필터를 고치라고 알린다', async ({ button, row }) => {
    const page = createHarness(undefined, [row]);
    await page.init();
    page.fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) =>
      init?.body ? { ok: true, status: 200, json: async () => ({}) } : { ok: false, status: 400, json: async () => ({}) },
    );
    page.detail.querySelector(button)!.listeners.click![0]!();
    await flushPromises();
    expect(status(page)).toContain('요청은 처리했어요');
    expect(status(page)).toContain('필터를 고친 뒤');
    expect(status(page)).not.toContain('새로고침');
  });

  it('#2201: 목록 조회가 400 이면 새로고침이 아니라 필터를 고치라고 알린다', async () => {
    const page = createHarness();
    await page.init();
    page.fetchMock.mockImplementation(async () => ({ ok: false, status: 400, json: async () => ({ error: 'Invalid project_id query' }) }));
    await click(page, 'sc-filter-apply');
    expect(status(page)).toContain('필터를 고친 뒤');
    expect(status(page)).not.toContain('잠시 뒤');
  });

  describe('#2201: 응답이 오지 않는 요청', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** 실제 mementoAdminFetch 를 올린다. 응답 없는 fetch 는 signal 이 끊을 때만 끝난다. */
    const withRealFetch = async () => {
      const page = createHarness(undefined, [CANDIDATE]);
      await page.init();
      vi.useFakeTimers();
      const sandbox = page.sandbox;
      let session = Promise.resolve();
      const signals: AbortSignal[] = [];
      const hang = (_url: string, init: { signal: AbortSignal }) => {
        signals.push(init.signal);
        return new Promise<never>((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        });
      };
      sandbox.fetch = vi.fn(hang);
      sandbox.AbortSignal = {
        timeout: (ms: number) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
          return controller.signal;
        },
      };
      const login = () => {
        let done = () => {};
        session = new Promise<void>((resolve) => { done = resolve; });
        return done;
      };
      sandbox.__MEMENTO_DASHBOARD_AUTH__ = { waitForSession: () => session, handleUnauthorized: vi.fn() };
      vm.runInContext(adminFetch, sandbox as vm.Context);
      return { page, sandbox, signals, login };
    };

    it('쓰기가 30초 안에 답이 없으면 잠금을 풀고 서버에서는 처리됐을 수 있다고 알린다', async () => {
      const { page } = await withRealFetch();
      await pressDismiss(page);
      await vi.advanceTimersByTimeAsync(29_999);
      page.elements.get('sc-refresh-btn')!.listeners.click![0]!();
      expect(status(page)).toContain('처리하는 중');
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(status(page)).toContain('서버에서는 처리됐을 수 있어요');
      page.elements.get('sc-refresh-btn')!.listeners.click![0]!();
      expect(status(page)).toBe('불러오는 중…');
    });

    it('로그인을 기다리는 시간은 제한에 넣지 않고, 401 뒤 다시 보낼 때는 새로 잰다', async () => {
      const { page, sandbox, signals, login } = await withRealFetch();
      let finishLogin = login();
      await pressDismiss(page);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(signals).toHaveLength(0);

      (sandbox.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        finishLogin = login();
        return { ok: false, status: 401, json: async () => ({}) };
      });
      finishLogin();
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(signals).toHaveLength(0);
      finishLogin();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
      expect(sandbox.fetch).toHaveBeenLastCalledWith(expect.stringContaining('/dismiss'), expect.anything());
      await vi.advanceTimersByTimeAsync(1);
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    });
  });
});
