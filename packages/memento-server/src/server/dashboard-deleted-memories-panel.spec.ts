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
  private ownText = '';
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
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeEl());
    return elements.get(id)!;
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const { status, body } = respond(url, init);
    return { ok: status < 400, status, json: async () => body };
  });
  const window: Record<string, unknown> = { mementoAdminFetch: fetch };
  vm.runInNewContext(panelJs, {
    window,
    document: { getElementById: el, createElement: () => new FakeEl() },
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
  return { el, fetch, openSection };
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
});
