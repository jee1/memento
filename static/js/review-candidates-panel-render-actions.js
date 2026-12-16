/**
 * Review candidates panel — review/dismiss actions (#252–#254, #546).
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

  // announcedElsewhere: 같은 글을 #rc-error 가 읽어 주므로 토스트는 보이기만 한다.
  function showActionToast(message, announcedElsewhere) {
    const t = $('rc-toast');
    if (!t) {
      return;
    }
    if (announcedElsewhere) {
      t.setAttribute('aria-hidden', 'true');
    } else {
      t.removeAttribute('aria-hidden');
    }
    t.textContent = message;
    t.classList.remove('hidden');
    if (state.toastHideTimer) {
      clearTimeout(state.toastHideTimer);
    }
    state.toastHideTimer = setTimeout(function () {
      t.classList.add('hidden');
      t.removeAttribute('aria-hidden');
      t.textContent = '';
      state.toastHideTimer = null;
    }, 4000);
  }

  function showError(msg) {
    const el = $('rc-error');
    if (el) {
      el.textContent = msg || '요청 실패';
    }
    setHidden($('rc-error'), !msg);
  }

  async function postCandidateAction(action) {
    const id =
      state.selectedRow && state.selectedRow.dataset.candidateId
        ? String(state.selectedRow.dataset.candidateId)
        : '';
    if (!id || state.actionInFlight) {
      return;
    }
    state.actionInFlight = true;
    ns.setPreviewActionsBusy(true);
    ns.syncReviewDismissButtons();
    if (ns.syncBulkControls) {
      ns.syncBulkControls();
    }
    showError('');
    const url = ns.reviewCandidatePostUrl(id, action);
    try {
      const res = await ns.adminFetch()(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: '{}',
      });
      const body = await res.json().catch(function () {
        return {};
      });
      if (!res.ok) {
        const msg =
          (body && (body.error || body.message)) ||
          (res.status === 409
            ? '이 후보는 더 이상 갱신할 수 없습니다(충돌).'
            : res.status === 404
              ? '검토 후보를 찾을 수 없습니다.'
              : 'HTTP ' + res.status);
        showError(String(msg));
        // 좁은 화면에서는 #rc-error 가 버튼에서 멀어 보이지 않는다.
        showActionToast(String(msg), true);
        return;
      }
      showActionToast(action === 'review' ? '보존했습니다. 마지막 접근 시각을 갱신했습니다.' : '무시했습니다. 원본 기억은 그대로입니다.');
      await ns.loadList();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '네트워크 오류';
      showError(msg);
      showActionToast(msg, true);
    } finally {
      state.actionInFlight = false;
      ns.setPreviewActionsBusy(false);
      ns.syncReviewDismissButtons();
      if (ns.syncBulkControls) {
        ns.syncBulkControls();
      }
    }
  }

  ns.showActionToast = showActionToast;
  ns.showError = showError;
  ns.postCandidateAction = postCandidateAction;
})(typeof window !== 'undefined' ? window : globalThis);
