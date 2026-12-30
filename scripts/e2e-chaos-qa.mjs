#!/usr/bin/env node
/**
 * Forma CAD — Live Headless Chrome CDP End-to-End Chaos & UI Torture Harness
 *
 * Self-contained, zero external npm dependencies (Node 22+/26 native WebSocket + fetch).
 * Drives the real running Forma Studio through 8 brutal live-browser verification stages:
 *   1. All 11 Presets Endurance Sweep (OCCT build latency, header single-line fit, WebGL non-blank frames)
 *   2. Rapid Parameter Slider Fuzz Storm (20 rapid drags in ~1.0s, debounce/cancellation stress)
 *   3. Direct 3D Modeling + Context Menu + Undo/Redo Storm
 *   4. Design Table Variants (ConfigurationsPanel: Compact / HeavyDuty / NEMA-17)
 *   5. 2D Sketch Mode Torture (S -> Rect/Circle/Line -> draw -> Esc -> camera restore)
 *   6. Every Sidebar Tab & Simulation Engine Sweep (Params, Tree, DFM, Motion FPS, Physics/FEA, AI, Export)
 *   7. Modals & Command Palette (Blueprint SVG >50 elements, Cmd/Ctrl+K "gear", ? Shortcuts)
 *   8. Zero-Backend URL Share Link (#code=z1./u1.) Live Round-Trip
 *
 * Usage:
 *   node scripts/e2e-chaos-qa.mjs [--url http://127.0.0.1:5173/] [--port 9231] [--timeout 45000]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// CLI Argument Parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:5173/',
    port: 9231,
    timeoutMs: 45000,
    chromePath: '',
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--port=')) {
      opts.port = Number.parseInt(arg.slice('--port='.length), 10);
    } else if (arg === '--timeout' && argv[i + 1]) {
      opts.timeoutMs = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--timeout=')) {
      opts.timeoutMs = Number.parseInt(arg.slice('--timeout='.length), 10);
    } else if (arg === '--chrome' && argv[i + 1]) {
      opts.chromePath = argv[++i];
    } else if (arg.startsWith('--chrome=')) {
      opts.chromePath = arg.slice('--chrome='.length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) {
    throw new Error(`Invalid --port value: ${opts.port}`);
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 5000) {
    throw new Error(`Invalid --timeout value: ${opts.timeoutMs}`);
  }
  return opts;
}

function resolveChromeBinary(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Specified Chrome binary not found: ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(
    'Could not locate Google Chrome / Chromium binary. Pass --chrome /path/to/chrome.'
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency Chrome DevTools Protocol (CDP) Client
// ---------------------------------------------------------------------------

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;

    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = (err) => reject(new Error(`CDP WebSocket error: ${err?.message || err}`));
    });

    this.ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }

      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const fn of this.listeners) {
          try {
            fn(msg);
          } catch {
            // isolate listener exceptions
          }
        }
      }
    };

    this.ws.onclose = () => {
      this.closed = true;
      for (const [, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP socket closed while awaiting ${entry.method}`));
      }
      this.pending.clear();
    };
  }

  onEvent(handler) {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  async send(method, params = {}, timeoutMs = 30000) {
    await this.ready;
    if (this.closed) {
      throw new Error(`Cannot send ${method}: CDP connection is closed`);
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout after ${timeoutMs}ms calling ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJS(expression, timeoutMs = 30000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown evaluation exception';
      throw new Error(`evalJS exception: ${desc}`);
    }
    return res.result?.value;
  }

  async moveMouse(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x),
      y: Math.round(y),
      button: 'none',
    });
  }

  async clickAt(x, y, button = 'left') {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const buttonsMask = button === 'right' ? 2 : 1;
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: rx,
      y: ry,
      button: 'none',
    });
    await sleep(55);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rx,
      y: ry,
      button,
      buttons: buttonsMask,
      clickCount: 1,
    });
    await sleep(35);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rx,
      y: ry,
      button,
      buttons: 0,
      clickCount: 1,
    });
  }

  async rightClickAt(x, y) {
    await this.clickAt(x, y, 'right');
  }

  async keyPress(key, code, extra = {}) {
    const { modifiers = 0, text, unmodifiedText, windowsVirtualKeyCode } = extra;
    const inferredCode =
      code || (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key);
    const keyDownPayload = {
      type: 'keyDown',
      key,
      code: inferredCode,
      modifiers,
    };
    if (text !== undefined) {
      keyDownPayload.text = text;
    } else if (key.length === 1 && (modifiers & 6) === 0) {
      keyDownPayload.text = key;
    }
    if (unmodifiedText !== undefined) {
      keyDownPayload.unmodifiedText = unmodifiedText;
    }
    if (windowsVirtualKeyCode !== undefined) {
      keyDownPayload.windowsVirtualKeyCode = windowsVirtualKeyCode;
      keyDownPayload.nativeVirtualKeyCode = windowsVirtualKeyCode;
    }
    await this.send('Input.dispatchKeyEvent', keyDownPayload);
    await sleep(35);
    const keyUpPayload = {
      type: 'keyUp',
      key,
      code: inferredCode,
      modifiers,
    };
    if (windowsVirtualKeyCode !== undefined) {
      keyUpPayload.windowsVirtualKeyCode = windowsVirtualKeyCode;
      keyUpPayload.nativeVirtualKeyCode = windowsVirtualKeyCode;
    }
    await this.send('Input.dispatchKeyEvent', keyUpPayload);
  }

  async insertText(text) {
    await this.send('Input.insertText', { text });
  }

  async navigate(url, waitLoadMs = 15000) {
    const loadPromise = new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        unsub();
        clearTimeout(timer);
        resolve();
      };
      const unsub = this.onEvent((ev) => {
        if (ev.method === 'Page.loadEventFired') finish();
      });
      const timer = setTimeout(finish, waitLoadMs);
    });
    await this.send('Page.navigate', { url });
    await loadPromise;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

async function waitForChromeDebugger(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry until Chrome opens debugging port
    }
    await sleep(200);
  }
  throw new Error(`Chrome remote debugger on port ${port} did not become ready within ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Telemetry Collector (Console Errors, Page Exceptions, WebGL Warnings)
// ---------------------------------------------------------------------------

class BrowserHealthMonitor {
  constructor() {
    this.consoleErrors = [];
    this.pageExceptions = [];
    this.webglWarnings = [];
    this.currentStage = 'boot';
  }

  setStage(label) {
    this.currentStage = label;
  }

  snapshotCounts() {
    return {
      consoleErrors: this.consoleErrors.length,
      pageExceptions: this.pageExceptions.length,
      webglWarnings: this.webglWarnings.length,
    };
  }

  deltaSince(snap) {
    return {
      consoleErrors: this.consoleErrors.slice(snap.consoleErrors),
      pageExceptions: this.pageExceptions.slice(snap.pageExceptions),
      webglWarnings: this.webglWarnings.slice(snap.webglWarnings),
    };
  }

  attach(cdp) {
    return cdp.onEvent((ev) => {
      if (ev.method === 'Runtime.exceptionThrown') {
        const details = ev.params?.exceptionDetails || {};
        const text =
          details.exception?.description ||
          details.exception?.value ||
          details.text ||
          'Uncaught page exception';
        this.pageExceptions.push({
          stage: this.currentStage,
          text: String(text).slice(0, 500),
          url: details.url || '',
          line: details.lineNumber ?? null,
        });
        return;
      }

      if (ev.method === 'Runtime.consoleAPICalled') {
        const type = ev.params?.type || 'log';
        const args = ev.params?.args || [];
        const text = args
          .map((a) => {
            if (typeof a.value === 'string') return a.value;
            if (a.value !== undefined) return String(a.value);
            return a.description || a.type || '';
          })
          .join(' ')
          .trim();

        if (!text) return;

        const isWebglMsg = /webgl|gl_error|three\.webgl|context lost|shader|framebuffer/i.test(text);
        if (isWebglMsg && (type === 'warning' || type === 'error')) {
          this.webglWarnings.push({
            stage: this.currentStage,
            type,
            text: text.slice(0, 400),
          });
        }

        if (type === 'error') {
          this.consoleErrors.push({
            stage: this.currentStage,
            source: 'console.error',
            text: text.slice(0, 500),
          });
        }
        return;
      }

      if (ev.method === 'Log.entryAdded') {
        const entry = ev.params?.entry || {};
        const level = entry.level || '';
        const text = String(entry.text || '').trim();
        const url = String(entry.url || '');
        const source = String(entry.source || '');

        if (!text) return;

        // Ignore benign favicon 404 or offline Google Fonts stylesheet network failures
        const isBenignNetworkAsset =
          source === 'network' &&
          (/\/favicon\.ico(\?|$)/i.test(url) ||
            /fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(url) ||
            /favicon\.ico/i.test(text));
        if (isBenignNetworkAsset) return;

        const isWebglMsg = /webgl|gl_error|three\.webgl|context lost|shader|framebuffer/i.test(text);
        if (isWebglMsg && (level === 'warning' || level === 'error')) {
          this.webglWarnings.push({
            stage: this.currentStage,
            type: level,
            text: text.slice(0, 400),
          });
        }

        if (level === 'error') {
          this.consoleErrors.push({
            stage: this.currentStage,
            source: `log:${source || 'browser'}`,
            text: `${text}${url ? ` (${url})` : ''}`.slice(0, 500),
          });
        }
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Forma Studio Page Interaction & Verification Helpers
// ---------------------------------------------------------------------------

const OCCT_READY_REGEX = /OCCT\s*·\s*(\d+(?:\.\d+)?)\s*ms/;

function parseOcctBuildMs(statusText) {
  const m = String(statusText || '').match(OCCT_READY_REGEX);
  return m ? Number.parseFloat(m[1]) : null;
}

async function readDiagnostics(cdp) {
  return cdp.evalJS(`(() => {
    const statusEl = document.querySelector('.forma-status-pill');
    const items = Array.from(document.querySelectorAll('.forma-diag-item')).map((el) =>
      el.textContent?.replace(/\\s+/g, ' ').trim() || ''
    );
    return {
      statusText: statusEl?.textContent?.trim() || '',
      statusClass: statusEl?.className || '',
      diagnostics: items,
    };
  })()`);
}

async function waitForInitialOcctReady(cdp, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const info = await readDiagnostics(cdp);
    lastStatus = info.statusText;
    if (info.statusClass.includes('forma-status-pill--error') || /error/i.test(info.statusText)) {
      throw new Error(
        `Initial OCCT build failed (${info.statusText}): ${info.diagnostics.join(' | ') || 'no diagnostics'}`
      );
    }
    const buildMs = parseOcctBuildMs(info.statusText);
    if (
      buildMs !== null &&
      buildMs >= 0 &&
      !info.statusClass.includes('forma-status-pill--building') &&
      !info.statusText.includes('Building') &&
      !info.statusText.includes('Loading')
    ) {
      return { statusText: info.statusText, buildMs };
    }
    await sleep(150);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for initial OCCT boot (last status: "${lastStatus}")`);
}

/**
 * Installs a synchronous MutationObserver on `.forma-status-pill` BEFORE running `triggerFn`,
 * so even ultra-fast cached OCCT Worker builds (10ms) are observed reliably without race conditions.
 */
async function runAndWaitForOcctBuild(cdp, triggerFn, opts = {}) {
  const { timeoutMs = 35000, settleGraceMs = 750, verifySettledMs = 120 } = opts;

  await cdp.evalJS(`(() => {
    if (window.__formaBuildWatcher?.observer) {
      try { window.__formaBuildWatcher.observer.disconnect(); } catch {}
    }
    const pill = document.querySelector('.forma-status-pill');
    const state = {
      sawBuilding: false,
      readyAfterBuilding: false,
      errorAfterBuilding: false,
      lastStatus: pill?.textContent?.trim() || '',
      lastClass: pill?.className || '',
      lastChangeAt: performance.now(),
      transitions: 0,
      observer: null,
    };
    const inspect = () => {
      const el = document.querySelector('.forma-status-pill');
      const txt = el?.textContent?.trim() || '';
      const cls = el?.className || '';
      state.lastStatus = txt;
      state.lastClass = cls;
      state.lastChangeAt = performance.now();
      state.transitions += 1;
      const isBuilding = cls.includes('--building') || /Building|Loading/i.test(txt);
      const isError = cls.includes('--error') || /Error/i.test(txt);
      const isReady = /OCCT\\s*·\\s*\\d+(?:\\.\\d+)?\\s*ms/.test(txt) && !isBuilding && !isError;
      if (isBuilding) {
        state.sawBuilding = true;
        state.readyAfterBuilding = false;
        state.errorAfterBuilding = false;
      } else if (state.sawBuilding) {
        if (isError) state.errorAfterBuilding = true;
        else if (isReady) state.readyAfterBuilding = true;
      }
    };
    if (pill) {
      const obs = new MutationObserver(inspect);
      obs.observe(pill, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
      state.observer = obs;
    }
    window.__formaBuildWatcher = state;
  })()`);

  const startedAt = Date.now();
  try {
    await triggerFn();

    const deadline = startedAt + timeoutMs;
    while (Date.now() < deadline) {
      const st = await cdp.evalJS(`(() => {
        const w = window.__formaBuildWatcher;
        const el = document.querySelector('.forma-status-pill');
        return {
          sawBuilding: Boolean(w?.sawBuilding),
          readyAfterBuilding: Boolean(w?.readyAfterBuilding),
          errorAfterBuilding: Boolean(w?.errorAfterBuilding),
          transitions: w?.transitions || 0,
          sinceLastChangeMs: w ? performance.now() - w.lastChangeAt : 0,
          liveStatus: el?.textContent?.trim() || '',
          liveClass: el?.className || '',
        };
      })()`);

      if (st.errorAfterBuilding || st.liveClass.includes('--error') || /Error/i.test(st.liveStatus)) {
        const diag = await readDiagnostics(cdp);
        throw new Error(
          `OCCT build returned error state "${diag.statusText}": ${diag.diagnostics.join(' | ') || 'no details'}`
        );
      }

      const elapsed = Date.now() - startedAt;
      const isLiveBuilding =
        st.liveClass.includes('--building') || /Building|Loading/i.test(st.liveStatus);
      const buildMs = parseOcctBuildMs(st.liveStatus);

      if (st.readyAfterBuilding && !isLiveBuilding && buildMs !== null && st.sinceLastChangeMs >= verifySettledMs) {
        return {
          statusText: st.liveStatus,
          buildMs,
          sawBuilding: true,
          wallMs: elapsed,
        };
      }

      // Fallback when a build finished synchronously or action was an idempotent no-op
      if (!st.sawBuilding && elapsed >= settleGraceMs && !isLiveBuilding && buildMs !== null) {
        return {
          statusText: st.liveStatus,
          buildMs,
          sawBuilding: false,
          wallMs: elapsed,
        };
      }

      await sleep(60);
    }

    const diag = await readDiagnostics(cdp);
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for OCCT build (status="${diag.statusText}", diags=${JSON.stringify(diag.diagnostics)})`
    );
  } finally {
    await cdp
      .evalJS(`(() => {
        if (window.__formaBuildWatcher?.observer) {
          try { window.__formaBuildWatcher.observer.disconnect(); } catch {}
        }
      })()`)
      .catch(() => {});
  }
}

async function selectPreset(cdp, presetId, timeoutMs) {
  const current = await cdp.evalJS(
    `document.querySelector('.forma-preset-select')?.value || ''`
  );
  if (current === presetId) {
    const res = await waitForInitialOcctReady(cdp, timeoutMs);
    return { ...res, wallMs: 0, alreadySelected: true };
  }

  return runAndWaitForOcctBuild(
    cdp,
    async () => {
      const ok = await cdp.evalJS(`(() => {
        const sel = document.querySelector('.forma-preset-select');
        if (!sel) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, ${JSON.stringify(presetId)});
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      if (!ok) throw new Error(`Preset selector '.forma-preset-select' not found`);
    },
    { timeoutMs, settleGraceMs: 900 }
  );
}

async function resetCurrentPreset(cdp, timeoutMs) {
  return runAndWaitForOcctBuild(
    cdp,
    async () => {
      const clicked = await cdp.evalJS(`(() => {
        const btn = document.querySelector('button[title="Reset current design"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) throw new Error('Reset current design button not found');
    },
    { timeoutMs, settleGraceMs: 800 }
  );
}

async function clickSidebarTab(cdp, tabLabel) {
  const ok = await cdp.evalJS(`(() => {
    const tabs = Array.from(document.querySelectorAll('.forma-sidebar-tabs [role="tab"]'));
    const target = tabs.find((t) => t.textContent?.trim() === ${JSON.stringify(tabLabel)});
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!ok) throw new Error(`Sidebar tab "${tabLabel}" not found`);
  await sleep(180);
}

async function getViewportRect(cdp) {
  const rect = await cdp.evalJS(`(() => {
    const vp = document.querySelector('.forma-viewport-pane');
    if (!vp) return null;
    const r = vp.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  if (!rect || rect.w < 100 || rect.h < 100) {
    throw new Error(`Invalid viewport pane bounds: ${JSON.stringify(rect)}`);
  }
  return rect;
}

/**
 * Verifies:
 *  1) Header fits single line (`headerScrollW <= windowW`, no horizontal overflow)
 *  2) Main WebGL canvas is non-zero size with intact WebGL context (no context loss)
 *  3) Rendered compositor frame over the 3D viewport is genuinely non-blank
 */
async function verifyHeaderAndWebGL(cdp) {
  const domMetrics = await cdp.evalJS(`(() => {
    const h = document.querySelector('.forma-header');
    const hRect = h ? h.getBoundingClientRect() : null;
    const vp = document.querySelector('.forma-viewport-pane');
    const canvases = vp ? Array.from(vp.querySelectorAll('canvas')) : [];
    // Pick the main 3D WebGL canvas (largest canvas in viewport, excluding 84x84 orientation triad)
    let mainCanvas = null;
    let bestArea = -1;
    for (const c of canvases) {
      const r = c.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        mainCanvas = c;
      }
    }
    const cRect = mainCanvas ? mainCanvas.getBoundingClientRect() : null;
    const webglTracker = window.__formaQaWebgl || { contextLostCount: 0, contexts: [] };
    let anyLiveContextLost = false;
    let liveWebglCount = 0;
    for (const ref of webglTracker.contexts || []) {
      const ctx = typeof ref?.deref === 'function' ? ref.deref() : ref;
      if (ctx && typeof ctx.isContextLost === 'function') {
        liveWebglCount++;
        if (ctx.isContextLost()) anyLiveContextLost = true;
      }
    }
    return {
      windowW: window.innerWidth,
      windowH: window.innerHeight,
      headerScrollW: h ? h.scrollWidth : 99999,
      headerClientW: h ? h.clientWidth : 0,
      headerHeight: hRect ? Math.round(hRect.height) : 999,
      canvasFound: Boolean(mainCanvas),
      canvasAttrW: mainCanvas ? mainCanvas.width : 0,
      canvasAttrH: mainCanvas ? mainCanvas.height : 0,
      canvasRect: cRect
        ? { x: Math.round(cRect.left), y: Math.round(cRect.top), w: Math.round(cRect.width), h: Math.round(cRect.height) }
        : null,
      contextLostCount: webglTracker.contextLostCount || 0,
      anyLiveContextLost,
      liveWebglCount,
    };
  })()`);

  if (domMetrics.headerScrollW > domMetrics.windowW) {
    throw new Error(
      `Header horizontal overflow: headerScrollW=${domMetrics.headerScrollW} > windowW=${domMetrics.windowW}`
    );
  }
  if (domMetrics.headerScrollW > domMetrics.headerClientW + 1) {
    throw new Error(
      `Header internal overflow: headerScrollW=${domMetrics.headerScrollW} > headerClientW=${domMetrics.headerClientW}`
    );
  }
  if (domMetrics.headerHeight > 56) {
    throw new Error(`Header wrapped past single line: height=${domMetrics.headerHeight}px`);
  }
  if (!domMetrics.canvasFound || !domMetrics.canvasRect) {
    throw new Error('Main WebGL canvas not found inside .forma-viewport-pane');
  }
  if (
    domMetrics.canvasAttrW <= 0 ||
    domMetrics.canvasAttrH <= 0 ||
    domMetrics.canvasRect.w < 200 ||
    domMetrics.canvasRect.h < 200
  ) {
    throw new Error(
      `WebGL canvas collapsed or zero-sized: attr=${domMetrics.canvasAttrW}x${domMetrics.canvasAttrH}, rect=${domMetrics.canvasRect.w}x${domMetrics.canvasRect.h}`
    );
  }
  if (domMetrics.contextLostCount > 0 || domMetrics.anyLiveContextLost) {
    throw new Error(
      `WebGL context lost detected (events=${domMetrics.contextLostCount}, liveLost=${domMetrics.anyLiveContextLost})`
    );
  }

  // Capture a clipped screenshot of the central 3D canvas area via CDP compositor
  // (works reliably even when Three.js WebGLRenderer has preserveDrawingBuffer: false)
  const cr = domMetrics.canvasRect;
  const insetX = Math.round(cr.w * 0.12);
  const insetY = Math.round(cr.h * 0.14);
  const clipW = Math.max(64, cr.w - insetX * 2);
  const clipH = Math.max(64, cr.h - insetY * 2);

  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: cr.x + insetX,
      y: cr.y + insetY,
      width: clipW,
      height: clipH,
      scale: 0.25,
    },
  });

  if (!shot?.data || shot.data.length < 100) {
    throw new Error('Empty compositor screenshot returned for WebGL viewport');
  }

  const pixelStats = await cdp.evalJS(`(async () => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + ${JSON.stringify(shot.data)};
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth || 1;
    c.height = img.naturalHeight || 1;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    const total = width * height;
    const bgR = data[0], bgG = data[1], bgB = data[2];
    const buckets = new Set();
    let nonBg = 0;
    let sumLuma = 0;
    let sumLumaSq = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 18) {
        nonBg++;
      }
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumLuma += luma;
      sumLumaSq += luma * luma;
    }
    const mean = sumLuma / Math.max(1, total);
    const variance = Math.max(0, sumLumaSq / Math.max(1, total) - mean * mean);
    return {
      width,
      height,
      distinctBuckets: buckets.size,
      nonBgRatio: nonBg / Math.max(1, total),
      lumaStdDev: Math.sqrt(variance),
    };
  })()`);

  if (
    pixelStats.distinctBuckets < 6 ||
    pixelStats.nonBgRatio < 0.008 ||
    pixelStats.lumaStdDev < 1.2
  ) {
    throw new Error(
      `WebGL viewport appears blank/uniform: distinctBuckets=${pixelStats.distinctBuckets}, nonBgRatio=${(pixelStats.nonBgRatio * 100).toFixed(2)}%, lumaStdDev=${pixelStats.lumaStdDev.toFixed(2)}`
    );
  }

  return {
    ...domMetrics,
    ...pixelStats,
  };
}

async function captureTriadPixels(cdp) {
  return cdp.evalJS(`(() => {
    const triad = document.querySelector('.forma-viewport-pane canvas[title*="X / Y / Z"]');
    if (!triad || triad.width === 0 || triad.height === 0) return null;
    const ctx = triad.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const img = ctx.getImageData(0, 0, triad.width, triad.height);
    // Downsample stride by 2 pixels to keep IPC compact while preserving exact axis signature
    const out = [];
    for (let i = 0; i < img.data.length; i += 8) {
      out.push(img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]);
    }
    return out;
  })()`);
}

function meanAbsPixelDiff(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return -1;
  }
  let sum = 0;
  let activeChannels = 0;
  for (let i = 0; i < a.length; i += 4) {
    // Only compare pixels where at least one snapshot drew part of the orientation triad
    if (a[i + 3] > 10 || b[i + 3] > 10) {
      sum +=
        Math.abs(a[i] - b[i]) +
        Math.abs(a[i + 1] - b[i + 1]) +
        Math.abs(a[i + 2] - b[i + 2]) +
        Math.abs(a[i + 3] - b[i + 3]);
      activeChannels += 4;
    }
  }
  if (activeChannels === 0) return 0;
  return sum / activeChannels;
}

async function blurActiveElement(cdp) {
  await cdp.evalJS(`(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  })()`);
}

// ---------------------------------------------------------------------------
// 8 Live-Browser Verification Stages
// ---------------------------------------------------------------------------

async function runStage1PresetsSweep(cdp, opts, state) {
  const presets = await cdp.evalJS(`(() => {
    const sel = document.querySelector('.forma-preset-select');
    if (!sel) return [];
    return Array.from(sel.options)
      .filter((o) => o.value && o.value !== 'custom-blank')
      .map((o) => ({ id: o.value, name: o.textContent?.trim() || o.value }));
  })()`);

  if (presets.length < 11) {
    throw new Error(`Expected all 11 presets in .forma-preset-select, found ${presets.length}`);
  }

  const results = [];
  for (const preset of presets) {
    const build = await selectPreset(cdp, preset.id, opts.timeoutMs);
    // Allow Three.js RAF loop to upload meshes & render frames
    await sleep(260);

    const status = await readDiagnostics(cdp);
    const parsedMs = parseOcctBuildMs(status.statusText);
    if (parsedMs === null || /Error/i.test(status.statusText)) {
      throw new Error(
        `Preset "${preset.id}" status pill invalid: "${status.statusText}" (${status.diagnostics.join('; ')})`
      );
    }

    const health = await verifyHeaderAndWebGL(cdp);
    results.push({
      id: preset.id,
      name: preset.name,
      buildMs: parsedMs,
      headerScrollW: health.headerScrollW,
      windowW: health.windowW,
      canvasSize: `${health.canvasRect.w}x${health.canvasRect.h}`,
      distinctBuckets: health.distinctBuckets,
      nonBgPct: Number((health.nonBgRatio * 100).toFixed(1)),
      pass: true,
    });
  }

  state.presetResults = results;
  const maxMs = Math.max(...results.map((r) => r.buildMs));
  const avgMs = Math.round(results.reduce((s, r) => s + r.buildMs, 0) / results.length);
  return `${results.length}/${results.length} presets built (avg ${avgMs}ms, max ${maxMs}ms, 0 header overflow, all WebGL frames live)`;
}

async function runStage2SliderFuzzStorm(cdp, opts) {
  await selectPreset(cdp, 'motor-mount', opts.timeoutMs);
  await clickSidebarTab(cdp, 'Params');

  // 20 rapid slider drags across plate_w, plate_t, corner_r, pilot_d (~50ms apart = ~1.0s)
  // Every intermediate combination stays geometrically valid for OpenCASCADE on motor-mount.
  const fuzzEvents = [
    ['plate_w', 50],
    ['plate_t', 7],
    ['corner_r', 3],
    ['pilot_d', 19],
    ['plate_w', 58],
    ['plate_t', 10],
    ['corner_r', 6],
    ['pilot_d', 24],
    ['plate_w', 66],
    ['plate_t', 14],
    ['corner_r', 8],
    ['pilot_d', 27],
    ['plate_w', 72],
    ['plate_t', 9],
    ['corner_r', 4],
    ['pilot_d', 21],
    ['plate_w', 62],
    ['plate_t', 11],
    ['corner_r', 6],
    ['pilot_d', 25],
  ];

  const finalExpected = {
    plate_w: 62,
    plate_t: 11,
    corner_r: 6,
    pilot_d: 25,
  };

  let fuzzDurationMs = 0;

  const buildResult = await runAndWaitForOcctBuild(
    cdp,
    async () => {
      const storm = await cdp.evalJS(`(async () => {
        const events = ${JSON.stringify(fuzzEvents)};
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const missing = [];
        for (const [name] of events.slice(0, 4)) {
          if (!document.getElementById('param-slider-' + name)) missing.push(name);
        }
        if (missing.length > 0) {
          throw new Error('Missing parameter sliders: ' + missing.join(', '));
        }
        const t0 = performance.now();
        for (let i = 0; i < events.length; i++) {
          const [name, val] = events[i];
          const slider = document.getElementById('param-slider-' + name);
          if (!slider) throw new Error('Slider vanished mid-storm: ' + name);
          setter.call(slider, String(val));
          slider.dispatchEvent(new Event('input', { bubbles: true }));
          slider.dispatchEvent(new Event('change', { bubbles: true }));
          if (i < events.length - 1) {
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        return { elapsedMs: Math.round(performance.now() - t0), count: events.length };
      })()`);
      fuzzDurationMs = storm.elapsedMs;
    },
    { timeoutMs: opts.timeoutMs, settleGraceMs: 1200, verifySettledMs: 350 }
  );

  // Extra stability settle check so no late debounced worker result is still in flight
  await sleep(350);
  const diag = await readDiagnostics(cdp);
  const settledMs = parseOcctBuildMs(diag.statusText);
  if (settledMs === null || /Error/i.test(diag.statusText)) {
    throw new Error(`Post-fuzz OCCT status invalid: "${diag.statusText}"`);
  }

  // Verify BOTH CodeMirror editor DOM and persisted code match ALL 4 final slider values
  const codeCheck = await cdp.evalJS(`(() => {
    const cmLines = Array.from(document.querySelectorAll('.cm-content .cm-line'))
      .map((el) => el.textContent || '')
      .join('\\n');
    const stored = localStorage.getItem('forma.studio.code.v1') || '';
    const sliders = {};
    for (const name of ['plate_w', 'plate_t', 'corner_r', 'pilot_d']) {
      const el = document.getElementById('param-slider-' + name);
      sliders[name] = el ? parseFloat(el.value) : null;
    }
    return { cmLines, stored, sliders };
  })()`);

  for (const [paramName, expectedVal] of Object.entries(finalExpected)) {
    const re = new RegExp(`param\\s+${paramName}\\s*=\\s*${expectedVal}mm\\b`);
    if (!re.test(codeCheck.stored)) {
      throw new Error(
        `Editor stored code did not match final ${paramName}=${expectedVal}mm (slider=${codeCheck.sliders[paramName]})`
      );
    }
    if (!re.test(codeCheck.cmLines)) {
      throw new Error(
        `CodeMirror visible DOM did not reflect final ${paramName}=${expectedVal}mm`
      );
    }
    if (codeCheck.sliders[paramName] !== expectedVal) {
      throw new Error(
        `Slider #param-slider-${paramName} value mismatch: got ${codeCheck.sliders[paramName]}, expected ${expectedVal}`
      );
    }
  }

  return `20 rapid drags in ${fuzzDurationMs}ms -> settled OCCT ${buildResult.buildMs}ms, all 4 params synced to editor`;
}

async function runStage3DirectModelingAndUndoStorm(cdp, opts) {
  await resetCurrentPreset(cdp, opts.timeoutMs);
  await blurActiveElement(cdp);

  // Ensure deterministic isometric framing before picking center 3D face
  await cdp.evalJS(`(() => {
    const btns = Array.from(document.querySelectorAll('.forma-viewport-pane button'));
    const iso = btns.find((b) => b.textContent?.trim() === 'Iso');
    if (iso) iso.click();
  })()`);
  await sleep(480);

  // 1. Dismiss onboarding banner if visible
  const onboardingDismissed = await cdp.evalJS(`(() => {
    const btn = document.querySelector('button[aria-label="Dismiss Quickstart"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (onboardingDismissed) await sleep(160);

  // 2. Click center 3D planar face -> verify Stage-1 selection pill appears
  const vp = await getViewportRect(cdp);
  const candidateOffsets = [
    [0.52, 0.48],
    [0.43, 0.52],
    [0.58, 0.52],
    [0.45, 0.44],
    [0.56, 0.44],
    [0.50, 0.39],
    [0.48, 0.58],
    [0.39, 0.50],
    [0.61, 0.50],
  ];

  let facePoint = null;
  let selectionPillText = '';

  for (const [fx, fy] of candidateOffsets) {
    const px = Math.round(vp.x + vp.w * fx);
    const py = Math.round(vp.y + vp.h * fy);
    await cdp.clickAt(px, py);
    await sleep(240);

    const check = await cdp.evalJS(`(() => {
      const bar = document.querySelector('.forma-action-bar-wrap');
      const clearBtn = bar?.querySelector('button[aria-label="Clear selection"]');
      const text = bar?.textContent?.replace(/\\s+/g, ' ').trim() || '';
      const isPlanarFace = Boolean(clearBtn) && text.includes('Push/Pull') && text.includes('Sketch');
      return { isPlanarFace, hasSelection: Boolean(clearBtn), text };
    })()`);

    if (check.isPlanarFace) {
      facePoint = { x: px, y: py };
      selectionPillText = check.text;
      break;
    }
  }

  if (!facePoint) {
    throw new Error('Could not select a planar 3D face on motor-mount near viewport center');
  }

  // 3. Right-click face -> verify context menu renders inside viewport bounds
  await cdp.rightClickAt(facePoint.x, facePoint.y);
  await sleep(240);

  const menuCheck = await cdp.evalJS(`(() => {
    const menu = document.querySelector('[role="menu"]');
    if (!menu) return { visible: false };
    const r = menu.getBoundingClientRect();
    const items = menu.querySelectorAll('[role="menuitem"]').length;
    return {
      visible: true,
      items,
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      windowW: window.innerWidth,
      windowH: window.innerHeight,
      inBounds: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
    };
  })()`);

  if (!menuCheck.visible || menuCheck.items < 4) {
    throw new Error(`Right-click context menu failed to open properly: ${JSON.stringify(menuCheck)}`);
  }
  if (!menuCheck.inBounds) {
    throw new Error(
      `Context menu overflowed viewport bounds: rect=[${menuCheck.left},${menuCheck.top},${menuCheck.right},${menuCheck.bottom}] vs ${menuCheck.windowW}x${menuCheck.windowH}`
    );
  }

  // 4. Press Escape -> verify context menu closes
  await cdp.keyPress('Escape', 'Escape');
  await sleep(180);

  const menuStillOpen = await cdp.evalJS(`Boolean(document.querySelector('[role="menu"]'))`);
  if (menuStillOpen) {
    throw new Error('Context menu did not close on Escape');
  }

  // 5. Re-click face -> press 'f' -> verify Stage-2 Fillet controls appear
  await cdp.clickAt(facePoint.x, facePoint.y);
  await sleep(240);
  await blurActiveElement(cdp);
  await cdp.keyPress('f', 'KeyF');
  await sleep(240);

  const filletStage2 = await cdp.evalJS(`(() => {
    const bar = document.querySelector('.forma-action-bar-wrap');
    const text = bar?.textContent?.replace(/\\s+/g, ' ').trim() || '';
    const hasRange = Boolean(bar?.querySelector('input[type="range"]'));
    const hasNumber = Boolean(bar?.querySelector('input[type="number"]'));
    const hasApply = Array.from(bar?.querySelectorAll('button') || []).some(
      (b) => b.textContent?.trim() === 'Apply'
    );
    return {
      ok: /fillet/i.test(text) && hasRange && hasNumber && hasApply,
      text,
      hasRange,
      hasNumber,
      hasApply,
    };
  })()`);

  if (!filletStage2.ok) {
    throw new Error(`Stage-2 fillet controls did not expand after pressing 'f': ${JSON.stringify(filletStage2)}`);
  }

  // 6. Switch to Push/Pull (guaranteed clean planar face extrusion on any motor-mount planar face),
  //    set +4mm, click Apply -> wait for OCCT rebuild!
  const enteredPushPull = await cdp.evalJS(`(() => {
    const bar = document.querySelector('.forma-action-bar-wrap');
    const back = bar?.querySelector('button[title="Back to tool strip"]');
    if (back) back.click();
    return Boolean(back);
  })()`);
  if (!enteredPushPull) {
    throw new Error('Could not click Back button from Stage-2 fillet strip');
  }
  await sleep(160);

  const openedPushPull = await cdp.evalJS(`(() => {
    const bar = document.querySelector('.forma-action-bar-wrap');
    const btn = Array.from(bar?.querySelectorAll('button') || []).find((b) =>
      b.textContent?.includes('Push/Pull')
    );
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!openedPushPull) {
    throw new Error('Could not open Push/Pull Stage-2 controls on selected planar face');
  }
  await sleep(160);

  const codeBeforeApply = await cdp.evalJS(`localStorage.getItem('forma.studio.code.v1') || ''`);

  const applyBuild = await runAndWaitForOcctBuild(
    cdp,
    async () => {
      const applied = await cdp.evalJS(`(() => {
        const bar = document.querySelector('.forma-action-bar-wrap');
        if (!bar) return false;
        const numInput = bar.querySelector('input[type="number"]');
        if (numInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(numInput, '4');
          numInput.dispatchEvent(new Event('input', { bubbles: true }));
          numInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const applyBtn = Array.from(bar.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === 'Apply'
        );
        if (!applyBtn) return false;
        applyBtn.click();
        return true;
      })()`);
      if (!applied) throw new Error('Push/Pull Apply button not found');
    },
    { timeoutMs: opts.timeoutMs, settleGraceMs: 1000 }
  );

  const codeAfterApply = await cdp.evalJS(`localStorage.getItem('forma.studio.code.v1') || ''`);
  if (codeAfterApply === codeBeforeApply || !codeAfterApply.includes('extrude_face(')) {
    throw new Error('Direct Push/Pull Apply did not rewrite .forma code with extrude_face()');
  }

  // 7. Undo / Redo Storm (Undo -> verify reverted -> Redo -> verify restored -> Undo back to clean)
  const undoBuild1 = await runAndWaitForOcctBuild(
    cdp,
    async () => {
      const ok = await cdp.evalJS(`(() => {
        const btn = document.querySelector('button[title="Undo (⌘/Ctrl+Z)"]');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      if (!ok) throw new Error('Undo button missing or disabled after direct modeling Apply');
    },
    { timeoutMs: opts.timeoutMs, settleGraceMs: 900 }
  );

  const codeAfterUndo = await cdp.evalJS(`localStorage.getItem('forma.studio.code.v1') || ''`);
  if (codeAfterUndo !== codeBeforeApply) {
    throw new Error('Undo did not restore pre-Apply .forma source code');
  }

  const redoBuild = await runAndWaitForOcctBuild(
    cdp,
    async () => {
      const ok = await cdp.evalJS(`(() => {
        const btn = document.querySelector('button[title="Redo (⌘/Ctrl+Shift+Z)"]');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      if (!ok) throw new Error('Redo button missing or disabled after Undo');
    },
    { timeoutMs: opts.timeoutMs, settleGraceMs: 900 }
  );

  const codeAfterRedo = await cdp.evalJS(`localStorage.getItem('forma.studio.code.v1') || ''`);
  if (codeAfterRedo !== codeAfterApply) {
    throw new Error('Redo did not re-apply direct modeling operation');
  }

  // Undo back to clean motor-mount
  await runAndWaitForOcctBuild(
    cdp,
    async () => {
      await cdp.evalJS(`document.querySelector('button[title="Undo (⌘/Ctrl+Z)"]')?.click()`);
    },
    { timeoutMs: opts.timeoutMs, settleGraceMs: 900 }
  );

  return `face pill="${selectionPillText.slice(0, 28)}…", menu ${menuCheck.items} items in-bounds, F fillet + Push/Pull (${applyBuild.buildMs}ms) + Undo (${undoBuild1.buildMs}ms) + Redo (${redoBuild.buildMs}ms)`;
}

async function runStage4DesignTableVariants(cdp, opts) {
  await selectPreset(cdp, 'motor-mount', opts.timeoutMs);
  await resetCurrentPreset(cdp, opts.timeoutMs);
  await clickSidebarTab(cdp, 'Params');

  const variants = [
    { name: 'Compact', expectedPlateW: '44mm' },
    { name: 'HeavyDuty', expectedPlateW: '68mm' },
    { name: 'NEMA-17', expectedPlateW: '54mm' },
  ];

  const timings = [];

  for (const v of variants) {
    const build = await runAndWaitForOcctBuild(
      cdp,
      async () => {
        const clicked = await cdp.evalJS(`(() => {
          const group = document.querySelector('[role="group"][aria-label=${JSON.stringify(`Configuration ${v.name}`)}]');
          const btn = group?.querySelector('button');
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        if (!clicked) {
          throw new Error(`Configuration button "${v.name}" not found in ConfigurationsPanel`);
        }
      },
      { timeoutMs: opts.timeoutMs, settleGraceMs: 900 }
    );

    const code = await cdp.evalJS(`localStorage.getItem('forma.studio.code.v1') || ''`);
    const re = new RegExp(`param\\s+plate_w\\s*=\\s*${v.expectedPlateW}\\b`);
    if (!re.test(code)) {
      throw new Error(
        `Configuration "${v.name}" did not apply plate_w=${v.expectedPlateW} to .forma code`
      );
    }
    timings.push(`${v.name}:${build.buildMs}ms`);
  }

  return `3 variants rebuilt cleanly (${timings.join(', ')})`;
}

async function runStage5SketchModeTorture(cdp) {
  // Ensure clean 3D state (no active selection or focused text input)
  await blurActiveElement(cdp);
  await cdp.keyPress('Escape', 'Escape');
  await sleep(180);

  // Align camera to Iso so pre-sketch orientation is strongly distinct from top-down XY sketch
  await cdp.evalJS(`(() => {
    const btns = Array.from(document.querySelectorAll('.forma-viewport-pane button'));
    const iso = btns.find((b) => b.textContent?.trim() === 'Iso');
    if (iso) iso.click();
  })()`);
  await sleep(480);

  const triadBefore = await captureTriadPixels(cdp);
  const hudVisibleBefore = await cdp.evalJS(`(() => {
    return Array.from(document.querySelectorAll('.forma-viewport-pane button')).some(
      (b) => b.textContent?.trim() === 'Iso'
    );
  })()`);
  if (!hudVisibleBefore) {
    throw new Error('Top-right 3D camera HUD not visible before entering Sketch Mode');
  }

  // Enter Sketch Mode via 's' hotkey
  await blurActiveElement(cdp);
  await cdp.keyPress('s', 'KeyS');
  await sleep(680);

  const sketchEntered = await cdp.evalJS(
    `Boolean(document.querySelector('[role="toolbar"][aria-label="2D Sketch Toolbar"]'))`
  );
  if (!sketchEntered) {
    throw new Error('2D Sketch Toolbar did not appear after pressing "s"');
  }

  const triadDuring = await captureTriadPixels(cdp);
  const vp = await getViewportRect(cdp);

  const clickSketchTool = async (titleAttr) => {
    const ok = await cdp.evalJS(`(() => {
      const tb = document.querySelector('[role="toolbar"][aria-label="2D Sketch Toolbar"]');
      const btn = tb?.querySelector('button[title=${JSON.stringify(titleAttr)}]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) throw new Error(`Sketch tool button "${titleAttr}" not found`);
    await sleep(120);
  };

  // 1. Rect tool -> click 2 points on canvas to draw a closed rectangle
  await clickSketchTool('Rect (R)');
  await cdp.clickAt(vp.x + vp.w * 0.36, vp.y + vp.h * 0.38);
  await sleep(120);
  await cdp.moveMouse(vp.x + vp.w * 0.50, vp.y + vp.h * 0.52);
  await sleep(100);
  await cdp.clickAt(vp.x + vp.w * 0.50, vp.y + vp.h * 0.52);
  await sleep(220);

  const afterRect = await cdp.evalJS(`(() => {
    const bar = document.querySelector('[role="region"][aria-label^="Finish Sketch"]');
    return bar?.textContent?.replace(/\\s+/g, ' ').trim() || '';
  })()`);
  if (!afterRect.includes('1 profile')) {
    throw new Error(`Expected 1 drawn Rect profile in Sketch Mode, got finish bar: "${afterRect}"`);
  }

  // 2. Circle tool -> click 2 points on canvas to draw a circle
  await clickSketchTool('Circle (C)');
  await cdp.clickAt(vp.x + vp.w * 0.62, vp.y + vp.h * 0.45);
  await sleep(120);
  await cdp.moveMouse(vp.x + vp.w * 0.68, vp.y + vp.h * 0.51);
  await sleep(100);
  await cdp.clickAt(vp.x + vp.w * 0.68, vp.y + vp.h * 0.51);
  await sleep(220);

  const afterCircle = await cdp.evalJS(`(() => {
    const bar = document.querySelector('[role="region"][aria-label^="Finish Sketch"]');
    return bar?.textContent?.replace(/\\s+/g, ' ').trim() || '';
  })()`);
  if (!afterCircle.includes('2 profiles')) {
    throw new Error(`Expected 2 profiles after drawing Circle, got finish bar: "${afterCircle}"`);
  }

  // 3. Line tool -> click 2 points to verify polyline drafting works cleanly
  await clickSketchTool('Line (L)');
  await cdp.clickAt(vp.x + vp.w * 0.30, vp.y + vp.h * 0.60);
  await sleep(110);
  await cdp.clickAt(vp.x + vp.w * 0.40, vp.y + vp.h * 0.65);
  await sleep(140);

  // Exit cleanly with Escape (1st Esc cancels active Line draft, 2nd Esc exits Sketch Mode)
  await cdp.keyPress('Escape', 'Escape');
  await sleep(180);
  const stillInSketch = await cdp.evalJS(
    `Boolean(document.querySelector('[role="toolbar"][aria-label="2D Sketch Toolbar"]'))`
  );
  if (stillInSketch) {
    await cdp.keyPress('Escape', 'Escape');
  }

  // Wait for smooth camera restore transition (360ms + OrbitControls damping)
  await sleep(720);

  const exitedCleanly = await cdp.evalJS(`(() => {
    const toolbar = document.querySelector('[role="toolbar"][aria-label="2D Sketch Toolbar"]');
    const isoBtn = Array.from(document.querySelectorAll('.forma-viewport-pane button')).some(
      (b) => b.textContent?.trim() === 'Iso'
    );
    return { toolbarGone: !toolbar, hudRestored: isoBtn };
  })()`);

  if (!exitedCleanly.toolbarGone || !exitedCleanly.hudRestored) {
    throw new Error(`Sketch Mode did not exit cleanly: ${JSON.stringify(exitedCleanly)}`);
  }

  const triadAfter = await captureTriadPixels(cdp);
  const diffEnter = meanAbsPixelDiff(triadBefore, triadDuring);
  const diffRestore = meanAbsPixelDiff(triadBefore, triadAfter);

  if (diffEnter >= 0 && diffRestore >= 0) {
    if (diffEnter < 12) {
      throw new Error(`Camera did not rotate onto XY sketch plane (triad active Δ=${diffEnter.toFixed(1)})`);
    }
    if (diffRestore > Math.max(18, diffEnter * 0.45)) {
      throw new Error(
        `Camera did not restore to pre-sketch 3D pose (enterΔ=${diffEnter.toFixed(1)}, restoreΔ=${diffRestore.toFixed(1)})`
      );
    }
  }

  return `drew Rect + Circle + Line, exited cleanly via Esc, camera restored (triad Δ enter=${diffEnter.toFixed(1)} -> restore=${diffRestore.toFixed(1)})`;
}

async function runStage6SidebarAndSimSweep(cdp, opts, state) {
  // 1. Visit Params tab
  await clickSidebarTab(cdp, 'Params');
  const hasParams = await cdp.evalJS(`Boolean(document.querySelector('.forma-param-panel'))`);
  if (!hasParams) throw new Error('Params panel failed to render');

  // 2. Visit Tree tab
  await clickSidebarTab(cdp, 'Tree');
  const treeOk = await cdp.evalJS(`(() => {
    const ft = document.querySelector('.forma-ft');
    return Boolean(ft && ft.textContent && ft.textContent.trim().length > 10);
  })()`);
  if (!treeOk) throw new Error('Feature Tree panel failed to render');

  // 3. Switch to spur-gearbox (5-part assembly!) so DFM Explode Slider & Gear Motion both shine
  await selectPreset(cdp, 'spur-gearbox', opts.timeoutMs);
  await sleep(250);

  // 4. Sim -> DFM (change material to Al 6061, drag Explode slider)
  await clickSidebarTab(cdp, 'Sim');
  await cdp.evalJS(`(() => {
    const btns = Array.from(document.querySelectorAll('.forma-sidebar-content button'));
    const dfm = btns.find((b) => b.textContent?.trim() === 'DFM');
    if (dfm) dfm.click();
  })()`);
  await sleep(200);

  const dfmCheck = await cdp.evalJS(`(() => {
    const matSel = document.querySelector('select[aria-label="Engineering Material"]');
    if (!matSel) return { ok: false, reason: 'Material select not found' };
    const selSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    selSetter.call(matSel, 'al6061');
    matSel.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: matSel.value === 'al6061', value: matSel.value };
  })()`);
  if (!dfmCheck.ok) {
    throw new Error(`DFM material switch to Al 6061 failed: ${JSON.stringify(dfmCheck)}`);
  }
  await sleep(160);

  const explodeCheck = await cdp.evalJS(`(() => {
    const sidebar = document.querySelector('.forma-sidebar-content');
    const slider = sidebar?.querySelector('input[type="range"][max="1"]');
    if (!slider) return { ok: false, reason: 'Explode slider not rendered on spur-gearbox' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(slider, '0.5');
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: parseFloat(slider.value) };
  })()`);
  if (!explodeCheck.ok) {
    throw new Error(`DFM Explode slider test failed: ${JSON.stringify(explodeCheck)}`);
  }
  await sleep(220);

  const explodeRendered50 = await cdp.evalJS(
    `(document.querySelector('.forma-sidebar-content')?.textContent || '').includes('50%')`
  );
  if (!explodeRendered50) {
    throw new Error('DFM Explode slider did not update readout to 50%');
  }

  // Reset explode back to 0% before Motion
  await cdp.evalJS(`(() => {
    const slider = document.querySelector('.forma-sidebar-content input[type="range"][max="1"]');
    if (!slider) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(slider, '0');
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(150);

  // 5. Sim -> Motion (start 60fps Simulate on spur-gearbox, measure RAF FPS >= 20fps, stop)
  const motionSubTabClicked = await cdp.evalJS(`(() => {
    const btns = Array.from(document.querySelectorAll('.forma-sidebar-content button'));
    const motion = btns.find((b) => b.textContent?.trim() === 'Motion');
    if (!motion) return false;
    motion.click();
    return true;
  })()`);
  if (!motionSubTabClicked) throw new Error('Sim -> Motion sub-tab button not found');
  await sleep(200);

  const hasGearTrain = await cdp.evalJS(
    `(document.querySelector('.forma-sidebar-content')?.textContent || '').includes('Gear Train')`
  );
  if (!hasGearTrain) {
    throw new Error('Motion panel did not auto-detect Gear Train on spur-gearbox');
  }

  const startedMotion = await cdp.evalJS(`(() => {
    const btn = document.querySelector('button[aria-label="Start simulation"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!startedMotion) throw new Error('Motion Simulate button not found');

  // Measure live requestAnimationFrame FPS over 1000ms while gears animate
  const fpsStats = await cdp.evalJS(`new Promise((resolve) => {
    let frames = 0;
    const start = performance.now();
    const tick = (now) => {
      frames++;
      const elapsed = now - start;
      if (elapsed >= 1000) {
        resolve({ frames, elapsedMs: Math.round(elapsed), fps: (frames * 1000) / elapsed });
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  })`);

  state.measuredFps = Number(fpsStats.fps.toFixed(1));

  const motionClockText = await cdp.evalJS(`(() => {
    const txt = document.querySelector('.forma-sidebar-content')?.textContent || '';
    const m = txt.match(/t\\s*=\\s*(\\d+\\.\\d+)s/);
    return m ? parseFloat(m[1]) : 0;
  })()`);

  // Stop & reset motion cleanly
  await cdp.evalJS(`(() => {
    document.querySelector('button[aria-label="Pause simulation"]')?.click();
    document.querySelector('button[aria-label="Reset simulation time"]')?.click();
  })()`);
  await sleep(160);

  if (fpsStats.fps < 20) {
    throw new Error(
      `Headless Motion simulation FPS too low: ${fpsStats.fps.toFixed(1)} fps < 20 fps threshold (${fpsStats.frames} frames in ${fpsStats.elapsedMs}ms)`
    );
  }
  if (motionClockText < 0.05) {
    throw new Error(`Motion simulation clock did not advance (t=${motionClockText}s)`);
  }

  // 6. Sim -> Physics (click Drop / Simulate, toggle Show 3D Stress Heatmap ON/OFF)
  const physicsSubTabClicked = await cdp.evalJS(`(() => {
    const btns = Array.from(document.querySelectorAll('.forma-sidebar-content button'));
    const phys = btns.find((b) => b.textContent?.trim() === 'Physics');
    if (!phys) return false;
    phys.click();
    return true;
  })()`);
  if (!physicsSubTabClicked) throw new Error('Sim -> Physics sub-tab button not found');
  await sleep(200);

  const dropStarted = await cdp.evalJS(`(() => {
    const btn = document.querySelector('button[aria-label="Run rigid-body drop simulation"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!dropStarted) throw new Error('Physics Drop / Simulate button not found');
  await sleep(520);

  await cdp.evalJS(`document.querySelector('button[aria-label="Reset physics simulation"]')?.click()`);
  await sleep(160);

  const toggleHeatmap = async () =>
    cdp.evalJS(`(() => {
      const btns = Array.from(document.querySelectorAll('.forma-sidebar-content button'));
      const btn = btns.find((b) => b.textContent?.includes('Show 3D Stress Heatmap'));
      if (!btn) return null;
      btn.click();
      return btn.getAttribute('aria-pressed');
    })()`);

  await toggleHeatmap();
  await sleep(340);
  const heatOn = await cdp.evalJS(`(() => {
    const btn = Array.from(document.querySelectorAll('.forma-sidebar-content button')).find((b) =>
      b.textContent?.includes('Show 3D Stress Heatmap')
    );
    return btn?.getAttribute('aria-pressed') === 'true';
  })()`);
  if (!heatOn) throw new Error('3D Stress Heatmap failed to toggle ON');

  await toggleHeatmap();
  await sleep(220);
  const heatOff = await cdp.evalJS(`(() => {
    const btn = Array.from(document.querySelectorAll('.forma-sidebar-content button')).find((b) =>
      b.textContent?.includes('Show 3D Stress Heatmap')
    );
    return btn?.getAttribute('aria-pressed') === 'false';
  })()`);
  if (!heatOff) throw new Error('3D Stress Heatmap failed to toggle OFF');

  // 7. Visit AI tab
  await clickSidebarTab(cdp, 'AI');
  const aiOk = await cdp.evalJS(
    `Boolean(document.querySelector('section.forma-ai-panel[aria-label="AI Co-Designer"]'))`
  );
  if (!aiOk) throw new Error('AI Co-Designer panel (section.forma-ai-panel) failed to render');

  // 8. Switch to sheet-metal-bracket & visit Export tab -> verify Sheet-Metal Flat Pattern card
  await selectPreset(cdp, 'sheet-metal-bracket', opts.timeoutMs);
  await clickSidebarTab(cdp, 'Export');
  await sleep(200);

  const flatPatternCheck = await cdp.evalJS(`(() => {
    const insp = document.querySelector('.forma-inspector');
    const text = insp?.textContent || '';
    const hasCard = text.includes('Sheet-Metal Flat Pattern');
    const hasFlatSvg = text.includes('Flat SVG');
    const hasFlatDxf = text.includes('Flat DXF');
    return { hasInspector: Boolean(insp), hasCard, hasFlatSvg, hasFlatDxf };
  })()`);
  if (!flatPatternCheck.hasInspector || !flatPatternCheck.hasCard || !flatPatternCheck.hasFlatSvg || !flatPatternCheck.hasFlatDxf) {
    throw new Error(
      `Export tab Sheet-Metal Flat Pattern verification failed: ${JSON.stringify(flatPatternCheck)}`
    );
  }

  return `all 5 tabs + DFM (Al 6061 + Explode) + Motion (${state.measuredFps} fps, t=${motionClockText.toFixed(2)}s) + Physics/FEA + Flat Pattern OK`;
}

async function runStage7ModalsAndCommandPalette(cdp) {
  // 1. Open Blueprint modal -> verify <svg> rendered with >50 elements -> close
  const bpClicked = await cdp.evalJS(`(() => {
    const btns = Array.from(document.querySelectorAll('.forma-header button'));
    const bp = btns.find((b) => b.textContent?.trim() === 'Blueprint');
    if (!bp || bp.disabled) return false;
    bp.click();
    return true;
  })()`);
  if (!bpClicked) throw new Error('Header Blueprint button missing or disabled');
  await sleep(360);

  const bpCheck = await cdp.evalJS(`(() => {
    const dialog = document.querySelector('[role="dialog"][aria-labelledby="forma-drawing-modal-title"]');
    const svg = document.querySelector('.forma-drawing-paper svg');
    const elemCount = svg ? svg.querySelectorAll('*').length : 0;
    return { open: Boolean(dialog), hasSvg: Boolean(svg), elemCount };
  })()`);
  if (!bpCheck.open || !bpCheck.hasSvg || bpCheck.elemCount <= 50) {
    throw new Error(`Blueprint modal SVG verification failed: ${JSON.stringify(bpCheck)}`);
  }

  await cdp.keyPress('Escape', 'Escape');
  await sleep(220);
  const bpClosed = await cdp.evalJS(
    `!document.querySelector('[role="dialog"][aria-labelledby="forma-drawing-modal-title"]')`
  );
  if (!bpClosed) throw new Error('Blueprint modal failed to close on Escape');

  // 2. Open Cmd/Ctrl+K Command Palette -> type "gear" -> verify filtered matches -> close
  await blurActiveElement(cdp);
  // Try Meta+K (modifiers=4) first; fallback to Ctrl+K (modifiers=2) if OS intercepts Meta
  await cdp.keyPress('k', 'KeyK', { modifiers: 4, windowsVirtualKeyCode: 75 });
  await sleep(220);
  let cpOpen = await cdp.evalJS(
    `Boolean(document.querySelector('[role="dialog"][aria-label="Command Palette"]'))`
  );
  if (!cpOpen) {
    await cdp.keyPress('k', 'KeyK', { modifiers: 2, windowsVirtualKeyCode: 75 });
    await sleep(220);
    cpOpen = await cdp.evalJS(
      `Boolean(document.querySelector('[role="dialog"][aria-label="Command Palette"]'))`
    );
  }
  if (!cpOpen) throw new Error('Command Palette did not open on Cmd/Ctrl+K');

  await cdp.evalJS(`document.querySelector('.forma-cp-input')?.focus()`);
  await sleep(80);
  await cdp.insertText('gear');
  await sleep(220);

  const cpSearch = await cdp.evalJS(`(() => {
    const input = document.querySelector('.forma-cp-input');
    const options = Array.from(document.querySelectorAll('[role="dialog"][aria-label="Command Palette"] [role="option"]'));
    const gearMatches = options.filter((o) => /gear/i.test(o.textContent || '')).length;
    return { value: input?.value || '', optionCount: options.length, gearMatches };
  })()`);
  if (cpSearch.value !== 'gear' || cpSearch.gearMatches < 1) {
    throw new Error(`Command Palette search for "gear" failed: ${JSON.stringify(cpSearch)}`);
  }

  await cdp.keyPress('Escape', 'Escape');
  await sleep(200);
  const cpClosed = await cdp.evalJS(
    `!document.querySelector('[role="dialog"][aria-label="Command Palette"]')`
  );
  if (!cpClosed) throw new Error('Command Palette failed to close on Escape');

  // 3. Open '?' Shortcuts modal -> verify open -> close
  await blurActiveElement(cdp);
  await cdp.keyPress('?', 'Slash', {
    modifiers: 8, // Shift
    text: '?',
    unmodifiedText: '/',
    windowsVirtualKeyCode: 191,
  });
  await sleep(220);

  const hkOpen = await cdp.evalJS(
    `Boolean(document.querySelector('[role="dialog"][aria-labelledby="forma-hotkey-title"]'))`
  );
  if (!hkOpen) throw new Error('Keyboard Shortcuts modal (?) did not open');

  await cdp.keyPress('Escape', 'Escape');
  await sleep(200);
  const hkClosed = await cdp.evalJS(
    `!document.querySelector('[role="dialog"][aria-labelledby="forma-hotkey-title"]')`
  );
  if (!hkClosed) throw new Error('Keyboard Shortcuts modal failed to close on Escape');

  return `Blueprint SVG (${bpCheck.elemCount} elems), ⌘K "gear" (${cpSearch.gearMatches} matches), ? Shortcuts open/close OK`;
}

async function runStage8UrlShareRoundTrip(cdp, opts) {
  // We are currently on sheet-metal-bracket (non-default preset), proving round-trip cannot
  // falsely pass by falling back to motor-mount!
  const originalCode = await cdp.evalJS(`localStorage.getItem('forma.studio.code.v1') || ''`);
  if (!originalCode || !originalCode.includes('sheet_metal(')) {
    throw new Error('Expected sheet-metal-bracket code to be active before Share URL test');
  }

  // Click Share URL button
  const clickedShare = await cdp.evalJS(`(() => {
    const btn = document.querySelector('button[aria-label="Share CAD URL"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!clickedShare) throw new Error('Share URL button (aria-label="Share CAD URL") not found');

  // Wait for async deflate-raw + history.replaceState to populate #code=z1. or #code=u1.
  let shareInfo = null;
  for (let i = 0; i < 40; i++) {
    await sleep(80);
    const cur = await cdp.evalJS(`({ hash: window.location.hash, href: window.location.href })`);
    if (cur.hash.startsWith('#code=z1.') || cur.hash.startsWith('#code=u1.')) {
      shareInfo = cur;
      break;
    }
  }
  if (!shareInfo) {
    const fallbackHash = await cdp.evalJS(`window.location.hash`);
    throw new Error(
      `window.location.hash did not start with "#code=z1." or "#code=u1." (got "${fallbackHash.slice(0, 64)}")`
    );
  }

  const codecPrefix = shareInfo.hash.startsWith('#code=z1.') ? 'z1 (deflate)' : 'u1 (utf8)';

  // Clear localStorage & bounce through about:blank so navigation is a 100% fresh page boot
  await cdp.evalJS(`localStorage.clear()`);
  await cdp.navigate('about:blank', 5000);
  await sleep(180);
  await cdp.navigate(shareInfo.href, 15000);

  // Wait for OpenCASCADE WASM to boot AND hash decoding to settle into shared-model.forma
  let freshBuild = await waitForInitialOcctReady(cdp, opts.timeoutMs);
  const hashDeadline = Date.now() + 8000;
  while (Date.now() < hashDeadline) {
    const stateNow = await cdp.evalJS(`(() => {
      const title = document.querySelector('.forma-pane-title')?.textContent?.trim() || '';
      const pill = document.querySelector('.forma-status-pill');
      return {
        title,
        statusText: pill?.textContent?.trim() || '',
        statusClass: pill?.className || '',
      };
    })()`);
    const ms = parseOcctBuildMs(stateNow.statusText);
    if (
      stateNow.title === 'shared-model.forma' &&
      ms !== null &&
      !stateNow.statusClass.includes('--building') &&
      !stateNow.statusClass.includes('--error')
    ) {
      freshBuild = { statusText: stateNow.statusText, buildMs: ms };
      break;
    }
    await sleep(120);
  }
  await sleep(320);

  const decodedCheck = await cdp.evalJS(`(() => {
    const title = document.querySelector('.forma-pane-title')?.textContent?.trim() || '';
    const stored = localStorage.getItem('forma.studio.code.v1') || '';
    return { title, stored, hash: window.location.hash };
  })()`);

  if (decodedCheck.title !== 'shared-model.forma') {
    throw new Error(
      `Fresh navigation did not enter shared-model mode (pane title="${decodedCheck.title}")`
    );
  }
  if (decodedCheck.stored !== originalCode) {
    throw new Error(
      `Decoded shared code did not match original byte-for-byte (orig=${originalCode.length} chars, decoded=${decodedCheck.stored.length} chars)`
    );
  }

  await verifyHeaderAndWebGL(cdp);

  return `hash ${codecPrefix} (${shareInfo.hash.length} chars) -> fresh boot decoded exact ${originalCode.length} chars & compiled OCCT ${freshBuild.buildMs}ms`;
}

// ---------------------------------------------------------------------------
// Scorecard Formatting
// ---------------------------------------------------------------------------

function padRight(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

function padLeft(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : ' '.repeat(len - s.length) + s;
}

function printScorecard({ opts, stages, state, monitor, totalElapsedMs, contextLostCount }) {
  const line = '='.repeat(98);
  const thin = '-'.repeat(98);

  console.log('\n' + line);
  console.log('  FORMA CAD — E2E BROWSER CHAOS & UI TORTURE SCORECARD');
  console.log(line);
  console.log(`  Target URL : ${opts.url}`);
  console.log(`  Viewport   : 1440x900 headless Chrome (CDP port ${opts.port})`);
  console.log(`  Duration   : ${(totalElapsedMs / 1000).toFixed(2)}s`);
  console.log(thin);

  // Stage Table
  console.log(
    `  ${padRight('STAGE', 7)} ${padRight('NAME', 40)} ${padRight('STATUS', 8)} ${padLeft('TIME', 8)}  DETAIL`
  );
  console.log(thin);
  for (const s of stages) {
    const statusStr = s.pass ? 'PASS' : 'FAIL';
    const durStr = `${(s.durationMs / 1000).toFixed(2)}s`;
    const detail = s.pass ? s.detail : `ERROR: ${s.error}`;
    console.log(
      `  ${padRight(`${s.num}/8`, 7)} ${padRight(s.name, 40)} ${padRight(statusStr, 8)} ${padLeft(durStr, 8)}  ${detail}`
    );
  }
  console.log(thin);

  // Stage 1 Preset Latency Table
  if (state.presetResults.length > 0) {
    console.log('  PRESET ENDURANCE TELEMETRY (STAGE 1)');
    console.log(thin);
    console.log(
      `  ${padRight('PRESET ID', 24)} ${padRight('NAME', 28)} ${padLeft('OCCT', 9)}  ${padRight('HEADER', 12)} ${padRight('WEBGL FRAME', 16)}`
    );
    console.log(thin);
    for (const p of state.presetResults) {
      const hdr = `${p.headerScrollW}/${p.windowW}px`;
      const gl = `${p.canvasSize} (${p.nonBgPct}%)`;
      console.log(
        `  ${padRight(p.id, 24)} ${padRight(p.name, 28)} ${padLeft(`${p.buildMs}ms`, 9)}  ${padRight(hdr, 12)} ${padRight(gl, 16)}`
      );
    }
    console.log(thin);
  }

  // Global Health Summary
  const passedStages = stages.filter((s) => s.pass).length;
  const totalConsoleErrors = monitor.consoleErrors.length;
  const totalPageExceptions = monitor.pageExceptions.length;
  const totalWebglWarnings = monitor.webglWarnings.length + contextLostCount;

  console.log('  HEALTH & PERFORMANCE SUMMARY');
  console.log(thin);
  console.log(`  Stages Passed             : ${passedStages} / ${stages.length}`);
  console.log(
    `  Measured Headless FPS     : ${state.measuredFps !== null ? `${state.measuredFps} fps (threshold >= 20 fps)` : 'N/A'}`
  );
  console.log(`  Total Console Errors      : ${totalConsoleErrors}`);
  console.log(`  Total Uncaught Exceptions : ${totalPageExceptions}`);
  console.log(
    `  Total WebGL Warnings      : ${totalWebglWarnings} (context losses: ${contextLostCount})`
  );
  console.log(line);

  // Detailed Failure Diagnostics
  const failedStages = stages.filter((s) => !s.pass);
  if (
    failedStages.length > 0 ||
    totalConsoleErrors > 0 ||
    totalPageExceptions > 0 ||
    contextLostCount > 0
  ) {
    console.log('\n  FAILURE DIAGNOSTICS:');
    for (const fsItem of failedStages) {
      console.log(`    [Stage ${fsItem.num} - ${fsItem.name}] ${fsItem.error}`);
    }
    for (const ce of monitor.consoleErrors) {
      console.log(`    [Console Error @ ${ce.stage} | ${ce.source}] ${ce.text}`);
    }
    for (const pe of monitor.pageExceptions) {
      console.log(`    [Page Exception @ ${pe.stage}] ${pe.text}`);
    }
    for (const ww of monitor.webglWarnings) {
      console.log(`    [WebGL Warning @ ${ww.stage} | ${ww.type}] ${ww.text}`);
    }
  }

  const allPassed =
    passedStages === stages.length &&
    totalConsoleErrors === 0 &&
    totalPageExceptions === 0 &&
    contextLostCount === 0;

  console.log(
    allPassed
      ? '\n  VERDICT: PASS — ALL 8 LIVE-BROWSER CHAOS STAGES PASSED WITH 0 ERRORS!\n'
      : '\n  VERDICT: FAIL — SEE DIAGNOSTICS ABOVE.\n'
  );

  return allPassed;
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/e2e-chaos-qa.mjs [--url http://127.0.0.1:5173/] [--port 9231] [--timeout 45000] [--chrome /path/to/chrome]'
    );
    process.exit(0);
  }

  const chromeBin = resolveChromeBinary(opts.chromePath);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forma-e2e-chaos-'));

  console.log(`[forma-e2e-chaos] Launching headless Chrome on CDP port ${opts.port} -> ${opts.url}`);

  const chromeStderr = [];
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      `--remote-debugging-port=${opts.port}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,900',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  chrome.stderr?.on('data', (chunk) => {
    if (chromeStderr.length < 40) chromeStderr.push(String(chunk));
  });

  let cdp = null;
  const cleanup = () => {
    try {
      cdp?.close();
    } catch {
      // ignore
    }
    try {
      if (!chrome.killed) chrome.kill('SIGTERM');
    } catch {
      // ignore
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  const onSignal = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const runStart = Date.now();
  const monitor = new BrowserHealthMonitor();
  const state = {
    presetResults: [],
    measuredFps: null,
  };
  const stageResults = [];
  let contextLostCount = 0;

  try {
    const wsUrl = await waitForChromeDebugger(opts.port, 15000);
    cdp = new CDPClient(wsUrl);
    monitor.attach(cdp);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Grant clipboard permissions in headless mode so Share URL copy never rejects silently
    try {
      const origin = new URL(opts.url).origin;
      await cdp.send('Browser.grantPermissions', {
        origin,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
    } catch {
      // Non-fatal if Chrome version does not expose Browser.grantPermissions on page target
    }

    // Instrument every page load to monitor WebGL context health
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const tracker = { contextLostCount: 0, contexts: [] };
        window.__formaQaWebgl = tracker;
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function(type, attrs) {
          const ctx = origGetContext.call(this, type, attrs);
          if (ctx && typeof type === 'string' && type.toLowerCase().includes('webgl')) {
            if (!this.__formaQaHooked) {
              this.__formaQaHooked = true;
              this.addEventListener('webglcontextlost', () => {
                tracker.contextLostCount += 1;
              });
            }
            try {
              tracker.contexts.push(typeof WeakRef === 'function' ? new WeakRef(ctx) : ctx);
            } catch {}
          }
          return ctx;
        };
      })();`,
    });

    // Navigate to Forma Studio & wait for OpenCASCADE WASM boot
    monitor.setStage('boot');
    await cdp.navigate(opts.url, 15000);
    const bootBuild = await waitForInitialOcctReady(cdp, opts.timeoutMs);
    console.log(`[forma-e2e-chaos] OpenCASCADE WASM ready (${bootBuild.statusText})`);

    const stageDefs = [
      {
        num: 1,
        name: 'All 11 Presets Endurance Sweep',
        fn: () => runStage1PresetsSweep(cdp, opts, state),
      },
      {
        num: 2,
        name: 'Rapid Parameter Slider Fuzz Storm',
        fn: () => runStage2SliderFuzzStorm(cdp, opts),
      },
      {
        num: 3,
        name: 'Direct 3D Modeling + Context Menu + Undo/Redo',
        fn: () => runStage3DirectModelingAndUndoStorm(cdp, opts),
      },
      {
        num: 4,
        name: 'Design Table Variants (Configurations)',
        fn: () => runStage4DesignTableVariants(cdp, opts),
      },
      {
        num: 5,
        name: '2D Sketch Mode Torture & Camera Restore',
        fn: () => runStage5SketchModeTorture(cdp),
      },
      {
        num: 6,
        name: 'Every Sidebar Tab & Simulation Sweep',
        fn: () => runStage6SidebarAndSimSweep(cdp, opts, state),
      },
      {
        num: 7,
        name: 'Modals & Command Palette (Blueprint, ⌘K, ?)',
        fn: () => runStage7ModalsAndCommandPalette(cdp),
      },
      {
        num: 8,
        name: 'Zero-Backend URL Share Link Round-Trip',
        fn: () => runStage8UrlShareRoundTrip(cdp, opts),
      },
    ];

    for (const def of stageDefs) {
      const stageTag = `Stage ${def.num}`;
      monitor.setStage(stageTag);
      const before = monitor.snapshotCounts();
      const t0 = Date.now();
      try {
        const detail = await def.fn();
        const delta = monitor.deltaSince(before);
        const stageErrors = delta.consoleErrors.length + delta.pageExceptions.length;
        if (stageErrors > 0) {
          const firstErr =
            delta.pageExceptions[0]?.text || delta.consoleErrors[0]?.text || 'runtime error';
          throw new Error(`Stage produced ${stageErrors} console/page error(s): ${firstErr}`);
        }
        const durationMs = Date.now() - t0;
        stageResults.push({ num: def.num, name: def.name, pass: true, durationMs, detail });
        console.log(`  [Stage ${def.num}/8] PASS (${(durationMs / 1000).toFixed(2)}s) — ${def.name}: ${detail}`);
      } catch (err) {
        const durationMs = Date.now() - t0;
        const message = err instanceof Error ? err.message : String(err);
        stageResults.push({ num: def.num, name: def.name, pass: false, durationMs, error: message });
        console.log(`  [Stage ${def.num}/8] FAIL (${(durationMs / 1000).toFixed(2)}s) — ${def.name}: ${message}`);
      }
    }

    contextLostCount = await cdp
      .evalJS(`window.__formaQaWebgl?.contextLostCount || 0`)
      .catch(() => 0);

    const allPassed = printScorecard({
      opts,
      stages: stageResults,
      state,
      monitor,
      totalElapsedMs: Date.now() - runStart,
      contextLostCount,
    });

    process.exitCode = allPassed ? 0 : 1;
  } catch (fatal) {
    console.error('\n[forma-e2e-chaos] FATAL HARNESS ERROR:', fatal instanceof Error ? fatal.message : fatal);
    if (chromeStderr.length > 0) {
      console.error('[chrome stderr tail]\n' + chromeStderr.slice(-8).join(''));
    }
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}

await main();
