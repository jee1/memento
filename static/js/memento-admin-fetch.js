/**
 * Dashboard/admin fetch helper.
 * Browser admin flows rely on same-origin cookies issued by /auth/session.
 */
(function (global) {
  'use strict';

  function getDashboardAuth() {
    return global.__MEMENTO_DASHBOARD_AUTH__ || null;
  }

  function waitForSession() {
    const dashboardAuth = getDashboardAuth();
    if (dashboardAuth && typeof dashboardAuth.waitForSession === 'function') {
      return dashboardAuth.waitForSession();
    }
    return Promise.resolve();
  }

  function buildRequestOptions(opts) {
    const merged = Object.assign({}, opts || {});
    if (!merged.credentials) {
      merged.credentials = 'same-origin';
    }
    return merged;
  }

  function isProgrammaticToolsRequest(url) {
    const path = typeof url === 'string' ? url : String(url);
    return path.indexOf('/tools/') === 0 || path === '/tools';
  }

  function performFetch(url, opts, retriedAfterAuthReset) {
    const fetchOpts = Object.assign({}, opts);
    if (fetchOpts.timeoutMs && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(fetchOpts.timeoutMs);
    }
    return fetch(url, fetchOpts).then(function (response) {
      const dashboardAuth = getDashboardAuth();
      if (
        response.status === 401 &&
        !retriedAfterAuthReset &&
        !isProgrammaticToolsRequest(url) &&
        dashboardAuth &&
        typeof dashboardAuth.handleUnauthorized === 'function'
      ) {
        dashboardAuth.handleUnauthorized();
        return dashboardAuth.waitForSession().then(function () {
          return performFetch(url, buildRequestOptions(opts), true);
        });
      }
      return response;
    });
  }

  /**
   * @param {string|URL} url
   * @param {RequestInit} [opts]
   * @returns {Promise<Response>}
   */
  function mementoAdminFetch(url, opts) {
    const requestOptions = buildRequestOptions(opts);
    return waitForSession().then(function () {
      return performFetch(url, requestOptions, false);
    });
  }

  global.mementoAdminFetch = mementoAdminFetch;
})(typeof window !== 'undefined' ? window : globalThis);
