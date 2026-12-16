/**
 * Review candidates panel — list render and load (#252–#254, #546).
 */
(function (global) {
  'use strict';

  const ns = global.__MEMENTO_REVIEW_CANDIDATES_PANEL__;
  if (!ns) {
    return;
  }

  const $ = ns.$;
  const setHidden = ns.setHidden;
  const state = ns.state;

  function wireTableBody() {
    const tbody = $('rc-table') && $('rc-table').querySelector('tbody');
    if (!tbody || tbody.dataset.rcWired === '1') {
      return;
    }
    tbody.dataset.rcWired = '1';
    tbody.addEventListener('click', function (ev) {
      const selectCell = ev.target && ev.target.closest && ev.target.closest('.rc-cell-select');
      if (selectCell) {
        // 칸의 빈 곳을 누른 것도 체크로 친다. 체크박스 자체는 브라우저가 이미 바꿨다.
        const checkbox = selectCell.querySelector('input[type="checkbox"]');
        if (checkbox && ev.target !== checkbox) {
          checkbox.click();
        }
        return;
      }
      const tr = ev.target && ev.target.closest && ev.target.closest('tr[data-memory-id]');
      if (!tr) {
        return;
      }
      // detail 0 은 포인터가 아닌 click 이다(화면 읽기 프로그램의 활성화).
      activateByUser(tr, ev.detail === 0);
    });
    tbody.addEventListener('keydown', function (ev) {
      if (
        ev.target &&
        ev.target.closest &&
        (ev.target.closest('input[type="checkbox"]') || ev.target.closest('.rc-cell-select'))
      ) {
        return;
      }
      if (ev.key !== 'Enter' && ev.key !== ' ') {
        return;
      }
      const tr = ev.target && ev.target.closest && ev.target.closest('tr[data-memory-id]');
      if (!tr) {
        return;
      }
      ev.preventDefault();
      activateByUser(tr, true);
    });
    const back = $('rc-preview-back');
    if (back) {
      back.addEventListener('click', function () {
        const row = state.selectedRow;
        if (row) {
          row.focus({ preventScroll: true });
          scrollLayoutTo(row);
        }
      });
    }
  }

  // scrollIntoView 는 바깥의 overflow:hidden 상자까지 밀어서 layout 만 옮긴다.
  function scrollLayoutTo(el) {
    const layout = el.closest('.review-candidates-layout');
    if (layout) {
      layout.scrollTop += el.getBoundingClientRect().top - layout.getBoundingClientRect().top;
    }
  }

  // 1열 배치에서는 미리보기가 표 아래라 사용자가 고른 때만 옮겨 준다. 키보드는 초점도 따라가야 한다.
  function activateByUser(tr, byKeyboard) {
    ns.onRowActivate(tr);
    const aside = $('rc-preview-aside');
    if (!aside || !aside.closest || !global.matchMedia || !global.matchMedia('(max-width: 48rem)').matches) {
      return;
    }
    scrollLayoutTo(aside);
    if (byKeyboard) {
      aside.focus({ preventScroll: true });
    }
  }

  function renderTable(candidates) {
    const wrap = $('rc-table-wrap');
    const table = $('rc-table');
    const tbody = table && table.querySelector('tbody');
    if (!wrap || !tbody) {
      return;
    }
    const selectedCandidateId =
      state.selectedRow && state.selectedRow.dataset.candidateId
        ? String(state.selectedRow.dataset.candidateId)
        : '';
    const selectedMemoryId = state.previewMemoryId;
    tbody.textContent = '';
    const candidateIds = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      const tr = document.createElement('tr');
      const memoryId = String(c.memory_id ?? '');
      const reasonFull = String(c.reason ?? '');
      const dueRaw = String(c.due_at ?? '');
      const candidateId = String(c.id ?? '');
      candidateIds.push(candidateId);
      tr.dataset.candidateId = candidateId;
      tr.className = 'is-clickable';
      tr.setAttribute('role', 'button');
      tr.setAttribute('tabindex', '0');
      tr.setAttribute('aria-selected', 'false');
      tr.dataset.memoryId = memoryId;
      tr.dataset.priority = String(c.priority ?? '');
      tr.dataset.reason = reasonFull;
      tr.dataset.due = dueRaw;
      const reasonDisplay = ns.formatReasonDisplay(reasonFull);
      const statusDisplay = ns.formatStatus(String(c.status ?? ''));
      const dueDisplay = ns.formatDueShort(dueRaw);
      tr.innerHTML =
        '<td class="rc-cell-select"><input type="checkbox" data-candidate-select="' +
        ns.escapeAttr(candidateId) +
        '" aria-label="후보 선택 ' +
        ns.escapeAttr(candidateId) +
        '"></td><td class="rc-cell-priority">' +
        ns.escapeHtml(String(c.priority ?? '')) +
        '</td><td class="rc-cell-mono rc-cell-id" title="' +
        ns.escapeAttr(memoryId) +
        '">' +
        ns.escapeHtml(ns.truncateId(memoryId)) +
        '</td><td class="rc-cell-status">' +
        ns.escapeHtml(statusDisplay) +
        '</td><td class="rc-cell-reason" title="' +
        ns.escapeAttr(reasonDisplay) +
        '">' +
        ns.escapeHtml(ns.truncateReason(reasonDisplay)) +
        '</td><td class="rc-cell-mono rc-cell-due" title="' +
        ns.escapeAttr(dueRaw) +
        '">' +
        ns.escapeHtml(dueDisplay) +
        '</td>';
      tbody.appendChild(tr);
    }
    state.currentCandidateIds = candidateIds.filter(Boolean);
    for (const id of Array.from(state.selectedCandidateIds)) {
      if (!state.currentCandidateIds.includes(id)) {
        state.selectedCandidateIds.delete(id);
      }
    }
    const checkboxes = tbody.querySelectorAll('[data-candidate-select]');
    for (let i = 0; i < checkboxes.length; i += 1) {
      const checkbox = checkboxes[i];
      checkbox.checked = state.selectedCandidateIds.has(
        String(checkbox.getAttribute('data-candidate-select') || ''),
      );
    }
    if (ns.syncBulkControls) {
      ns.syncBulkControls();
    }
    wireTableBody();
    if (ns.wireBulkTableSelection) {
      ns.wireBulkTableSelection();
    }
    setHidden(wrap, false);

    const rows = tbody.querySelectorAll('tr[data-candidate-id]');
    let selectedRow = null;
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].dataset.candidateId === selectedCandidateId) {
        selectedRow = rows[i];
        break;
      }
    }
    if (!selectedRow) {
      state.selectedRow = null;
      state.previewMemoryId = '';
      if (selectedCandidateId) {
        ns.resetPreviewPanel();
      }
      return;
    }
    state.selectedRow = selectedRow;
    selectedRow.classList.add('is-selected');
    selectedRow.setAttribute('aria-selected', 'true');
    if (selectedMemoryId === selectedRow.dataset.memoryId) {
      state.previewMemoryId = selectedMemoryId;
      ns.setPreviewCandidateFields(
        selectedRow.dataset.priority,
        selectedRow.dataset.reason,
        selectedRow.dataset.due,
        selectedRow.dataset.memoryId,
        selectedRow.dataset.candidateId,
      );
      ns.syncReviewDismissButtons();
      return;
    }
    ns.onRowActivate(selectedRow);
  }

  function showLoading(on) {
    setHidden($('rc-loading'), !on);
  }

  function showEmpty(on) {
    setHidden($('rc-empty'), !on);
  }

  function hideTable() {
    setHidden($('rc-table-wrap'), true);
  }

  async function fetchReviewCandidateListJson(options) {
    const url =
      typeof ns.buildListUrl === 'function'
        ? ns.buildListUrl(options || {})
        : ns.LIST_URL;
    const res = await ns.adminFetch()(url, { headers: { Accept: 'application/json' } });
    const body = await res.json().catch(function () {
      return {};
    });
    return { res, body };
  }

  function resolvePendingTotal(body, candidates) {
    if (body && body.pagination && typeof body.pagination.total_count === 'number') {
      return body.pagination.total_count;
    }
    return candidates.length;
  }

  function applyListSuccess(body) {
    const candidates = (body && body.candidates) || [];
    const ts = body && body.timestamp;
    const line = $('rc-status-line');
    if (line && ts) {
      line.textContent =
        '마지막 갱신: ' +
        (typeof ns.formatDue === 'function' ? ns.formatDue(ts) : String(ts));
    }
    if (body && body.pagination && typeof body.pagination.page === 'number') {
      state.listPage = body.pagination.page;
    }
    if (ns.syncPaginationControls) {
      ns.syncPaginationControls(body && body.pagination);
    }
    state.lastPendingCount = resolvePendingTotal(body, candidates);
    state.lastListFingerprint = ns.buildReviewListFingerprint(candidates);
    if (!candidates.length) {
      if (ns.resetBulkSelection) {
        ns.resetBulkSelection([]);
      }
      ns.clearRowSelection();
      ns.resetPreviewPanel();
      showEmpty(true);
      hideTable();
      return;
    }
    renderTable(candidates);
  }

  async function loadList() {
    ns.showError('');
    showLoading(true);
    hideTable();
    showEmpty(false);
    ns.clearStatus();

    if (typeof ns.buildListQueryKey === 'function' && typeof ns.readCommittedFilterValues === 'function') {
      const values = ns.readCommittedFilterValues();
      const nextKey = ns.buildListQueryKey(values);
      if (nextKey && state.lastListQueryKey && state.lastListQueryKey !== nextKey) {
        if (ns.resetListSelectionForQueryChange) {
          ns.resetListSelectionForQueryChange();
        }
      }
      if (nextKey) {
        state.lastListQueryKey = nextKey;
      }
    }

    try {
      const { res, body } = await fetchReviewCandidateListJson();
      showLoading(false);
      if (!res.ok) {
        const msg = (body && (body.error || body.message)) || 'HTTP ' + res.status;
        ns.showError(String(msg));
        return;
      }
      applyListSuccess(body);
      state.pollFailureStreak = 0;
      ns.maybeStartReviewCandidatesEventSource();
      void ns.loadHealthMetrics();
      void ns.loadBatchRunHistory();
    } catch (e) {
      showLoading(false);
      ns.showError(e instanceof Error ? e.message : '네트워크 오류');
    }
  }

  ns.renderTable = renderTable;
  ns.showLoading = showLoading;
  ns.showEmpty = showEmpty;
  ns.hideTable = hideTable;
  ns.fetchReviewCandidateListJson = fetchReviewCandidateListJson;
  ns.applyListSuccess = applyListSuccess;
  ns.loadList = loadList;
})(typeof window !== 'undefined' ? window : globalThis);
