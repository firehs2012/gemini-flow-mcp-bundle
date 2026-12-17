import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function resolveDefaultChromeBin() {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData\\Local'), 'Google\\Chrome\\Application\\chrome.exe'),
    ];
    return candidates.find((p) => fsSync.existsSync(p)) || candidates[0];
  }
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ];
    return candidates.find((p) => fsSync.existsSync(p)) || candidates[0];
  }
  const linuxCandidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return linuxCandidates.find((p) => fsSync.existsSync(p)) || linuxCandidates[0];
}

export const DEFAULT_CHROME_BIN = resolveDefaultChromeBin();

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validates that a CDP base URL points strictly to a local loopback HTTP endpoint.
 * @param {string} rawUrl
 * @returns {string}
 */
export function assertLoopbackCdpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('CDP URL must be a non-empty string.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid CDP URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`CDP URL must use http:// protocol, got ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback CDP host "${parsed.hostname}". Only localhost / 127.0.0.1 / ::1 is allowed.`
    );
  }
  return parsed.origin;
}

function assertLoopbackWsUrl(rawWsUrl) {
  let parsed;
  try {
    parsed = new URL(rawWsUrl);
  } catch {
    throw new Error(`Invalid CDP WebSocket URL: ${rawWsUrl}`);
  }
  if (parsed.protocol !== 'ws:') {
    throw new Error(`CDP WebSocket URL must use ws://, got ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing non-loopback WebSocket host "${parsed.hostname}".`);
  }
  return parsed.toString();
}

async function fetchJson(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function getBrowserVersion(cdpUrl) {
  const base = assertLoopbackCdpUrl(cdpUrl);
  return fetchJson(`${base}/json/version`);
}

export async function listPageTargets(cdpUrl) {
  const base = assertLoopbackCdpUrl(cdpUrl);
  const targets = await fetchJson(`${base}/json/list`);
  if (!Array.isArray(targets)) return [];
  return targets.filter((t) => t && t.type === 'page');
}

export async function createPageTarget(cdpUrl, url) {
  const base = assertLoopbackCdpUrl(cdpUrl);
  const endpoint = `${base}/json/new?${encodeURIComponent(url)}`;
  try {
    return await fetchJson(endpoint, { method: 'PUT' }, 10000);
  } catch (err) {
    if (err.status !== 404 && err.status !== 405) {
      throw err;
    }
  }

  const version = await getBrowserVersion(base);
  if (!version?.webSocketDebuggerUrl) {
    throw new Error('Chrome /json/version did not provide webSocketDebuggerUrl for Target.createTarget fallback.');
  }
  const browserSession = await CdpSession.connect(version.webSocketDebuggerUrl, 10000);
  try {
    const { targetId } = await browserSession.send('Target.createTarget', { url }, 10000);
    const targets = await listPageTargets(base);
    const match = targets.find((t) => t.id === targetId);
    if (match) return match;
    return {
      id: targetId,
      type: 'page',
      url,
      webSocketDebuggerUrl: `${base.replace(/^http:/, 'ws:')}/devtools/page/${targetId}`,
    };
  } finally {
    browserSession.close();
  }
}

export async function activateTarget(cdpUrl, targetId) {
  const base = assertLoopbackCdpUrl(cdpUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${base}/json/activate/${encodeURIComponent(targetId)}`, {
      signal: controller.signal,
    });
    return res.ok;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ensures the shared local debugging Chrome instance is running, launching it on demand if enabled.
 */
export async function ensureChromeRunning({
  cdpUrl,
  autoLaunch = true,
  chromeBin = DEFAULT_CHROME_BIN,
  chromeProfileDir = path.join(os.homedir(), '.gemini-app-mcp-chrome'),
  launchChrome = null,
  initialUrl = 'https://flow.google.com/',
}) {
  const safeBase = assertLoopbackCdpUrl(cdpUrl);
  try {
    const version = await getBrowserVersion(safeBase);
    return { launched: false, version };
  } catch (initialErr) {
    if (!autoLaunch) {
      throw new Error(
        `无法连接本地 Chrome CDP (${safeBase}): ${initialErr.message}。当前已禁用自动启动（FLOW_AUTO_LAUNCH_CHROME=false），请先启动调试版 Chrome。`
      );
    }
  }

  const port = new URL(safeBase).port || '9222';
  if (typeof launchChrome === 'function') {
    await launchChrome({ port, profileDir: chromeProfileDir, cdpUrl: safeBase });
  } else {
    await fs.access(chromeBin).catch(() => {
      throw new Error(`未找到 Google Chrome 可执行文件: ${chromeBin}`);
    });
    await fs.mkdir(chromeProfileDir, { recursive: true });
    const child = spawn(
      chromeBin,
      [
        `--remote-debugging-port=${port}`,
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${chromeProfileDir}`,
        '--no-first-run',
        initialUrl,
      ],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
  }

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const version = await getBrowserVersion(safeBase);
      await sleep(800);
      return { launched: true, version };
    } catch {
      await sleep(400);
    }
  }

  throw new Error(
    `已尝试自动启动专用 Chrome，但 12 秒内未能连接 CDP (${safeBase})。请检查是否被系统弹窗阻塞，或端口 ${port} 是否被占用。`
  );
}

/**
 * Lightweight Chrome DevTools Protocol WebSocket session over Node 26 built-in WebSocket.
 */
export class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;

    this._onMessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(`CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`);
          err.cdpCode = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const handler of [...set]) {
            try {
              handler(msg.params ?? {});
            } catch {
              // ignore
            }
          }
        }
      }
    };

    this._onClose = () => this._rejectAllPending(new Error('CDP WebSocket connection closed.'));
    this._onError = () => this._rejectAllPending(new Error('CDP WebSocket connection error.'));

    this.ws.addEventListener('message', this._onMessage);
    this.ws.addEventListener('close', this._onClose);
    this.ws.addEventListener('error', this._onError);
  }

  static connect(wsUrl, timeoutMs = 10000) {
    const safeUrl = assertLoopbackWsUrl(wsUrl);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(safeUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP WebSocket after ${timeoutMs}ms: ${safeUrl}`));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(new CdpSession(ws));
      };
      const onError = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Failed to connect to CDP WebSocket: ${safeUrl}`));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`CDP WebSocket closed before opening: ${safeUrl}`));
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
  }

  _rejectAllPending(err) {
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot send CDP command "${method}": socket is not open.`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(eventMethod, handler) {
    let set = this.listeners.get(eventMethod);
    if (!set) {
      set = new Set();
      this.listeners.set(eventMethod, set);
    }
    set.add(handler);
  }

  off(eventMethod, handler) {
    const set = this.listeners.get(eventMethod);
    if (set) {
      set.delete(handler);
      if (set.size === 0) this.listeners.delete(eventMethod);
    }
  }

  waitForEvent(eventMethod, timeoutMs = 15000, predicate = null) {
    return new Promise((resolve, reject) => {
      const onEvent = (params) => {
        if (predicate && !predicate(params)) return;
        cleanup();
        resolve(params);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for CDP event "${eventMethod}" after ${timeoutMs}ms.`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off(eventMethod, onEvent);
      };
      this.on(eventMethod, onEvent);
    });
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 30000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown page evaluation exception';
      throw new Error(`Page evaluation error: ${desc}`);
    }
    return res.result?.value;
  }

  close() {
    this._rejectAllPending(new Error('CDP session closed by caller.'));
    this.ws.removeEventListener('message', this._onMessage);
    this.ws.removeEventListener('close', this._onClose);
    this.ws.removeEventListener('error', this._onError);
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
    } catch {
      // ignore
    }
  }
}
