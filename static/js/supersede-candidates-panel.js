/**
 * Supersede candidates admin panel (#1618).
 */
(function (global) {
  'use strict';

  const ns = global.__MEMENTO_SUPERSEDE_CANDIDATES_PANEL__;
  if (!ns) {
    return;
  }

  const state = ns.state;
  const S = ns.S;

  function lifecycleText(row) {
    const label = S.lifecycleLabel[row.lifecycle_status] || row.lifecycle_status;
    return row.restore_review ? label + ', ' + S.restoreReview : label;
  }

  function isVerdictApplicable(verdict) {
    return verdict === 'confirmed' || verdict === 'pending' || verdict === 'partial';
  }

  function restoreExpectedNewId(row) {
    return row.old_superseded_by != null && row.old_superseded_by !== '' ? row.old_superseded_by : row.new_memory_id;
  }

  function setApplyRestoreDismissState(row, wrap) {
    const applyBlocked = !row.supersede_apply_enabled;
    const verdictOk = isVerdictApplicable(row.verdict);
    const oldS = row.old_superseded_by;
    const supersededElsewhere =
      row.lifecycle_status === 'not_applied' &&
      oldS != null &&
      oldS !== '' &&
      oldS !== row.new_memory_id;
    const hint = wrap.querySelector('.sc-apply-hint');
    hint.textContent = '';
    hint.classList.add('hidden');
    if (applyBlocked) {
      hint.textContent = S.applyDisabled;
      hint.classList.remove('hidden');
    } else if (!verdictOk) {
      hint.textContent = S.verdictNotApplicable;
      hint.classList.remove('hidden');
    } else if (supersededElsewhere) {
      hint.textContent = S.alreadySupersededBlocked;
      hint.classList.remove('hidden');
    } else if (row.lifecycle_status === 'dangling_pointer') {
      hint.textContent = S.danglingPointerRestoreFirst;
      hint.classList.remove('hidden');
    } else if (row.lifecycle_status === 'target_deleted') {
      hint.textContent = S.targetDeletedApplyHint;
      hint.classList.remove('hidden');
    } else if (row.verdict === 'partial' && row.lifecycle_status !== 'applied') {
      hint.textContent = S.partialApplyHint;
      hint.classList.remove('hidden');
    }
    const applyBtn = wrap.querySelector('.sc-btn-apply');
    applyBtn.disabled =
      applyBlocked ||
      row.lifecycle_status === 'dismissed' ||
      row.lifecycle_status === 'applied' ||
      row.lifecycle_status === 'target_deleted' ||
      row.lifecycle_status === 'dangling_pointer' ||
      supersededElsewhere ||
      !verdictOk;
    const restoreBtn = wrap.querySelector('.sc-btn-restore');
    const restoreAllowed =
      row.lifecycle_status === 'applied' ||
      row.lifecycle_status === 'target_deleted' ||
      row.lifecycle_status === 'dangling_pointer';
    restoreBtn.disabled = applyBlocked || !restoreAllowed;
    wrap.querySelector('.sc-btn-dismiss').disabled =
      row.lifecycle_status === 'dismissed' ||
      row.lifecycle_status === 'applied' ||
      row.lifecycle_status === 'target_deleted';
    // 복원 검토 쌍만 「숨김 유지」로 처리한다 (#1943).
    const keepBtn = wrap.querySelector('.sc-btn-keep');
    keepBtn.disabled = !row.restore_review;
    keepBtn.classList.toggle('hidden', !row.restore_review);
  }

  function selectedCandidate() {
    const pair = state.selectedPair;
    return pair
      ? state.candidates.find(function (c) {
          return c.old_memory_id === pair.old_memory_id && c.new_memory_id === pair.new_memory_id;
        })
      : undefined;
  }

  function setStatus(text) {
    const line = ns.$('sc-status-line');
    if (line) {
      line.textContent = text || '';
    }
  }

  function renderDetail(row) {
    const detail = ns.$('sc-detail');
    if (!detail) {
      return;
    }
    ns.clearNode = ns.clearNode || function (el) {
      while (el.firstChild) {
        el.removeChild(el.firstChild);
      }
    };
    ns.clearNode(detail);
    if (!row) {
      detail.textContent = S.selectRow;
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'sc-detail-grid';
    wrap.innerHTML =
      '<div class="sc-detail-col"><h3 class="m-panel__subtitle">옛 기억</h3><p class="sc-memory-id"></p><pre class="sc-preview"></pre></div>' +
      '<div class="sc-detail-col"><h3 class="m-panel__subtitle">새 기억</h3><p class="sc-memory-id"></p><pre class="sc-preview"></pre></div>' +
      '<div class="sc-detail-meta"><p class="sc-rationale"></p><p class="sc-evidence-quote"></p><p class="sc-judge"></p></div>' +
      '<p class="sc-content-status" role="status"></p>' +
      '<p class="sc-apply-hint hidden"></p>' +
      '<div class="sc-detail-actions">' +
      '<button type="button" class="m-button sc-btn-apply">승인</button>' +
      '<button type="button" class="m-button m-button--secondary sc-btn-restore">되돌리기</button>' +
      '<button type="button" class="m-button m-button--secondary sc-btn-dismiss">거절</button>' +
      '<button type="button" class="m-button m-button--secondary sc-btn-keep">숨김 유지</button>' +
      '</div>';
    const cols = wrap.querySelectorAll('.sc-detail-col');
    cols[0].querySelector('.sc-memory-id').textContent = row.old_memory_id;
    cols[1].querySelector('.sc-memory-id').textContent = row.new_memory_id;
    wrap.querySelector('.sc-rationale').textContent = row.rationale;
    const quoteText = function (value) {
      const text = value == null ? '' : String(value).trim();
      return text === '' ? S.evidenceQuoteMissing : text;
    };
    wrap.querySelector('.sc-evidence-quote').textContent =
      S.oldQuoteLabel + quoteText(row.old_evidence_quote) + ' / ' + S.newQuoteLabel + quoteText(row.evidence_quote);
    wrap.querySelector('.sc-judge').textContent =
      row.provider + ' / ' + row.model + ' · ' + row.judged_at + ' · ' + lifecycleText(row);
    setApplyRestoreDismissState(row, wrap);
    const applyBtn = wrap.querySelector('.sc-btn-apply');
    applyBtn.addEventListener('click', function () {
      if (row.verdict !== 'partial') {
        void postAction('apply', row.id);
      } else if (window.confirm(S.partialConfirm + row.rationale)) {
        void postAction('apply', row.id, undefined, { accept_lost_facts: true });
      }
    });
    wrap.querySelector('.sc-btn-restore').addEventListener('click', function () {
      const reason = window.prompt('되돌리는 사유를 입력하세요. 오판정이었는지 시험이었는지 적어 두면 판정 정확도를 볼 때 쓴다:');
      if (reason === null) {
        return;
      }
      if (!reason.trim()) {
        setStatus('사유를 입력하세요.');
        return;
      }
      void postRestore(row, reason.trim());
    });
    wrap.querySelector('.sc-btn-dismiss').addEventListener('click', function () {
      const reason = window.prompt('거절 사유를 입력하세요:');
      if (reason === null) {
        return;
      }
      if (!reason.trim()) {
        setStatus('사유를 입력하세요.');
        return;
      }
      void postAction('dismiss', row.id, reason.trim());
    });
    wrap.querySelector('.sc-btn-keep').addEventListener('click', function () {
      const reason = window.prompt(S.keepPrompt);
      if (reason === null) {
        return;
      }
      if (!reason.trim()) {
        setStatus('사유를 입력하세요.');
        return;
      }
      void postAction('keep', row.id, reason.trim());
    });
    detail.appendChild(wrap);
    void loadDetailContents(row, wrap);
  }

  async function loadDetailContents(row, wrap) {
    const applyBtn = wrap.querySelector('.sc-btn-apply');
    const status = wrap.querySelector('.sc-content-status');
    applyBtn.disabled = true;
    status.textContent = '전체 본문을 불러오는 중…';
    try {
      const contents = await Promise.all([row.old_memory_id, row.new_memory_id].map(async function (id) {
        const result = await ns.request('/admin/memory/items/' + encodeURIComponent(id));
        if (!result.ok) {
          throw new Error('Memory body request failed');
        }
        if (!result.data.memory || typeof result.data.memory.content !== 'string') {
          throw new Error('Memory body is missing');
        }
        return result.data.memory.content;
      }));
      const bodies = wrap.querySelectorAll('.sc-preview');
      contents.forEach(function (content, index) {
        bodies[index].textContent = content;
      });
      status.textContent = '';
      setApplyRestoreDismissState(row, wrap);
    } catch {
      status.textContent = '전체 본문을 불러오지 못해 승인할 수 없습니다. 기억이 삭제되었거나 조회에 실패했습니다. 새로고침 후 다시 확인하세요.';
    }
  }

  /** 행을 고른다. 처리 중이면 고르지 않고, 골랐으면 true 를 돌려준다. */
  function selectByUser(row) {
    if (state.inFlight) {
      setStatus(S.busy);
      return false;
    }
    state.selectedPair = pairOf(row);
    renderList();
    return true;
  }

  function renderList() {
    const tbody = ns.$('sc-table-body');
    if (!tbody) {
      return;
    }
    while (tbody.firstChild) {
      tbody.removeChild(tbody.firstChild);
    }
    const selected = selectedCandidate();
    state.candidates.forEach(function (row) {
      const tr = document.createElement('tr');
      tr.dataset.id = row.id;
      if (row === selected) {
        tr.classList.add('sc-row-selected');
      }
      const tdStatus = document.createElement('td');
      const rowButton = document.createElement('button');
      rowButton.type = 'button';
      rowButton.classList.add('sc-row-button');
      rowButton.textContent = lifecycleText(row);
      rowButton.setAttribute('aria-pressed', row === selected ? 'true' : 'false');
      rowButton.setAttribute('aria-label', lifecycleText(row) + ' 후보 선택: ' + String(row.old_content_preview || '').slice(0, 40) + ' / 새 글: ' + String(row.new_content_preview || '').slice(0, 40));
      tdStatus.appendChild(rowButton);
      const tdVerdict = document.createElement('td');
      tdVerdict.textContent = S.verdictLabel[row.verdict] || row.verdict;
      const tdProject = document.createElement('td');
      tdProject.textContent = row.project_id || '—';
      const tdOld = document.createElement('td');
      tdOld.className = 'sc-cell-preview';
      tdOld.textContent = row.old_content_preview;
      if (row.old_content_preview) {
        tdOld.title = row.old_content_preview;
      }
      const tdNew = document.createElement('td');
      tdNew.className = 'sc-cell-preview';
      tdNew.textContent = row.new_content_preview;
      if (row.new_content_preview) {
        tdNew.title = row.new_content_preview;
      }
      tr.appendChild(tdStatus);
      tr.appendChild(tdVerdict);
      tr.appendChild(tdProject);
      tr.appendChild(tdOld);
      tr.appendChild(tdNew);
      tr.addEventListener('click', function (ev) {
        if (selectByUser(row) && ev && ev.target && ev.target.classList && ev.target.classList.contains('sc-row-button')) {
          const current = tbody.querySelector('.sc-row-selected');
          const button = current && current.querySelector('.sc-row-button');
          if (button && button.focus) {
            button.focus();
          }
        }
      });
      tr.addEventListener('keydown', function (ev) {
        if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
        }
      });
      tbody.appendChild(tr);
    });
    if (!state.candidates.length) {
      setStatus(S.empty);
    } else if (state.pagination) {
      setStatus('총 ' + state.pagination.total_count + '건');
    }
    renderDetail(selectedCandidate());
  }

  /** 쓰기 실패 문구를 고른다. 4xx 는 실패로 단정. 시간 초과와 그 밖(연결 실패, 2xx 인데 JSON 아님, 5xx)은 결과를 모른다고 알린다. */
  function actionFailureText(result) {
    const data = result.data;
    if (result.status >= 400 && result.status < 500) {
      return S.actionFailed(data.code || data.error || String(result.status));
    }
    if (result.timedOut) {
      return S.actionTimedOut;
    }
    return S.actionUnknown(data.code || data.error || (result.status ? String(result.status) : '연결 실패'));
  }

  async function postAction(action, id, reason, extra) {
    if (state.inFlight) {
      setStatus(S.busy);
      return;
    }
    const dropped = beginWrite();
    try {
      const result = await ns.request('/admin/memory/supersede-candidates/' + encodeURIComponent(id) + '/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ reason: reason || 'dashboard' }, extra)),
      });
      if (result.data.code === 'judged_again') {
        await reloadSamePair();
        return;
      }
      if (!result.ok) {
        await reportWriteFailure(actionFailureText(result), dropped);
        return;
      }
      state.selectedPair = null;
      if (!(await loadList())) {
        clearList();
        setStatus(state.filterRejected ? S.doneButFilterInvalid : S.doneButListFailed);
      } else if (action === 'apply') {
        setStatus(state.candidates.length ? S.applied : S.doneEmpty);
      } else {
        setStatus(state.candidates.length ? S.done : S.doneEmpty);
      }
    } finally {
      state.inFlight = false;
    }
  }

  function pairOf(row) {
    return row ? { old_memory_id: row.old_memory_id, new_memory_id: row.new_memory_id } : null;
  }

  /** 처리 중의 조회는 refreshList 가 막고, 앞서 시작한 조회의 응답은 여기서 버린다. 쓰기가 읽던 조회를 버렸는지 돌려준다. */
  function beginWrite() {
    const dropped = state.loading;
    state.loadSeq += 1;
    state.loading = false;
    state.inFlight = true;
    return dropped;
  }

  /** 쓰기가 실패했는데 읽던 목록을 버렸으면 다시 읽는다. 그것도 실패하면 목록이 낡았다고 알린다. */
  async function reportWriteFailure(message, dropped) {
    if (dropped && !(await loadList())) {
      clearList();
      setStatus(message + ' ' + (state.filterRejected ? S.filterInvalid : S.listStale));
      return;
    }
    setStatus(message);
  }

  function refreshList() {
    if (state.inFlight) {
      setStatus(S.busy);
      return;
    }
    void loadList();
  }

  /** 쓰기 뒤에 목록을 못 읽었으면 화면의 행은 쓰기 전 상태라 눌러서 다시 처리할 수 없게 비운다. 선택도 비워 새로고침이 누르지 않은 처리 버튼을 열지 않는다. */
  function clearList() {
    state.selectedPair = null;
    state.candidates = [];
    state.pagination = null;
    renderList();
  }

  async function postRestore(row, reason) {
    if (state.inFlight) {
      setStatus(S.busy);
      return;
    }
    const dropped = beginWrite();
    try {
      const result = await ns.request(
        '/admin/memory/items/' + encodeURIComponent(row.old_memory_id) + '/supersede/restore',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expected_new_memory_id: restoreExpectedNewId(row),
            reason: reason,
          }),
        },
      );
      if (!result.ok) {
        await reportWriteFailure(actionFailureText(result), dropped);
        return;
      }
      state.selectedPair = null;
      if (!(await loadList())) {
        clearList();
        setStatus(state.filterRejected ? S.doneButFilterInvalid : S.doneButListFailed);
      } else {
        setStatus(state.candidates.length ? S.done : S.doneEmpty);
      }
    } finally {
      state.inFlight = false;
    }
  }

  /** 다시 판정된 쌍은 목록에서 id 가 바뀐다. 선택은 쌍 그대로라 새 목록에서 다시 찾는다. */
  async function reloadSamePair() {
    const loaded = await loadList();
    if (loaded) {
      setStatus(selectedCandidate() ? S.judgedAgain : S.judgedAgainGone);
    } else {
      clearList();
      setStatus(state.filterRejected ? S.judgedAgainFilterInvalid : S.judgedAgainListFailed);
    }
  }

  async function loadList() {
    setStatus('불러오는 중…');
    const seq = ++state.loadSeq;
    state.loading = true;
    const result = await ns.request(ns.buildListUrl());
    // 늦게 도착한 이전 요청은 최신 요청의 결과를 덮지 않게 버린다.
    if (seq !== state.loadSeq) {
      return null;
    }
    state.loading = false;
    if (!result.ok) {
      state.filterRejected = result.status === 400;
      setStatus(result.status === 400 ? S.filterInvalid : S.loadFailed);
      return false;
    }
    state.filterRejected = false;
    const data = result.data;
    state.candidates = data.candidates || [];
    state.pagination = data.pagination || null;
    if (!selectedCandidate()) {
      state.selectedPair = null;
    }
    renderList();
    return true;
  }

  function initSupersedeCandidatesPanel() {
    const section = ns.$('rc-supersede-section');
    if (!state.wired) {
      state.wired = true;
      const refresh = ns.$('sc-refresh-btn');
      if (refresh) {
        refresh.addEventListener('click', refreshList);
      }
      const applyFilter = ns.$('sc-filter-apply');
      if (applyFilter) {
        applyFilter.addEventListener('click', refreshList);
      }
      if (section) {
        section.addEventListener('toggle', function () {
          if (section.open) {
            refreshList();
          }
        });
      }
    }
    if (section && section.open) {
      refreshList();
    }
  }

  global.initSupersedeCandidatesPanel = initSupersedeCandidatesPanel;
})(typeof window !== 'undefined' ? window : globalThis);
