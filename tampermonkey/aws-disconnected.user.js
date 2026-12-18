// ==UserScript==
// @name         Mark43 RMS: AWS disconnected (demo)
// @namespace    failover-demo
// @description  Demo only. Shows an AWS disconnected overlay on RMS when the fail-over signal says AWS is down, and points to the Failover app.
// @match        https://m43formstest.qa.mark43.io/rms/*
// @grant        GM_xmlhttpRequest
// @connect      failovertest-production.up.railway.app
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Demo stand-in for the fail-over controller signal. Dummy data only.
  const BASE = 'https://failovertest-production.up.railway.app';
  const APP_URL = BASE + '/capture';
  const CHECK_EVERY_MS = 4000;

  function showOverlay() {
    let el = document.getElementById('demo-aws-overlay');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-aws-overlay';
      el.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.75);' +
        'display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;';
      el.innerHTML =
        '<div style="background:#fff;padding:2rem;border-radius:8px;max-width:460px;text-align:center;">' +
        '<h2 style="color:#b00020;margin-top:0;">AWS disconnected</h2>' +
        '<p>Mark43 is unavailable. Continue reporting in the Failover app. Your report will be saved.</p>' +
        '<a href="' + APP_URL + '" target="_blank" rel="noopener" ' +
        'style="display:inline-block;padding:.6rem 1.2rem;background:#f0a040;color:#222;border-radius:4px;' +
        'text-decoration:none;font-weight:600;">Open Failover app</a>' +
        '<p style="font-size:.85rem;color:#666;margin-bottom:0;">Demo only. Dummy data.</p>' +
        '</div>';
      document.body.appendChild(el);
    }
    el.style.display = 'flex';
  }

  function hideOverlay() {
    const el = document.getElementById('demo-aws-overlay');
    if (el) el.style.display = 'none';
  }

  function check() {
    GM_xmlhttpRequest({
      method: 'GET',
      url: BASE + '/aws/health',
      timeout: 3000,
      onload: (r) => (r.status === 200 ? hideOverlay() : showOverlay()),
      onerror: showOverlay,
      ontimeout: showOverlay,
    });
  }

  check();
  setInterval(check, CHECK_EVERY_MS);
})();
