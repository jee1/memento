/**
 * 검토 대기열의 「삭제된 기억」 구역 (#2007). node:vm 하네스.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const dashboardHtml = read('static/dashboard.html');
const panelJs = read('static/js/deleted-memories-panel.js');

class FakeEl {
  children: FakeEl[] = [];
  listeners: Record<string, () => unknown> = {};
  className = '';
  disabled = false;
  open = false;
  type = '';
  hidden = false;
  title = '';
  attributes: Record<string, string> = {};
  private ownText = '';
  constructor(private readonly doc: { activeElement: FakeEl | null } = { activeElement: null }) {}
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  focus(): void {
    this.doc.activeElement = this;
  }
  classList = { toggle: (_name: string, force: boolean) => { this.hidden = force; } };
  get textContent(): string {
    return this.ownText + this.children.map(child => child.textContent).join('|');
  }
  set textContent(text: string) {
    this.ownText = text;
    this.children = [];
  }
  appendChild(child: FakeEl): FakeEl {
    this.children.push(child);
    return child;
  }
  addEventListener(name: string, listener: () => unknown): void {
    this.listeners[name] = listener;
  }
  buttons(): FakeEl[] {
    return this.children.flatMap(child => (child.type === 'button' ? [child] : child.buttons()));
  }
}

const item = {
  id: 'mem_1',
  type: 'semantic',
  deleted_at: '2026-12-01 00:00:00',
  grace_expires_at: new Date(Date.now() + 3 * 86_400_000 - 60_000).toISOString(),
  content_preview: '지워진 기억 본문',
  delete_policy: 'forgetting-policy-default',
  hidden_by_supersede: false,
};

function harness(respond: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const elements = new Map<string, FakeEl>();
  const body = new FakeEl();
  const doc = { activeElement: body as FakeEl | null, body };
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeEl(doc));
    return elements.get(id)!;
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const { status, body } = respond(url, init);
    return { ok: status < 400, status, json: async () => body };
  });
  const window: Record<string, unknown> = { mementoAdminFetch: fetch };
  vm.runInNewContext(panelJs, {
    window,
    document: Object.assign(doc, { getElementById: el, createElement: () => new FakeEl(doc) }),
    Date,
    Math,
    Number,
    encodeURIComponent,
  });
  (window.initDeletedMemoriesPanel as () => void)();
  const openSection = async () => {
    el('rc-deleted-section').open = true;
    await el('rc-deleted-section').listeners.toggle!();
  };
  return { el, fetch, openSection, doc };
}

const listBody = (items: unknown[]) => ({ status: 200, body: { total: items.length, items } });

describe('삭제된 기억 구역', () => {
  it('화면 마크업과 스크립트를 갖는다', () => {
    expect(dashboardHtml).toContain('id="rc-deleted-section"');
    expect(dashboardHtml).toContain('/static/js/deleted-memories-panel.js');
  });

  it('펼치면 목록을 불러와 유형, 삭제 이유, 남은 날을 한국어로 보여 준다', async () => {
    const { el, openSection } = harness(() => listBody([item]));

    await openSection();

    const row = el('dm-table-body').textContent;
    expect(row).toContain('의미');
    expect(row).toContain('지워진 기억 본문');
    expect(row).toContain('자동 망각');
    expect(row).toContain('3일');
    expect(el('dm-total').textContent).toBe('전체 1건');
  });

  it('영구 삭제 대상이 아니면 「지우지 않음」, 이유 기록이 없으면 「기록 없음」', async () => {
    const { el, openSection } = harness(() => listBody([{ ...item, grace_expires_at: null, delete_policy: null }]));

    await openSection();

    expect(el('dm-table-body').textContent).toContain('지우지 않음');
    expect(el('dm-table-body').textContent).toContain('기록 없음');
  });

  it.each([
    [200, { ok: true, hidden_by_supersede: false }, '되살렸습니다.'],
    [200, { ok: true, hidden_by_supersede: true }, '검색에는 나오지 않습니다'],
    [200, { ok: true, hidden_by_supersede: false, copy_missing: true }, '되살렸습니다. 복사본은 지워졌거나 이 서버에 없어요.'],
    [200, { ok: true, hidden_by_supersede: true, copy_missing: true }, '검색에는 나오지 않습니다. 복사본은 지워졌거나 이 서버에 없어요.'],
    [410, { code: 'purged' }, '영구 삭제되어 되살릴 수 없습니다.'],
    [429, {}, 'HTTP 429'],
  ])('되살리기 응답 %i 의 문구를 보여 주고 목록을 다시 읽는다', async (status, body, message) => {
    let listed = 0;
    const { el, fetch, openSection } = harness((_url, init) => {
      if (init?.method === 'POST') return { status, body };
      listed += 1;
      return listBody(listed === 1 ? [item] : []);
    });
    await openSection();

    await el('dm-table-body').buttons()[0]!.listeners.click!();

    expect(fetch.mock.calls[1]![0]).toBe('/admin/forgetting/soft-deleted/mem_1/undelete');
    expect(el('dm-status-line').textContent).toContain(message);
    expect(listed).toBe(2);
    expect(el('dm-empty').hidden).toBe(false);
  });

  it('작업 기억의 만료와 색인 실패를 되살린 뒤 알려 준다', async () => {
    const { el, openSection } = harness((_url, init) => (init?.method === 'POST'
      ? { status: 200, body: { expires_by_age: true, reindex: { stored: 0, failed: 1 } } }
      : listBody([item])));
    await openSection();

    await el('dm-table-body').buttons()[0]!.listeners.click!();

    expect(el('dm-status-line').textContent).toContain('다시 삭제됩니다');
    expect(el('dm-status-line').textContent).toContain('색인은 만들지 못해');
  });

  it('다음 쪽을 빠르게 두 번 눌러도 한 쪽만 가고, 실패한 쪽은 넘어가지 않는다', async () => {
    let fail = false;
    const { el, fetch, openSection } = harness(() => (fail
      ? { status: 429, body: {} }
      : { status: 200, body: { total: 150, items: [item] } }));
    await openSection();
    const next = el('dm-next-btn').listeners.click!;

    await Promise.all([next(), next()]);
    expect(fetch.mock.calls.slice(1).map(call => call[0])).toEqual([
      '/admin/forgetting/soft-deleted?limit=50&offset=50',
      '/admin/forgetting/soft-deleted?limit=50&offset=50',
    ]);

    fail = true;
    await next();
    fail = false;
    await next();
    expect(fetch.mock.calls.at(-1)![0]).toBe('/admin/forgetting/soft-deleted?limit=50&offset=100');
    expect(el('dm-status-line').textContent).toBe('');
  });

  const second = { ...item, id: 'mem_2', content_preview: '둘째 기억' };
  const restored = { status: 200, body: { ok: true } };

  it('되살린 뒤 초점은 다시 그린 표의 같은 자리 버튼으로 간다', async () => {
    let listed = 0;
    const { el, openSection, doc } = harness((_url, init) => {
      if (init?.method === 'POST') return restored;
      listed += 1;
      return listBody(listed === 1 ? [item, second] : [second]);
    });
    await openSection();
    const clicked = el('dm-table-body').buttons()[0]!;
    clicked.focus();

    await clicked.listeners.click!();

    const next = el('dm-table-body').buttons()[0]!;
    expect(next).not.toBe(clicked);
    expect(doc.activeElement).toBe(next);
  });

  it('같은 자리에 행이 없으면 초점은 상태 줄로 간다', async () => {
    let listed = 0;
    const { el, openSection, doc } = harness((_url, init) => {
      if (init?.method === 'POST') return restored;
      listed += 1;
      return listBody(listed === 1 ? [item] : []);
    });
    await openSection();

    await el('dm-table-body').buttons()[0]!.listeners.click!();

    expect(doc.activeElement).toBe(el('dm-status-line'));
    expect(dashboardHtml).toMatch(/id="dm-status-line"[^>]*tabindex="-1"/);
  });

  it('기다리는 동안 다른 곳으로 옮긴 초점은 그대로 둔다', async () => {
    const { el, openSection, doc } = harness((_url, init) => (init?.method === 'POST' ? restored : listBody([item])));
    await openSection();

    const pending = el('dm-table-body').buttons()[0]!.listeners.click!();
    el('dm-refresh-btn').focus();
    await pending;

    expect(doc.activeElement).toBe(el('dm-refresh-btn'));
  });

  it('되살린 뒤 목록을 못 읽어도 되살린 결과 문구가 남는다', async () => {
    let listed = 0;
    const { el, openSection, doc } = harness((_url, init) => {
      if (init?.method === 'POST') return { status: 200, body: { hidden_by_supersede: true } };
      listed += 1;
      return listed === 1 ? listBody([item]) : { status: 500, body: {} };
    });
    await openSection();

    await el('dm-table-body').buttons()[0]!.listeners.click!();

    expect(el('dm-status-line').textContent).toContain('검색에는 나오지 않습니다');
    expect(el('dm-status-line').textContent).toContain('불러오지 못했습니다');
    expect(doc.activeElement).toBe(el('dm-status-line'));
  });

  it('버튼 이름에 내용 앞부분이 들어가고, 내용 칸은 말줄임과 title 을 갖는다', async () => {
    const long = { ...item, content_preview: '첫 줄\n둘째 줄 ' + 'x'.repeat(80) };
    const { el, openSection } = harness(() => listBody([long]));

    await openSection();

    const label = el('dm-table-body').buttons()[0]!.attributes['aria-label']!;
    expect(label.startsWith('되살리기: 첫 줄 둘째 줄 x')).toBe(true);
    expect(label.length).toBeLessThanOrEqual(50);
    const content = el('dm-table-body').children[0]!.children[2]!;
    expect(content.className).toBe('sc-cell-preview');
    expect(content.title).toBe(long.content_preview);
  });

  it('목록이 비면 표를 숨기고, 있으면 보인다', async () => {
    let items: unknown[] = [];
    const { el, openSection } = harness(() => listBody(items));

    await openSection();
    expect(el('dm-table-wrap').hidden).toBe(true);

    items = [item];
    await el('dm-refresh-btn').listeners.click!();
    expect(el('dm-table-wrap').hidden).toBe(false);
    expect(dashboardHtml).toContain('id="dm-table-wrap"');
  });

  it('되살리는 동안에는 다른 행의 되살리기를 막는다', async () => {
    const { el, openSection } = harness((_url, init) => (init?.method === 'POST' ? restored : listBody([item, second])));
    await openSection();
    const [first, other] = el('dm-table-body').buttons();

    const pending = first!.listeners.click!();
    expect(other!.disabled).toBe(true);
    await pending;
  });

  it('되살리기와 목록이 함께 실패하면 두 버튼을 다시 누를 수 있다', async () => {
    let listed = 0;
    const { el, openSection, doc } = harness((_url, init) => {
      if (init?.method === 'POST') return { status: 429, body: {} };
      listed += 1;
      return listed === 1 ? listBody([item, second]) : { status: 429, body: {} };
    });
    await openSection();
    const [first, other] = el('dm-table-body').buttons();

    await first!.listeners.click!();

    expect(first!.disabled).toBe(false);
    expect(other!.disabled).toBe(false);
    expect(doc.activeElement).toBe(first);
  });

  it('보던 쪽이 비면 남은 마지막 쪽으로 바로 간다', async () => {
    let shrunk = false;
    const { el, fetch, openSection } = harness((url) => {
      const offset = Number(new URL(url, 'http://x').searchParams.get('offset'));
      if (!shrunk) return { status: 200, body: { total: 300, items: [item] } };
      return { status: 200, body: { total: 10, items: offset < 10 ? [item] : [] } };
    });
    await openSection();
    for (let page = 0; page < 4; page += 1) await el('dm-next-btn').listeners.click!();
    shrunk = true;
    fetch.mockClear();

    await el('dm-refresh-btn').listeners.click!();

    expect(fetch.mock.calls.map(call => call[0])).toEqual([
      '/admin/forgetting/soft-deleted?limit=50&offset=200',
      '/admin/forgetting/soft-deleted?limit=50&offset=0',
    ]);
  });
});
