import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  assertLoopbackCdpUrl,
  getBrowserVersion,
  listPageTargets,
  createPageTarget,
  activateTarget,
  CdpSession,
} from './cdp.mjs';
import {
  buildInspectPageScript,
  buildFocusAndPasteScript,
  buildClickSendScript,
  buildGetEditorStateScript,
  buildReadLatestResponseScript,
  buildExtractImagesScript,
  buildFindUploadControlScript,
} from './gemini-dom.mjs';

const GEMINI_ORIGIN = 'https://gemini.google.com';
const GEMINI_APP_URL = 'https://gemini.google.com/app';
const MAX_INLINE_CONTEXT_CHARS = 1_000_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validates that a URL targets the official Gemini Web App origin.
 * @param {string} rawUrl
 * @returns {string}
 */
export function assertGeminiUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Gemini URL 不能为空。');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 Gemini URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') {
    throw new Error(`仅允许访问 https://gemini.google.com/...，收到: ${rawUrl}`);
  }
  return parsed.toString();
}

function guessLangFromPath(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const map = {
    mjs: 'javascript',
    cjs: 'javascript',
    js: 'javascript',
    ts: 'typescript',
    tsx: 'tsx',
    jsx: 'jsx',
    py: 'python',
    sh: 'bash',
    zsh: 'bash',
    md: 'markdown',
    json: 'json',
    yml: 'yaml',
    yaml: 'yaml',
  };
  return map[ext] || ext || 'text';
}

function buildWallError(inspection) {
  if (inspection?.isVerificationWall) {
    return new Error(
      '检测到 Google 人机验证或安全挑战页面，已立即停止自动化操作。请到本机 Chrome 窗口中手动完成验证后重试。'
    );
  }
  if (inspection?.isLoginWall) {
    return new Error(
      '检测到 Gemini 未登录或登录态已过期。请到本机调试版 Chrome 窗口中手动登录 Google 账号后重试。'
    );
  }
  return null;
}

function resolveDefaultChromeBin() {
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

const DEFAULT_CHROME_BIN = resolveDefaultChromeBin();

/**
 * High-level client driving a locally logged-in Chrome Gemini tab over loopback CDP.
 */
export class GeminiAppClient {
  /**
   * @param {{
   *   cdpUrl?: string,
   *   autoLaunch?: boolean,
   *   chromeBin?: string,
   *   chromeProfileDir?: string,
   *   launchChrome?: ((opts: { port: string, profileDir: string, cdpUrl: string }) => Promise<void>) | null,
   * }} [options]
   */
  constructor({
    cdpUrl = process.env.GEMINI_CDP_URL || 'http://127.0.0.1:9222',
    autoLaunch = process.env.GEMINI_AUTO_LAUNCH_CHROME !== 'false',
    chromeBin = process.env.GEMINI_CHROME_BIN || DEFAULT_CHROME_BIN,
    chromeProfileDir = process.env.GEMINI_CHROME_PROFILE ||
      path.join(os.homedir(), '.gemini-app-mcp-chrome'),
    launchChrome = null,
    emptyIdleTimeoutMs = 15000,
  } = {}) {
    this.cdpUrl = assertLoopbackCdpUrl(cdpUrl);
    this.autoLaunch = Boolean(autoLaunch);
    this.chromeBin = chromeBin;
    this.chromeProfileDir = chromeProfileDir;
    this.launchChrome = launchChrome;
    this.emptyIdleTimeoutMs = Math.max(200, Number(emptyIdleTimeoutMs) || 15000);
    this._lockChain = Promise.resolve();
  }

  /**
   * Ensures the dedicated local Chrome CDP instance is running, launching it on demand if enabled.
   * @returns {Promise<{ launched: boolean, version: any }>}
   */
  async ensureChromeRunning() {
    try {
      const version = await getBrowserVersion(this.cdpUrl);
      return { launched: false, version };
    } catch (initialErr) {
      if (!this.autoLaunch) {
        throw new Error(
          `无法连接本地 Chrome CDP (${this.cdpUrl}): ${initialErr.message}。当前已禁用自动启动（GEMINI_AUTO_LAUNCH_CHROME=false），请先运行 scripts/start-gemini-chrome.sh。`
        );
      }
    }

    const parsed = new URL(this.cdpUrl);
    const port = parsed.port || '9222';

    if (typeof this.launchChrome === 'function') {
      await this.launchChrome({
        port,
        profileDir: this.chromeProfileDir,
        cdpUrl: this.cdpUrl,
      });
    } else {
      await fs.access(this.chromeBin).catch(() => {
        throw new Error(`未找到 Google Chrome 可执行文件: ${this.chromeBin}`);
      });
      await fs.mkdir(this.chromeProfileDir, { recursive: true });
      const child = spawn(
        this.chromeBin,
        [
          `--remote-debugging-port=${port}`,
          '--remote-debugging-address=127.0.0.1',
          `--user-data-dir=${this.chromeProfileDir}`,
          '--no-first-run',
          GEMINI_APP_URL,
        ],
        {
          detached: true,
          stdio: 'ignore',
        }
      );
      child.unref();
    }

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      try {
        const version = await getBrowserVersion(this.cdpUrl);
        await sleep(800);
        return { launched: true, version };
      } catch {
        await sleep(400);
      }
    }

    throw new Error(
      `已尝试自动启动专用 Chrome，但 12 秒内未能连接 CDP (${this.cdpUrl})。请检查是否被系统弹窗阻塞，或端口 ${port} 是否被占用。`
    );
  }

  /**
   * Serializes Chrome tab interactions so concurrent MCP calls never race.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  withLock(fn) {
    const run = this._lockChain.then(fn, fn);
    this._lockChain = run.catch(() => {});
    return run;
  }

  async _findGeminiTabs() {
    const pages = await listPageTargets(this.cdpUrl);
    return pages.filter((t) => typeof t.url === 'string' && t.url.startsWith(GEMINI_ORIGIN));
  }

  async _pickTab({ targetUrl = null, reuseExisting = true } = {}) {
    const geminiTabs = await this._findGeminiTabs();

    if (targetUrl && reuseExisting) {
      const exact = geminiTabs.find((t) => t.url === targetUrl || t.url.startsWith(targetUrl));
      if (exact) {
        return { target: exact, needNavigate: false };
      }
    }

    if (geminiTabs.length > 0) {
      return {
        target: geminiTabs[0],
        needNavigate: Boolean(targetUrl && geminiTabs[0].url !== targetUrl),
      };
    }

    const createUrl = targetUrl || GEMINI_APP_URL;
    const created = await createPageTarget(this.cdpUrl, createUrl);
    return { target: created, needNavigate: false };
  }

  async _connectSession(target) {
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(`目标标签页缺少 webSocketDebuggerUrl (id=${target?.id ?? 'unknown'})`);
    }
    const session = await CdpSession.connect(target.webSocketDebuggerUrl, 10000);
    await session.send('Runtime.enable');
    await session.send('Page.enable');
    await session.send('DOM.enable');
    return session;
  }

  async _waitForEditorReady(session, deadlineMs, { exactNewChat = false } = {}) {
    while (Date.now() < deadlineMs) {
      const inspection = await session.evaluate(buildInspectPageScript());
      const wallErr = buildWallError(inspection);
      if (wallErr) throw wallErr;
      if (inspection?.hasEditor) {
        if (!exactNewChat) return inspection;
        const url = String(inspection.url || '');
        if (
          url === GEMINI_APP_URL ||
          url.startsWith(`${GEMINI_APP_URL}?`) ||
          inspection.responseCount === 0
        ) {
          return inspection;
        }
      }
      await sleep(400);
    }
    const last = await session.evaluate(buildInspectPageScript());
    const wallErr = buildWallError(last);
    if (wallErr) throw wallErr;
    throw new Error(
      `等待 Gemini 输入框就绪超时（当前页面状态: ${last?.state ?? 'unknown'}, URL: ${last?.url ?? ''}）。请确认 Chrome 中已打开并登录 Gemini，或运行 gemini_app_inspect_dom 诊断选择器。`
    );
  }

  async _uploadFiles(session, attachFiles) {
    const resolved = [];
    for (const filePath of attachFiles) {
      const abs = path.resolve(filePath);
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new Error(`附件路径不存在或不是文件: ${filePath}`);
      }
      resolved.push(abs);
    }

    await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
    try {
      const control = await session.evaluate(buildFindUploadControlScript());
      if (control?.hasFileInput) {
        const doc = await session.send('DOM.getDocument', { depth: -1 });
        const q = await session.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: 'input[type="file"]',
        });
        if (!q?.nodeId) {
          throw new Error('页面存在 input[type="file"] 但 DOM.querySelector 未获取到节点。');
        }
        await session.send('DOM.setFileInputFiles', {
          nodeId: q.nodeId,
          files: resolved,
        });
      } else if (control?.hasUploadTrigger && control?.triggerRect) {
        const chooserPromise = session.waitForEvent('Page.fileChooserOpened', 8000);
        const { x, y } = control.triggerRect;
        await session.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
        const chooserEvent = await chooserPromise;
        if (!chooserEvent?.backendNodeId) {
          throw new Error('文件选择器已触发但未返回 backendNodeId。');
        }
        await session.send('DOM.setFileInputFiles', {
          backendNodeId: chooserEvent.backendNodeId,
          files: resolved,
        });
      } else {
        throw new Error(
          '未在 Gemini 页面找到文件上传入口。若为文本/代码文件，请改用 context_files 参数直接读取注入，或运行 gemini_app_inspect_dom 检查页面元素。'
        );
      }
      await sleep(1000);
    } catch (err) {
      if (err.message.includes('context_files')) throw err;
      throw new Error(
        `附件上传失败: ${err.message}。若为文本/代码文件，建议改用 context_files 参数；也可运行 gemini_app_inspect_dom 检查页面上传按钮选择器。`
      );
    } finally {
      await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
    }
  }

  async _insertPromptAndSend(session, fullPrompt, beforeUrl = '') {
    const pasteRes = await session.evaluate(buildFocusAndPasteScript(fullPrompt));
    if (!pasteRes?.ok) {
      throw new Error('未找到可用的 Gemini 输入框，请运行 gemini_app_inspect_dom 检查页面状态。');
    }

    if (!pasteRes.usedPaste || pasteRes.editorLength === 0) {
      const lines = fullPrompt.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 0) {
          await session.send('Input.insertText', { text: lines[i] });
        }
        if (i < lines.length - 1) {
          await session.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            modifiers: 8,
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
          await session.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            modifiers: 8,
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
        }
      }
    }

    // Wait up to 3s for the Send button to become enabled after text insertion.
    const enableDeadline = Date.now() + 3000;
    let editorState = await session.evaluate(buildGetEditorStateScript());
    while (!editorState?.hasSendButton && Date.now() < enableDeadline) {
      await sleep(200);
      editorState = await session.evaluate(buildGetEditorStateScript());
    }

    const waitUntilSubmitted = async () => {
      const submitDeadline = Date.now() + 1500;
      while (Date.now() < submitDeadline) {
        await sleep(250);
        const cur = await session.evaluate(buildGetEditorStateScript());
        if (
          cur?.length === 0 ||
          cur?.isGenerating ||
          (beforeUrl && cur?.url && cur.url !== beforeUrl)
        ) {
          return { submitted: true, state: cur };
        }
      }
      const latest = await session.evaluate(buildGetEditorStateScript());
      return { submitted: false, state: latest };
    };

    const clickRes = await session.evaluate(buildClickSendScript());
    if (!clickRes?.clicked) {
      await session.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: '\r',
      });
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      });
    }

    let check = await waitUntilSubmitted();
    if (!check.submitted) {
      const rect = check.state?.sendRect || clickRes?.rect;
      if (rect) {
        await session.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: rect.x,
          y: rect.y,
          button: 'left',
          clickCount: 1,
        });
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: rect.x,
          y: rect.y,
          button: 'left',
          clickCount: 1,
        });
      } else {
        await session.send('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          text: '\r',
        });
        await session.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
        });
      }
      check = await waitUntilSubmitted();
    }

    if (!check.submitted && (check.state?.length ?? 0) > 0 && !check.state?.isGenerating) {
      throw new Error('提示词已填入输入框但未能触发发送，请检查 Gemini 页面状态。');
    }
  }

  _getReadyImages(res) {
    if (!Array.isArray(res?.images)) return [];
    return res.images.filter((img) => img && img.ready);
  }

  _contentSignature(res) {
    const text = (res?.markdown || res?.plainText || '').trim();
    const imgs = this._getReadyImages(res)
      .map((img) => `${img.src || ''}:${img.width || 0}x${img.height || 0}`)
      .join(',');
    return `${text}||${imgs}`;
  }

  _hasAnyContent(res) {
    const text = (res?.markdown || res?.plainText || '').trim();
    return text.length > 0 || this._getReadyImages(res).length > 0;
  }

  async _waitForCompletion(session, before, { timeoutMs, includeThoughts }) {
    const startWait = Date.now();
    const startPhase1Deadline = startWait + Math.min(30000, timeoutMs);
    const totalDeadline = startWait + timeoutMs;
    const beforeSig = this._contentSignature(before);
    const beforeCount = before?.responseCount || 0;
    const beforeImageCount = before?.imageCount || 0;

    let started = false;
    let latest = before;
    let lastSig = beforeSig;
    let lastChangedAt = Date.now();
    let emptyIdleSince = null;

    while (Date.now() < startPhase1Deadline) {
      const cur = await session.evaluate(buildReadLatestResponseScript({ includeThoughts }));
      const wallErr = buildWallError(cur);
      if (wallErr) throw wallErr;
      const curSig = this._contentSignature(cur);
      if (
        (cur?.responseCount ?? 0) > beforeCount ||
        (cur?.imageCount ?? 0) > beforeImageCount ||
        cur?.hasPendingImages ||
        (this._hasAnyContent(cur) && curSig !== beforeSig) ||
        cur?.isGenerating ||
        (before?.url && cur?.url && cur.url !== before.url)
      ) {
        started = true;
        latest = cur;
        if (curSig !== lastSig) {
          lastSig = curSig;
          lastChangedAt = Date.now();
        }
        break;
      }
      await sleep(350);
    }

    if (!started) {
      throw new Error('发送提问后 30 秒内未检测到 Gemini 开始生成回复，请检查本机 Chrome 页面是否发送成功。');
    }

    while (Date.now() < totalDeadline) {
      const cur = await session.evaluate(buildReadLatestResponseScript({ includeThoughts }));
      const wallErr = buildWallError(cur);
      if (wallErr) throw wallErr;

      latest = cur;
      const curSig = this._contentSignature(cur);
      if (curSig !== lastSig) {
        lastSig = curSig;
        lastChangedAt = Date.now();
      }

      const hasContent = this._hasAnyContent(cur);
      const stillBusy = Boolean(cur?.isGenerating || cur?.hasPendingImages);

      if (!stillBusy && !hasContent) {
        emptyIdleSince ??= Date.now();
        if (Date.now() - emptyIdleSince >= this.emptyIdleTimeoutMs) {
          throw new Error(
            `Gemini 已停止生成但页面未出现回复内容（可能发生空回复或服务端中断），对话链接: ${cur?.url || ''}`
          );
        }
      } else {
        emptyIdleSince = null;
      }

      const settleWindowMs = cur?.hasActionBar ? 1200 : 2200;
      if (!stillBusy && hasContent && Date.now() - lastChangedAt >= settleWindowMs) {
        return latest;
      }
      await sleep(500);
    }

    const hasPartial = this._hasAnyContent(latest);
    if (latest?.isGenerating || latest?.hasPendingImages) {
      return {
        ...latest,
        stillGenerating: true,
        timedOutWithPartial: hasPartial,
      };
    }
    if (hasPartial) {
      return {
        ...latest,
        timedOutWithPartial: true,
      };
    }
    throw new Error(
      `等待 Gemini 回复超时（>${Math.round(timeoutMs / 1000)}s）。可稍后调用 gemini_app_read_last 读取结果（对话链接: ${latest?.url || ''}）。`
    );
  }

  async _persistIfRequested(saveToFile, text) {
    if (!saveToFile || !text) return null;
    const abs = path.resolve(saveToFile);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, text, 'utf8');
    return abs;
  }

  async _downloadLatestImages(session, outputTarget, { filenamePrefix = 'gemini_image' } = {}) {
    if (!outputTarget || typeof outputTarget !== 'string') {
      throw new Error('output_dir / download_images_dir 不能为空。');
    }
    const extracted = await session.evaluate(buildExtractImagesScript(), { awaitPromise: true });
    const rawImages = Array.isArray(extracted?.images) ? extracted.images : [];
    const okImages = rawImages.filter((img) => img && img.ok && img.base64);
    const failedImages = rawImages
      .filter((img) => !img || !img.ok || !img.base64)
      .map((img) => ({
        index: img?.index ?? 0,
        error: img?.error || '提取失败',
      }));

    if (okImages.length === 0) {
      return {
        url: extracted?.url || '',
        saved: [],
        failed: failedImages,
      };
    }

    const extForMime = (mime) => {
      const m = String(mime || '').toLowerCase();
      if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
      if (m.includes('webp')) return '.webp';
      if (m.includes('gif')) return '.gif';
      return '.png';
    };

    const absTarget = path.resolve(outputTarget);
    const isFileTarget = /\.(png|jpe?g|webp|gif)$/i.test(absTarget);
    const targetDir = isFileTarget ? path.dirname(absTarget) : absTarget;
    await fs.mkdir(targetDir, { recursive: true });

    const safePrefix = String(filenamePrefix || 'gemini_image').replace(/[^a-zA-Z0-9_-]/g, '_') || 'gemini_image';
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);

    const saved = [];
    for (let i = 0; i < okImages.length; i++) {
      const img = okImages[i];
      const buf = Buffer.from(img.base64, 'base64');
      let filePath;
      if (isFileTarget) {
        if (okImages.length === 1) {
          filePath = absTarget;
        } else {
          const parsed = path.parse(absTarget);
          filePath = path.join(parsed.dir, `${parsed.name}_${i + 1}${parsed.ext}`);
        }
      } else {
        const ext = extForMime(img.mimeType);
        filePath = path.join(targetDir, `${safePrefix}_${stamp}_${i + 1}${ext}`);
      }
      await fs.writeFile(filePath, buf);
      saved.push({
        index: img.index,
        path: filePath,
        width: img.width,
        height: img.height,
        bytes: buf.length,
        mime_type: img.mimeType || 'image/png',
        method: img.method || 'unknown',
        alt: img.alt || '',
      });
    }

    return {
      url: extracted?.url || '',
      saved,
      failed: failedImages,
    };
  }

  /**
   * Checks local CDP connection, Chrome version, open Gemini tabs, and active login state.
   * @param {{ auto_launch?: boolean }} [options]
   */
  async getStatus({ auto_launch = false } = {}) {
    if (auto_launch === true) {
      await this.withLock(() => this.ensureChromeRunning());
    }
    let version;
    try {
      version = await getBrowserVersion(this.cdpUrl);
    } catch (err) {
      const autoNote = this.autoLaunch
        ? '直接调用 gemini_app_ask 或传 auto_launch=true 时会自动拉起专用 Chrome；也可手动运行 scripts/start-gemini-chrome.sh。'
        : '当前已禁用自动启动，请先运行 scripts/start-gemini-chrome.sh 启动调试版 Chrome 并登录 Gemini。';
      return {
        connected: false,
        cdp_url: this.cdpUrl,
        auto_launch: this.autoLaunch,
        chrome_version: null,
        gemini_tabs: [],
        active_tab_state: null,
        message: `无法连接本地 Chrome CDP (${this.cdpUrl}): ${err.message}。${autoNote}`,
      };
    }

    const geminiTabs = await this._findGeminiTabs();
    let activeTabState = null;

    if (geminiTabs.length > 0) {
      let session = null;
      try {
        session = await CdpSession.connect(geminiTabs[0].webSocketDebuggerUrl, 5000);
        await session.send('Runtime.enable');
        activeTabState = await session.evaluate(buildInspectPageScript());
      } catch (err) {
        activeTabState = { state: 'inspect_failed', error: err.message };
      } finally {
        session?.close();
      }
    }

    return {
      connected: true,
      cdp_url: this.cdpUrl,
      chrome_version: version?.Browser || null,
      gemini_tabs: geminiTabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
      active_tab_state: activeTabState,
      message:
        geminiTabs.length === 0
          ? 'Chrome CDP 已连接，但当前没有打开 Gemini 标签页；首次调用 gemini_app_ask 会自动打开。'
          : activeTabState?.isLoginWall
            ? 'Chrome 已连接，但 Gemini 页面处于未登录状态，请先在 Chrome 中手动登录。'
            : activeTabState?.isVerificationWall
              ? 'Chrome 已连接，但检测到人机验证，请先在 Chrome 中手动完成验证。'
              : 'Chrome CDP 与 Gemini 页面就绪。',
    };
  }

  /**
   * Returns compact DOM selector & state diagnostics without full HTML or screenshots.
   * @param {{ tab_url?: string }} [options]
   */
  async inspectDom({ tab_url } = {}) {
    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const geminiTabs = await this._findGeminiTabs();
      if (geminiTabs.length === 0) {
        throw new Error('当前没有打开的 Gemini 标签页，请先打开 https://gemini.google.com/app 或先运行 gemini_app_status。');
      }
      const target = tab_url
        ? geminiTabs.find((t) => t.url.includes(tab_url)) || geminiTabs[0]
        : geminiTabs[0];

      const session = await this._connectSession(target);
      try {
        return await session.evaluate(buildInspectPageScript());
      } finally {
        session.close();
      }
    });
  }

  /**
   * Reads the latest assistant response from an open Gemini tab, optionally waiting up to wait_seconds
   * and downloading any generated images to download_images_dir.
   */
  async readLastResponse({
    conversation_url,
    include_thoughts = false,
    save_to_file,
    download_images_dir,
    wait_seconds = 0,
  } = {}) {
    const validatedUrl = conversation_url ? assertGeminiUrl(conversation_url) : null;
    const waitMs = Math.max(0, Math.min(150, Number(wait_seconds) || 0)) * 1000;

    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const geminiTabs = await this._findGeminiTabs();
      if (geminiTabs.length === 0 && !validatedUrl) {
        throw new Error('当前没有打开的 Gemini 标签页。');
      }

      let target;
      let needNavigate = false;
      if (validatedUrl) {
        const match = geminiTabs.find((t) => t.url === validatedUrl || t.url.startsWith(validatedUrl));
        if (match) {
          target = match;
        } else if (geminiTabs.length > 0) {
          target = geminiTabs[0];
          needNavigate = true;
        } else {
          target = await createPageTarget(this.cdpUrl, validatedUrl);
        }
      } else {
        target = geminiTabs[0];
      }

      const session = await this._connectSession(target);
      try {
        if (needNavigate) {
          const loadEvent = session.waitForEvent('Page.loadEventFired', 15000).catch(() => null);
          await session.send('Page.navigate', { url: validatedUrl });
          await loadEvent;
          await this._waitForEditorReady(session, Date.now() + 20000);
        }

        let res = await session.evaluate(
          buildReadLatestResponseScript({ includeThoughts: Boolean(include_thoughts) })
        );
        let wallErr = buildWallError(res);
        if (wallErr) throw wallErr;

        if (waitMs > 0) {
          const deadline = Date.now() + waitMs;
          let lastSig = this._contentSignature(res);
          let lastChangedAt = Date.now();
          let emptyIdleSince = null;

          while (Date.now() < deadline) {
            const curSig = this._contentSignature(res);
            if (curSig !== lastSig) {
              lastSig = curSig;
              lastChangedAt = Date.now();
            }

            const hasContent = this._hasAnyContent(res);
            const stillBusy = Boolean(res?.isGenerating || res?.hasPendingImages);

            if (!stillBusy && !hasContent) {
              emptyIdleSince ??= Date.now();
              if (Date.now() - emptyIdleSince >= this.emptyIdleTimeoutMs) {
                throw new Error(
                  `Gemini 已停止生成但页面未出现回复内容（可能发生空回复或服务端中断），对话链接: ${res?.url || ''}`
                );
              }
            } else {
              emptyIdleSince = null;
            }

            const settleWindowMs = res?.hasActionBar ? 1200 : 2200;
            if (!stillBusy && hasContent && Date.now() - lastChangedAt >= settleWindowMs) {
              break;
            }

            await sleep(500);
            res = await session.evaluate(
              buildReadLatestResponseScript({ includeThoughts: Boolean(include_thoughts) })
            );
            wallErr = buildWallError(res);
            if (wallErr) throw wallErr;
          }

          const endText = (res?.markdown || res?.plainText || '').trim();
          const endImages = this._getReadyImages(res);
          if (res?.isGenerating || res?.hasPendingImages) {
            return {
              status: 'still_generating',
              is_generating: true,
              char_count: endText.length,
              image_count: endImages.length,
              conversation_url: res.url,
              preview: endText.slice(0, 500),
            };
          }
        }

        const text = (res?.markdown || res?.plainText || '').trim();
        const readyImages = this._getReadyImages(res);
        if (!text && readyImages.length === 0) {
          throw new Error('当前 Gemini 页面中未找到模型回复内容。');
        }

        let savedImages = [];
        let failedImages = [];
        if (download_images_dir && readyImages.length > 0) {
          const dl = await this._downloadLatestImages(session, download_images_dir);
          savedImages = dl.saved;
          failedImages = dl.failed;
        }

        const imageMeta = readyImages.map((img) => ({
          index: img.index,
          width: img.width,
          height: img.height,
          alt: img.alt || '',
        }));

        const savedPath = await this._persistIfRequested(save_to_file, text);
        if (savedPath) {
          return {
            saved_to: savedPath,
            char_count: text.length,
            images: imageMeta,
            saved_images: savedImages,
            failed_images: failedImages,
            is_generating: Boolean(res.isGenerating),
            conversation_url: res.url,
            preview: text.slice(0, 500),
          };
        }
        return {
          text,
          char_count: text.length,
          images: imageMeta,
          saved_images: savedImages,
          failed_images: failedImages,
          is_generating: Boolean(res.isGenerating),
          conversation_url: res.url,
        };
      } finally {
        session.close();
      }
    });
  }

  /**
   * Downloads generated images from the latest response in an open or specified Gemini conversation.
   */
  async downloadImages({
    conversation_url,
    output_dir,
    filename_prefix = 'gemini_image',
  } = {}) {
    if (!output_dir || typeof output_dir !== 'string' || !output_dir.trim()) {
      throw new Error('output_dir 不能为空（可传目录路径或单个 .png/.jpg/.webp 目标文件路径）。');
    }
    const validatedUrl = conversation_url ? assertGeminiUrl(conversation_url) : null;

    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const geminiTabs = await this._findGeminiTabs();
      if (geminiTabs.length === 0 && !validatedUrl) {
        throw new Error('当前没有打开的 Gemini 标签页。');
      }

      let target;
      let needNavigate = false;
      if (validatedUrl) {
        const match = geminiTabs.find((t) => t.url === validatedUrl || t.url.startsWith(validatedUrl));
        if (match) {
          target = match;
        } else if (geminiTabs.length > 0) {
          target = geminiTabs[0];
          needNavigate = true;
        } else {
          target = await createPageTarget(this.cdpUrl, validatedUrl);
        }
      } else {
        target = geminiTabs[0];
      }

      const session = await this._connectSession(target);
      try {
        if (needNavigate) {
          const loadEvent = session.waitForEvent('Page.loadEventFired', 15000).catch(() => null);
          await session.send('Page.navigate', { url: validatedUrl });
          await loadEvent;
          await this._waitForEditorReady(session, Date.now() + 20000);
        }

        const inspected = await session.evaluate(buildReadLatestResponseScript({ includeThoughts: false }));
        const wallErr = buildWallError(inspected);
        if (wallErr) throw wallErr;

        const dl = await this._downloadLatestImages(session, output_dir, {
          filenamePrefix: filename_prefix,
        });
        if (dl.saved.length === 0) {
          const detail = dl.failed.length > 0 ? `（失败详情: ${dl.failed.map((f) => f.error).join('; ')}）` : '';
          throw new Error(
            `当前 Gemini 最新回复中未找到可下载的生成图片${detail}。对话链接: ${dl.url || inspected?.url || ''}`
          );
        }
        return {
          conversation_url: dl.url || inspected?.url || '',
          count: dl.saved.length,
          saved_images: dl.saved,
          failed_images: dl.failed,
        };
      } finally {
        session.close();
      }
    });
  }

  /**
   * Sends a prompt (with optional local context_files and attach_files) to Gemini Web App
   * and returns extracted Markdown / generated images (or saves them to disk).
   */
  async ask({
    prompt,
    context_files = [],
    attach_files = [],
    new_chat = true,
    conversation_url,
    gem_url,
    timeout_seconds = 120,
    wait_for_completion = true,
    include_thoughts = false,
    save_to_file,
    download_images_dir,
  }) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt 不能为空。');
    }
    if (conversation_url && gem_url) {
      throw new Error('conversation_url 与 gem_url 不能同时指定。');
    }
    const validatedConvUrl = conversation_url ? assertGeminiUrl(conversation_url) : null;
    const validatedGemUrl = gem_url ? assertGeminiUrl(gem_url) : null;
    const clampedSeconds = Math.max(10, Math.min(150, Number(timeout_seconds) || 120));
    const timeoutMs = clampedSeconds * 1000;

    let fullPrompt = prompt.trim();
    if (Array.isArray(context_files) && context_files.length > 0) {
      const blocks = [];
      let totalChars = 0;
      for (const filePath of context_files) {
        const abs = path.resolve(filePath);
        const content = await fs.readFile(abs, 'utf8');
        totalChars += content.length;
        if (totalChars > MAX_INLINE_CONTEXT_CHARS) {
          throw new Error(
            `context_files 总字符数已超过上限 (${MAX_INLINE_CONTEXT_CHARS} 字符)。请拆分大文件分批审查，或改用 attach_files 作为附件上传。`
          );
        }
        const lang = guessLangFromPath(abs);
        const base = path.basename(abs);
        blocks.push(`### 文件: ${base} (${abs})\n\`\`\`${lang}\n${content}\n\`\`\``);
      }
      fullPrompt = `${blocks.join('\n\n')}\n\n${fullPrompt}`;
    }

    const hasAttachments = Array.isArray(attach_files) && attach_files.length > 0;
    if (hasAttachments) {
      for (const filePath of attach_files) {
        const abs = path.resolve(filePath);
        const stat = await fs.stat(abs).catch(() => null);
        if (!stat || !stat.isFile()) {
          throw new Error(`附件不存在或不是普通文件: ${filePath}`);
        }
      }
    }

    return this.withLock(async () => {
      const startedAt = Date.now();
      const overallDeadline = startedAt + timeoutMs;
      await this.ensureChromeRunning();
      const targetUrl = validatedConvUrl || validatedGemUrl || (new_chat ? GEMINI_APP_URL : null);
      const reuseExisting = Boolean(validatedConvUrl || validatedGemUrl || !new_chat);
      const { target, needNavigate } = await this._pickTab({ targetUrl, reuseExisting });

      await activateTarget(this.cdpUrl, target.id).catch(() => {});
      const session = await this._connectSession(target);

      try {
        if (needNavigate && targetUrl) {
          const loadEvent = session.waitForEvent('Page.loadEventFired', 15000).catch(() => null);
          await session.send('Page.navigate', { url: targetUrl });
          await loadEvent;
          await sleep(600);
        }

        await this._waitForEditorReady(session, Math.min(Date.now() + 20000, overallDeadline), {
          exactNewChat: Boolean(new_chat && !validatedConvUrl && !validatedGemUrl),
        });

        if (hasAttachments) {
          await this._uploadFiles(session, attach_files);
        }

        const before = await session.evaluate(
          buildReadLatestResponseScript({ includeThoughts: Boolean(include_thoughts) })
        );

        await this._insertPromptAndSend(session, fullPrompt, before?.url || '');

        if (wait_for_completion === false) {
          const confirmDeadline = Date.now() + 10000;
          let cur = before;
          while (Date.now() < confirmDeadline) {
            await sleep(300);
            cur = await session.evaluate(
              buildReadLatestResponseScript({ includeThoughts: Boolean(include_thoughts) })
            );
            const wallErr = buildWallError(cur);
            if (wallErr) throw wallErr;
            if (
              (before?.url && cur?.url && cur.url !== before.url) ||
              cur?.isGenerating ||
              (cur?.responseCount ?? 0) > (before?.responseCount ?? 0)
            ) {
              break;
            }
          }
          return {
            status: 'submitted',
            is_generating: Boolean(cur?.isGenerating),
            conversation_url: cur?.url || before?.url || '',
            elapsed_ms: Date.now() - startedAt,
          };
        }

        const remainingMs = Math.max(5000, overallDeadline - Date.now());
        const latest = await this._waitForCompletion(session, before, {
          timeoutMs: remainingMs,
          includeThoughts: Boolean(include_thoughts),
        });

        const text = (latest?.markdown || latest?.plainText || '').trim();
        const readyImages = this._getReadyImages(latest);
        if (latest?.stillGenerating) {
          return {
            status: 'still_generating',
            is_generating: true,
            text,
            char_count: text.length,
            image_count: readyImages.length,
            elapsed_ms: Date.now() - startedAt,
            conversation_url: latest.url,
            preview: text.slice(0, 500),
          };
        }

        if (!text && readyImages.length === 0) {
          throw new Error('Gemini 未返回有效文本或图片内容。');
        }

        let savedImages = [];
        let failedImages = [];
        if (download_images_dir && readyImages.length > 0) {
          const dl = await this._downloadLatestImages(session, download_images_dir);
          savedImages = dl.saved;
          failedImages = dl.failed;
        }

        const imageMeta = readyImages.map((img) => ({
          index: img.index,
          width: img.width,
          height: img.height,
          alt: img.alt || '',
        }));

        const elapsedMs = Date.now() - startedAt;
        const savedPath = await this._persistIfRequested(save_to_file, text);

        if (savedPath) {
          return {
            saved_to: savedPath,
            char_count: text.length,
            images: imageMeta,
            saved_images: savedImages,
            failed_images: failedImages,
            elapsed_ms: elapsedMs,
            conversation_url: latest.url,
            timed_out_partial: Boolean(latest.timedOutWithPartial),
            preview: text.slice(0, 500),
          };
        }

        return {
          text,
          char_count: text.length,
          images: imageMeta,
          saved_images: savedImages,
          failed_images: failedImages,
          elapsed_ms: elapsedMs,
          conversation_url: latest.url,
          timed_out_partial: Boolean(latest.timedOutWithPartial),
        };
      } finally {
        session.close();
      }
    });
  }
}
