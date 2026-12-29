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
    return state.candidates.find(function (c) {
      return c.id === state.selectedId;
    });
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

  function renderList() {
    const tbody = ns.$('sc-table-body');
    if (!tbody) {
      return;
    }
    while (tbody.firstChild) {
      tbody.removeChild(tbody.firstChild);
    }
    state.candidates.forEach(function (row) {
      const tr = document.createElement('tr');
      tr.dataset.id = row.id;
      if (row.id === state.selectedId) {
        tr.classList.add('sc-row-selected');
      }
      const tdStatus = document.createElement('td');
      tdStatus.textContent = lifecycleText(row);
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
      tr.addEventListener('click', function () {
        state.pinnedPair = null;
        state.selectedId = row.id;
        renderList();
        renderDetail(row);
      });
      tbody.appendChild(tr);
    });
    if (!state.candidates.length) {
      setStatus(S.empty);
    } else if (state.pagination) {
      setStatus('총 ' + state.pagination.total_count + '건');
    }
    if (state.selectedId === '') {
      // 한 번만 비운다. 다음 새로고침은 다시 첫 행을 고른다.
      state.selectedId = null;
      renderDetail(undefined);
    } else if (!selectedCandidate() && state.candidates[0]) {
      state.selectedId = state.candidates[0].id;
      renderDetail(state.candidates[0]);
    } else {
      renderDetail(selectedCandidate());
    }
  }

  /** 쓰기 실패 문구를 고른다. 4xx 는 실패로 단정, 그 밖(연결 실패, 2xx 인데 JSON 아님, 5xx)은 결과를 모른다고 알린다. */
  function actionFailureText(status, data) {
    if (status >= 400 && status < 500) {
      return S.actionFailed(data.code || data.error || String(status));
    }
    return S.actionUnknown(data.code || data.error || (status ? String(status) : '연결 실패'));
  }

  async function postAction(action, id, reason, extra) {
    if (state.inFlight) {
      return;
    }
    state.inFlight = true;
    const row = state.candidates.find(function (c) {
      return c.id === id;
    });
    try {
      const result = await ns.request('/admin/memory/supersede-candidates/' + encodeURIComponent(id) + '/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ reason: reason || 'dashboard' }, extra)),
      });
      if (result.data.code === 'judged_again') {
        await reloadSamePair(id);
        return;
      }
      if (!result.ok) {
        setStatus(actionFailureText(result.status, result.data));
        pinIfUnknown(result.status, row);
        return;
      }
      // 승인 뒤 다음 행을 대신 고르면 빠른 두 번째 클릭이 보지 않은 쌍을 승인한다.
      const loaded = await loadList(action === 'apply' ? selectNone : undefined);
      if (loaded !== true) {
        state.pinnedPair = pairOf(row);
      }
      if (loaded === false) {
        clearList();
        setStatus(S.doneButListFailed);
      } else if (loaded && action === 'apply') {
        setStatus(S.applied);
      }
    } finally {
      state.inFlight = false;
    }
  }

  function selectNone() {
    return '';
  }

  function pairOf(row) {
    return row ? { old_memory_id: row.old_memory_id, new_memory_id: row.new_memory_id } : null;
  }

  /** 4xx 가 아닌 실패는 쓰기가 적용됐을 수 있다. 다음 조회가 다른 쌍을 대신 고르면 다시 누를 때 그 쌍이 처리된다. */
  function pinIfUnknown(status, row) {
    if (status < 400 || status >= 500) {
      state.pinnedPair = pairOf(row);
      // 쓰기 전에 시작한 조회의 낡은 응답은 버린다.
      state.loadSeq += 1;
    }
  }

  /** 쓰기 뒤에 목록을 못 읽었으면 화면의 행은 쓰기 전 상태라 눌러서 다시 처리할 수 없게 비운다. */
  function clearList() {
    state.candidates = [];
    state.pagination = null;
    state.selectedId = '';
    renderList();
  }

  async function postRestore(row, reason) {
    if (state.inFlight) {
      return;
    }
    state.inFlight = true;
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
        setStatus(actionFailureText(result.status, result.data));
        pinIfUnknown(result.status, row);
        return;
      }
      const loaded = await loadList();
      if (loaded !== true) {
        state.pinnedPair = pairOf(row);
      }
      if (loaded === false) {
        clearList();
        setStatus(S.doneButListFailed);
      }
    } finally {
      state.inFlight = false;
    }
  }

  /** 다시 판정된 행은 id 가 바뀐다. 다른 쌍이 대신 선택되면 두 번째 클릭이 그 쌍을 승인하므로 같은 쌍만 고른다. */
  async function reloadSamePair(staleId) {
    const pair = pairOf(
      state.candidates.find(function (c) {
        return c.id === staleId;
      }),
    );
    // 조회 실패에 대비해 pin 도 남긴다. 조회 중의 행 클릭은 pin 을 풀기 때문에 고를 때는 pair 를 직접 쓴다.
    state.pinnedPair = pair;
    const loaded = await loadList(function (candidates) {
      return pair ? findPairId(candidates, pair) : '';
    });
    if (loaded) {
      setStatus(state.selectedId ? S.judgedAgain : S.judgedAgainGone);
    } else if (loaded === false) {
      clearList();
      setStatus(S.judgedAgainListFailed);
    }
  }

  function findPairId(candidates, pair) {
    const same = candidates.find(function (c) {
      return c.old_memory_id === pair.old_memory_id && c.new_memory_id === pair.new_memory_id;
    });
    return same ? same.id : '';
  }

  /** pickSelected 가 '' 를 돌려주면 아무 행도 고르지 않는다. */
  async function loadList(pickSelected) {
    setStatus('불러오는 중…');
    const seq = ++state.loadSeq;
    const result = await ns.request(ns.buildListUrl());
    // 늦게 도착한 이전 요청은 최신 요청의 결과를 덮지 않게 버린다.
    if (seq !== state.loadSeq) {
      return null;
    }
    if (!result.ok) {
      setStatus(S.loadFailed);
      return false;
    }
    const data = result.data;
    state.candidates = data.candidates || [];
    state.pagination = data.pagination || null;
    if (pickSelected) {
      state.selectedId = pickSelected(state.candidates);
    } else if (state.pinnedPair) {
      state.selectedId = findPairId(state.candidates, state.pinnedPair);
    }
    state.pinnedPair = null;
    renderList();
    return true;
  }

  function initSupersedeCandidatesPanel() {
    const section = ns.$('rc-supersede-section');
    if (!state.wired) {
      state.wired = true;
      const refresh = ns.$('sc-refresh-btn');
      if (refresh) {
        refresh.addEventListener('click', function () {
          void loadList();
        });
      }
      const applyFilter = ns.$('sc-filter-apply');
      if (applyFilter) {
        applyFilter.addEventListener('click', function () {
          void loadList();
        });
      }
      if (section) {
        section.addEventListener('toggle', function () {
          if (section.open) {
            void loadList();
          }
        });
      }
    }
    if (section && section.open) {
      void loadList();
    }
  }

  global.initSupersedeCandidatesPanel = initSupersedeCandidatesPanel;
})(typeof window !== 'undefined' ? window : globalThis);
