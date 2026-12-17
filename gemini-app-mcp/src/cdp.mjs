const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validates that a CDP base URL points strictly to a local loopback HTTP endpoint.
 * @param {string} rawUrl
 * @returns {string} Normalized base URL without trailing slash.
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
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing non-loopback CDP host "${parsed.hostname}". Only localhost / 127.0.0.1 / ::1 is allowed.`
    );
  }
  return parsed.origin;
}

/**
 * Validates that a CDP WebSocket URL points strictly to a local loopback endpoint.
 * @param {string} rawWsUrl
 * @returns {string}
 */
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

/**
 * Fetches Chrome browser metadata from `/json/version`.
 * @param {string} cdpUrl
 */
export async function getBrowserVersion(cdpUrl) {
  const base = assertLoopbackCdpUrl(cdpUrl);
  return fetchJson(`${base}/json/version`);
}

/**
 * Lists open Chrome page targets (`type === 'page'`) from `/json/list`.
 * @param {string} cdpUrl
 */
export async function listPageTargets(cdpUrl) {
  const base = assertLoopbackCdpUrl(cdpUrl);
  const targets = await fetchJson(`${base}/json/list`);
  if (!Array.isArray(targets)) return [];
  return targets.filter((t) => t && t.type === 'page');
}

/**
 * Opens a new Chrome tab via PUT `/json/new`, falling back to `Target.createTarget`
 * over the browser WebSocket if the HTTP endpoint returns 404/405.
 * @param {string} cdpUrl
 * @param {string} url
 */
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

/**
 * Brings an existing Chrome tab into focus.
 * @param {string} cdpUrl
 * @param {string} targetId
 */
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
 * Lightweight Chrome DevTools Protocol WebSocket session over Node 26 built-in WebSocket.
 */
export class CdpSession {
  /**
   * @param {WebSocket} ws
   */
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
              // Ignore listener errors so other listeners continue receiving events.
            }
          }
        }
      }
    };

    this._onClose = () => {
      this._rejectAllPending(new Error('CDP WebSocket connection closed.'));
    };

    this._onError = () => {
      this._rejectAllPending(new Error('CDP WebSocket connection error.'));
    };

    this.ws.addEventListener('message', this._onMessage);
    this.ws.addEventListener('close', this._onClose);
    this.ws.addEventListener('error', this._onError);
  }

  /**
   * Opens a CDP WebSocket connection to a local target.
   * @param {string} wsUrl
   * @param {number} [timeoutMs=10000]
   * @returns {Promise<CdpSession>}
   */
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

  /**
   * Sends a CDP command and awaits its response.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs=30000]
   */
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

  /**
   * Subscribes to a CDP event.
   * @param {string} eventMethod
   * @param {(params: any) => void} handler
   */
  on(eventMethod, handler) {
    let set = this.listeners.get(eventMethod);
    if (!set) {
      set = new Set();
      this.listeners.set(eventMethod, set);
    }
    set.add(handler);
  }

  /**
   * Unsubscribes from a CDP event.
   * @param {string} eventMethod
   * @param {(params: any) => void} handler
   */
  off(eventMethod, handler) {
    const set = this.listeners.get(eventMethod);
    if (set) {
      set.delete(handler);
      if (set.size === 0) this.listeners.delete(eventMethod);
    }
  }

  /**
   * Waits for a single CDP event matching an optional predicate.
   * @param {string} eventMethod
   * @param {number} [timeoutMs=15000]
   * @param {(params: any) => boolean} [predicate]
   */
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

  /**
   * Evaluates JavaScript inside the target page and returns the value.
   * @param {string} expression
   * @param {{ awaitPromise?: boolean, returnByValue?: boolean, timeoutMs?: number }} [options]
   */
  async evaluate(expression, { awaitPromise = true, returnByValue = true, timeoutMs = 30000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue,
      },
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

  /**
   * Closes the underlying WebSocket and rejects pending commands.
   */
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
