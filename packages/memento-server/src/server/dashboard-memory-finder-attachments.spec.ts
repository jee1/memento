/** 기억 찾기 상세의 첨부 줄 (#1937 spec 10.7). node:vm 하네스 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const panelJs = read('static/js/memory-finder-panel.js');

class FakeEl {
  children: FakeEl[] = [];
  className = '';
  hidden = false;
  href = '';
  attributes: Record<string, string> = {};
  private ownText = '';
  constructor(readonly tag = 'div') {}
  classList = { toggle: (_name: string, force: boolean) => { this.hidden = force; } };
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join('|');
  }
  set textContent(text: string) {
    this.ownText = text;
    this.children = [];
  }
  appendChild(child: FakeEl): FakeEl {
    this.children.push(child);
    return child;
  }
  links(): FakeEl[] {
    return this.children.flatMap((child) => (child.tag === 'a' ? [child] : child.links()));
  }
}

function harness() {
  const elements = new Map<string, FakeEl>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeEl());
    return elements.get(id)!;
  };
  const answers: Array<{ status: number; memory?: object }> = [];
  const window: Record<string, unknown> = {
    document: { getElementById: el, createElement: (tag: string) => new FakeEl(tag) },
    mementoAdminFetch: vi.fn(async () => {
      const { status, memory } = answers.shift()!;
      return { ok: status < 400, status, json: async () => ({ memory }) };
    }),
  };
  vm.runInNewContext(panelJs, { window, URLSearchParams });
  const finder = window.__MEMENTO_MEMORY_FINDER__ as { open: (id: string) => Promise<void> };
  const open = (memory: object | null) => {
    answers.push(memory ? { status: 200, memory } : { status: 404 });
    return finder.open('mem_1');
  };
  return { el, open };
}

const memory = { id: 'mem_1', type: 'episodic', content: '본문' };
const stored = { index: 1, kind: 'image', path: 'trip/<b>.png', copy: { state: 'stored', download: '/admin/attachments/11111111-1111-4111-8111-111111111111' } };

describe('기억 찾기 상세의 첨부', () => {
  it('화면 마크업에 처음에는 숨긴 첨부 자리가 있다', () => {
    expect(read('static/dashboard.html')).toContain(
      '<div id="mf-d-attachments-row" class="hidden"><dt>첨부</dt><dd><ul id="mf-d-attachments" class="memory-finder-attachments"></ul></dd></div>',
    );
  });

  it('보관한 복사본은 파일 이름과 내려받기 링크를 보인다', async () => {
    const { el, open } = harness();
    await open({ ...memory, attachments: [stored] });
    const list = el('mf-d-attachments');
    expect(el('mf-d-attachments-row').hidden).toBe(false);
    expect(list.textContent).toContain('trip/<b>.png');
    const [link] = list.links();
    expect(link!.textContent).toBe('복사본 내려받기');
    expect(link!.href).toBe(stored.copy.download);
    // 같은 이름의 링크가 여럿이면 화면 낭독기로는 어느 파일인지 알 수 없다
    expect(link!.attributes).toMatchObject({ download: '', 'aria-label': '복사본 내려받기: trip/<b>.png' });
  });

  it.each([
    ['missing', '복사본이 지워졌거나 이 서버에 없어요.'],
    ['not_stored', '복사본을 보관하지 않았어요.'],
  ])('%s 는 링크 없이 뜻을 보인다', async (state, message) => {
    const { el, open } = harness();
    await open({ ...memory, attachments: [{ index: 1, kind: 'pdf', path: 'a.pdf', copy: { state } }] });
    expect(el('mf-d-attachments').textContent).toContain(message);
    expect(el('mf-d-attachments').links()).toHaveLength(0);
  });

  it('상태를 모르는 첨부도 파일 이름을 남기고 확인하지 못했다고 보인다', async () => {
    const { el, open } = harness();
    await open({ ...memory, attachments: [{ index: 1, kind: 'image', path: 'a.png' }, { ...stored, index: 2 }] });
    const list = el('mf-d-attachments');
    expect(el('mf-d-attachments-row').hidden).toBe(false);
    expect(list.children.map((row) => row.textContent)).toEqual(['a.png|복사본을 확인하지 못했어요.', 'trip/<b>.png|복사본 내려받기']);
  });

  it('첨부가 없는 기억을 열면 앞 기억의 줄을 지우고 자리를 숨긴다', async () => {
    const { el, open } = harness();
    await open({ ...memory, attachments: [stored] });
    await open(memory);
    expect(el('mf-d-attachments').textContent).toBe('');
    expect(el('mf-d-attachments-row').hidden).toBe(true);
  });

  it('다른 자리를 가리키는 주소로는 링크를 만들지 않는다', async () => {
    const { el, open } = harness();
    for (const download of ['javascript:alert(1)', '//example.com/admin/attachments/x', undefined]) {
      await open({ ...memory, attachments: [{ ...stored, copy: { state: 'stored', download } }] });
      expect(el('mf-d-attachments').links()).toHaveLength(0);
    }
  });
});
