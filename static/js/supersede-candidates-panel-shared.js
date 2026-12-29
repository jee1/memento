(function (global) {
  'use strict';

  const ns = (global.__MEMENTO_SUPERSEDE_CANDIDATES_PANEL__ = global.__MEMENTO_SUPERSEDE_CANDIDATES_PANEL__ || {});

  ns.LIST_URL = '/admin/memory/supersede-candidates?page_size=25&page=1';
  ns.S = {
    loadFailed: '대체 후보 목록을 불러오지 못했습니다. 잠시 뒤 「새로고침」을 눌러 다시 시도하세요.',
    empty: '표시할 후보가 없습니다.',
    applyDisabled: '대체 승인이 꺼져 있어 승인할 수 없습니다. 설정 탭에서 켜세요.',
    verdictNotApplicable: '양립 판정 같은 비승인 판정은 서버에서 거절됩니다.',
    partialApplyHint: '부분 대체: 옛 기억에 아직 참인 사실이 남는다고 판정해 자동으로는 숨기지 않습니다. 두 본문을 대조해 잃는 사실이 없을 때만 승인하세요.',
    partialConfirm: '옛 기억을 통째로 숨깁니다. 아래 판정 이유의 사실이 새 기억에 없으면 검색에서 사라집니다. 이유에 사실 목록이 없으면 두 본문을 직접 대조하세요. 승인할까요?\n\n',
    alreadySupersededBlocked:
      '옛 기억이 이미 다른 대상으로 대체되었습니다. 추가 승인은 서버에서 거절됩니다. 필요하면 되돌린 뒤 거절하세요.',
    targetDeletedApplyHint:
      '새 기억(대상)이 소프트 삭제되었습니다. 먼저 되돌린 뒤 거절하세요. 되돌리기로 옛 기억의 연결을 정리하면 거절할 수 있습니다. 승인은 복구되기 전까지 서버에서 거절됩니다.',
    danglingPointerRestoreFirst:
      '끊긴 연결입니다. 먼저 되돌리기로 옛 기억의 연결을 정리한 뒤 승인하세요.',
    selectRow: '목록에서 후보를 선택하세요.',
    evidenceQuoteMissing: '인용 근거 없음',
    oldQuoteLabel: '옛 글 인용: ',
    restoreReview: '복원 검토(다시 판정해 보니 숨기면 안 되는 쌍)',
    keepPrompt: '숨김을 유지하는 사유를 입력하세요(예: 두 판정자가 통째 대체로 봄):',
    newQuoteLabel: '새 글 인용: ',
    applied: '승인했습니다. 다음 후보는 목록에서 골라 확인한 뒤 승인하세요.',
    done: '처리했어요. 다음 후보는 목록에서 골라 주세요.',
    doneEmpty: '처리했어요. 표시할 후보가 없어요.',
    doneButListFailed: '요청은 처리했지만 목록을 불러오지 못했습니다. 「새로고침」을 눌러 다시 불러오세요.',
    doneButFilterInvalid: '요청은 처리했어요. 필터 값이 올바르지 않아 목록은 못 읽었어요. 프로젝트 이름은 200자까지예요. 필터를 고친 뒤 「필터 적용」을 눌러 주세요.',
    judgedAgain: '이 쌍이 다시 판정되어 처리하지 않았습니다. 목록을 새로 읽었으니 지금 판정을 확인하세요.',
    judgedAgainGone: '이 쌍이 다시 판정되어 처리하지 않았습니다. 지금 판정은 이 목록에 없습니다. 필터를 바꿔 확인하세요.',
    judgedAgainListFailed: '이 쌍이 다시 판정되어 처리하지 않았습니다. 목록은 불러오지 못했습니다. 「새로고침」을 눌러 다시 확인하세요.',
    judgedAgainFilterInvalid: '이 쌍이 다시 판정되어 처리하지 않았어요. 필터 값이 올바르지 않아 목록은 못 읽었어요. 프로젝트 이름은 200자까지예요. 필터를 고친 뒤 「필터 적용」을 눌러 주세요.',
    actionFailed: function (code) {
      return code ? '요청 실패: ' + code : '요청 실패';
    },
    actionTimedOut: '응답이 없어 기다리기를 멈췄어요. 서버에서는 처리됐을 수 있어요. 「새로고침」으로 확인한 뒤 필요하면 다시 눌러 주세요.',
    busy: '요청을 처리하는 중입니다. 끝난 뒤 다시 누르세요.',
    actionUnknown: function (code) {
      return '요청 결과를 확인하지 못했습니다(' + code + '). 「새로고침」으로 상태를 확인한 뒤 필요하면 다시 누르세요.';
    },
    filterInvalid: '필터 값이 올바르지 않아요. 프로젝트 이름은 200자까지예요. 필터를 고친 뒤 「필터 적용」을 눌러 주세요.',
    listStale: '목록도 불러오지 못했어요. 「새로고침」을 눌러 주세요.',
    verdictLabel: {
      confirmed: '확정 대체',
      partial: '부분 대체',
      pending: '확인 대기',
      compatible: '양립',
    },
    lifecycleLabel: {
      not_applied: '미적용',
      applied: '적용됨',
      target_deleted: '대상 삭제(옛 기억 노출)',
      dangling_pointer: '끊긴 연결',
      restored: '복원됨',
      dismissed: '거절됨',
    },
  };

  ns.REQUEST_TIMEOUT_MS = 30000;

  ns.state = ns.state || {
    wired: false,
    candidates: [],
    selectedPair: null,
    pagination: null,
    inFlight: false,
    loading: false,
    loadSeq: 0,
    filterRejected: false,
  };

  ns.$ = function (id) {
    return document.getElementById(id);
  };

  ns.setHidden = function (el, hidden) {
    if (el) {
      el.classList.toggle('hidden', hidden);
    }
  };

  /** 절대 reject 하지 않는다. 연결 실패는 { ok: false, status: 0, data: {} }, 시간 초과는 timedOut: true, 본문이 JSON 객체가 아니면 { ok: false, status: response.status, data: {} }. */
  ns.request = async function (path, options) {
    const doFetch = typeof mementoAdminFetch === 'function' ? mementoAdminFetch : fetch;
    let response;
    try {
      response = await doFetch(path, Object.assign({ credentials: 'same-origin', timeoutMs: ns.REQUEST_TIMEOUT_MS }, options || {}));
    } catch (error) {
      if (error && error.name === 'TimeoutError') {
        return { ok: false, status: 0, data: {}, timedOut: true };
      }
      return { ok: false, status: 0, data: {} };
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      // Chromium 은 본문을 읽다 AbortSignal.timeout 에 걸리면 AbortError 로 reject 한다.
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { ok: false, status: response.status, data: {}, timedOut: true };
      }
      return { ok: false, status: response.status, data: {} };
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, status: response.status, data: {} };
    }
    return { ok: response.ok, status: response.status, data };
  };

  ns.buildListUrl = function () {
    const project = ns.$('sc-filter-project');
    const lifecycle = ns.$('sc-filter-lifecycle');
    const parts = ['page_size=25', 'page=1'];
    if (project && project.value.trim()) {
      parts.push('project_id=' + encodeURIComponent(project.value.trim()));
    }
    if (lifecycle && lifecycle.value) {
      parts.push('lifecycle_status=' + encodeURIComponent(lifecycle.value));
    }
    return '/admin/memory/supersede-candidates?' + parts.join('&');
  };
})(typeof window !== 'undefined' ? window : globalThis);
