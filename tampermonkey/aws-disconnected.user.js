// ==UserScript==
// @name         Mark43 RMS: AWS status banner (demo)
// @namespace    failover-demo
// @description  Demo only. Shows a red or green AWS status bar on Mark43 QA RMS. When AWS goes down, it switches to the Failover app. The button brings AWS back up.
// @match        https://m43formstest.qa.mark43.io/*
// @grant        GM_xmlhttpRequest
// @connect      failovertest-production.up.railway.app
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Demo stand-in for the fail-over controller. Dummy data only.
  const BASE = 'https://failovertest-production.up.railway.app';
  const APP_URL = BASE + '/capture';
  const RMS_URL = 'https://m43formstest.qa.mark43.io/#/reports/825622549';
  const CHECK_MS = 3000;

  let lastState = null; // 'up' | 'down' | null (not checked yet)
  let lastError = ''; // shown on the bar when a demo change fails

  function request(method, path, body, done) {
    GM_xmlhttpRequest({
      method: method,
      url: BASE + path,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      data: body ? JSON.stringify(body) : undefined,
      timeout: 4000,
      onload: function (r) { done(r.status); },
      onerror: function () { done(0); },
      ontimeout: function () { done(0); },
    });
  }

  // RMS has a fixed left sidebar. Measure it so the banner starts to its right.
  function sidebarWidth() {
    let el = document.elementFromPoint(2, 300);
    if (!el) return 0;
    while (el.parentElement && el.parentElement.getBoundingClientRect().width <= 200) {
      el = el.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.left === 0 && r.width <= 200 ? Math.round(r.width) : 0;
  }

  function bar() {
    let el = document.getElementById('demo-aws-bar');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-aws-bar';
      // Normal page flow at the very top of the body, so it pushes the RMS page down instead of covering it.
      el.style.cssText =
        'position:static;width:100%;box-sizing:border-box;display:flex;align-items:center;' +
        'gap:.75rem;flex-wrap:wrap;padding:.5rem 1rem;color:#fff;font:600 14px system-ui,sans-serif;';
      document.body.insertBefore(el, document.body.firstChild);
    }
    const w = sidebarWidth();
    el.style.marginLeft = w + 'px';
    el.style.width = 'calc(100% - ' + w + 'px)';
    return el;
  }

  function button(label, onClick) {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'padding:.35rem .8rem;border:0;border-radius:4px;background:#fff;color:#222;font:600 13px system-ui,sans-serif;cursor:pointer;';
    b.addEventListener('click', onClick);
    return b;
  }

  function render(state, justChanged) {
    const el = bar();
    el.innerHTML = '';
    const text = document.createElement('span');
    if (state === 'up') {
      el.style.background = '#1b5e20';
      text.textContent = justChanged
        ? 'AWS is back online. Switch back to Mark43 RMS.'
        : 'AWS UP. Mark43 is available.';
      el.appendChild(text);
      el.appendChild(button('Demo: take AWS down', function () { setDemo('outage'); }));
      appendError(el);
    } else {
      el.style.background = '#b00020';
      text.textContent = 'AWS DOWN. Switching to Failover.';
      el.appendChild(text);
      el.appendChild(button('Open Failover app', function () { window.open(APP_URL, '_blank', 'noopener'); }));
      el.appendChild(button('Demo: AWS is back online', function () { setDemo('normal'); }));
      appendError(el);
    }
  }

  function appendError(el) {
    if (!lastError) return;
    const note = document.createElement('span');
    note.textContent = ' ' + lastError;
    note.style.cssText = 'background:#fff;color:#b00020;padding:.2rem .5rem;border-radius:4px;';
    el.appendChild(note);
  }

  function setDemo(mode) {
    request('POST', '/mode', { mode: mode }, function (status) {
      lastError = status === 200
        ? ''
        : 'AWS change failed (HTTP ' + status + '). Check ALLOWED_ORIGIN on Railway.';
      check();
    });
  }

  function check() {
    request('GET', '/aws/health', null, function (status) {
      const state = status === 200 ? 'up' : 'down';
      const changed = state !== lastState;
      const cameBack = lastState === 'down' && state === 'up';
      lastState = state;
      render(state, cameBack);
      if (changed && state === 'down') {
        // Switch to the Failover app. Browsers may block this if the tab wasn't clicked; the button is the fallback.
        const w = window.open(APP_URL, '_blank', 'noopener');
        if (!w) {
          const note = document.createElement('span');
          note.textContent = ' (pop-up blocked: use Open Failover app)';
          bar().appendChild(note);
        }
      }
    });
  }

  check();
  setInterval(check, CHECK_MS);
})();
