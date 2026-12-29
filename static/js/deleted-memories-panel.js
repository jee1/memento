/**
 * 검토 대기열의 「삭제된 기억」 구역 (#2007): 소프트 삭제 목록과 한 건 되살리기.
 * 구역을 펼칠 때와 버튼을 누를 때만 불러온다.
 */
(function (global) {
  'use strict';

  const LIST_URL = '/admin/forgetting/soft-deleted';
  const PAGE_SIZE = 50;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const LABEL_PREVIEW_LENGTH = 40;
  const TYPE_LABEL = { working: '작업', episodic: '일화', semantic: '의미', procedural: '절차' };
  const POLICY_LABEL = {
    'forgetting-policy-default': '자동 망각',
    'manual-forget': '수동 삭제',
    'introspection-heal': '자가 점검 정리',
    'project-cleanup': '프로젝트 정리',
  };
  const UNDELETE_ERROR = {
    not_deleted: '이미 살아 있는 기억입니다.',
    purged: '영구 삭제되어 되살릴 수 없습니다.',
    not_found: '기억을 찾을 수 없습니다.',
  };

  const state = { wired: false, offset: 0, total: 0, seq: 0, buttons: [] };

  function $(id) {
    return document.getElementById(id);
  }

  function reasonLabel(policy) {
    if (!policy) {
      return '기록 없음';
    }
    return POLICY_LABEL[policy] || '기타';
  }

  function remainingLabel(expiresAt) {
    if (!expiresAt) {
      return '지우지 않음';
    }
    const left = Date.parse(expiresAt) - Date.now();
    return left > 0 ? Math.ceil(left / DAY_MS) + '일' : '다음 정리 때 삭제';
  }

  function formatTime(value) {
    if (!value) {
      return '기록 없음';
    }
    // SQLite 의 CURRENT_TIMESTAMP 꼴(시간대 없음)은 UTC 다
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(' ', 'T') + 'Z';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  }

  function setStatus(text) {
    $('dm-status-line').textContent = text;
  }

  function cell(tr, text, className) {
    const td = document.createElement('td');
    td.textContent = text;
    if (className) {
      td.className = className;
    }
    tr.appendChild(td);
    return td;
  }

  function renderRows(items) {
    const body = $('dm-table-body');
    body.textContent = '';
    state.buttons = [];
    items.forEach(function (item) {
      const tr = document.createElement('tr');
      cell(tr, formatTime(item.deleted_at));
      cell(tr, TYPE_LABEL[item.type] || '기타');
      const preview = item.content_preview || '';
      const content = cell(tr, preview, 'sc-cell-preview');
      content.title = preview;
      cell(tr, reasonLabel(item.delete_policy));
      cell(tr, remainingLabel(item.grace_expires_at));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'm-button m-button--secondary';
      button.textContent = '되살리기';
      // 버튼 이름이 모두 같으면 화면 낭독기로는 어느 기억인지 알 수 없다
      const head = preview.replace(/\s+/g, ' ').trim().slice(0, LABEL_PREVIEW_LENGTH);
      button.setAttribute('aria-label', '되살리기: ' + (head || item.id));
      state.buttons.push(button);
      button.addEventListener('click', function () {
        return undelete(item.id, button);
      });
      cell(tr, '').appendChild(button);
      body.appendChild(tr);
    });
  }

  function renderPager(count) {
    $('dm-total').textContent = '전체 ' + state.total + '건';
    $('dm-prev-btn').disabled = state.offset === 0;
    $('dm-next-btn').disabled = state.offset + count >= state.total;
  }

  // 쪽 번호는 그 쪽을 받은 뒤에 바꾼다. 늦게 온 앞 요청의 응답은 버리고 false 를 돌려준다.
  // note 는 불러오기에 실패해도 상태 줄에 남길 앞 문구다(되살린 결과).
  async function load(offset, note) {
    const seq = (state.seq += 1);
    try {
      const response = await global.mementoAdminFetch(LIST_URL + '?limit=' + PAGE_SIZE + '&offset=' + offset);
      if (!response.ok) {
        throw new Error('HTTP ' + response.status);
      }
      const data = await response.json();
      if (seq !== state.seq) {
        return false;
      }
      // 마지막 쪽의 마지막 행을 되살리면 그 쪽은 비므로 앞 쪽으로 간다
      if (data.items.length === 0 && offset > 0) {
        const lastPage = Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1) * PAGE_SIZE;
        return load(Math.min(offset - PAGE_SIZE, lastPage), note);
      }
      state.offset = offset;
      state.total = data.total;
      renderRows(data.items);
      renderPager(data.items.length);
      $('dm-empty').classList.toggle('hidden', data.total !== 0);
      $('dm-table-wrap').classList.toggle('hidden', data.total === 0);
    } catch (error) {
      if (seq !== state.seq) {
        return false;
      }
      const failure = '삭제된 기억 목록을 불러오지 못했습니다. (' + error.message + ')';
      setStatus(note ? note + ' ' + failure : failure);
    }
    return true;
  }

  function browse(offset) {
    setStatus('');
    return load(offset);
  }

  function restoredMessage(data) {
    const message = searchableMessage(data);
    return data.copy_missing ? message + ' 복사본은 지워졌거나 이 서버에 없어요.' : message;
  }

  function searchableMessage(data) {
    if (data.hidden_by_supersede) {
      return '되살렸지만 더 새 기억이 대신하고 있어 검색에는 나오지 않습니다.';
    }
    const notes = ['되살렸습니다.'];
    if (data.expires_by_age) {
      notes.push('작업 기억은 만든 시각으로 만료되므로, 기한이 지났으면 다음 정리 때 다시 삭제됩니다.');
    }
    if (data.reindex === null || (data.reindex && data.reindex.failed > 0)) {
      notes.push('의미 검색용 색인은 만들지 못해 낱말 검색에만 나올 수 있습니다.');
    }
    return notes.join(' ');
  }

  // 표를 다시 그리면 누른 버튼이 사라져 초점이 문서 처음으로 떨어진다
  function restoreFocus(index, clicked) {
    const active = document.activeElement;
    if (active && active !== document.body && active !== clicked) {
      return;
    }
    const next = state.buttons[index];
    (next && !next.disabled ? next : $('dm-status-line')).focus();
  }

  async function undelete(memoryId, button) {
    const index = state.buttons.indexOf(button);
    let message;
    let restored = false;
    // 상태 줄은 하나라서, 겹쳐 되살리면 앞 건의 결과가 지워진다
    state.buttons.forEach(function (other) {
      other.disabled = true;
    });
    try {
      const response = await global.mementoAdminFetch(
        LIST_URL + '/' + encodeURIComponent(memoryId) + '/undelete',
        { method: 'POST' },
      );
      const data = await response.json().catch(function () {
        return {};
      });
      restored = response.ok;
      message = response.ok
        ? restoredMessage(data)
        : UNDELETE_ERROR[data.code] || '되살리지 못했습니다. (HTTP ' + response.status + ')';
    } catch (error) {
      message = '되살리지 못했습니다. (' + error.message + ')';
    }
    setStatus(message);
    const settled = await load(state.offset, message);
    // 목록을 못 읽어 옛 표가 남으면, 이미 되살린 행 말고는 다시 누를 수 있어야 한다
    state.buttons.forEach(function (other) {
      other.disabled = restored && other === button;
    });
    if (settled) {
      restoreFocus(index, button);
    }
  }

  function initDeletedMemoriesPanel() {
    const section = $('rc-deleted-section');
    if (!section || state.wired) {
      return;
    }
    state.wired = true;
    section.addEventListener('toggle', function () {
      return section.open ? browse(state.offset) : undefined;
    });
    $('dm-refresh-btn').addEventListener('click', function () {
      return browse(state.offset);
    });
    $('dm-prev-btn').addEventListener('click', function () {
      return browse(Math.max(0, state.offset - PAGE_SIZE));
    });
    $('dm-next-btn').addEventListener('click', function () {
      return browse(state.offset + PAGE_SIZE);
    });
  }

  global.initDeletedMemoriesPanel = initDeletedMemoriesPanel;
})(typeof window !== 'undefined' ? window : globalThis);
