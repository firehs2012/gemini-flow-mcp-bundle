import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertLoopbackCdpUrl,
  getBrowserVersion,
  listPageTargets,
  createPageTarget,
  activateTarget,
  ensureChromeRunning,
  CdpSession,
  sleep,
  DEFAULT_CHROME_BIN,
} from './cdp.mjs';
import {
  SELECTORS,
  buildInspectPageScript,
  buildFillPromptScript,
  buildClickSendScript,
  buildListTracksScript,
  buildFetchMediaBase64Script,
  buildGetSettingsMenuRectScript,
  buildExtractCreditsScript,
} from './flow-music-dom.mjs';

const FLOW_MUSIC_HOME = 'https://www.flowmusic.app/';
const FLOW_MUSIC_NEW_SESSION = 'https://www.flowmusic.app/session?t=true';

/**
 * Validates that a URL targets the official Flow Music origin.
 * @param {string} rawUrl
 * @returns {string}
 */
export function assertFlowMusicUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Flow Music URL 不能为空。');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 Flow Music URL: ${rawUrl}`);
  }
  const allowedHosts = new Set(['www.flowmusic.app', 'flowmusic.app']);
  if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname)) {
    throw new Error(`仅允许访问 https://www.flowmusic.app/...，收到: ${rawUrl}`);
  }
  return parsed.toString();
}

function isFlowMusicTabUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === 'www.flowmusic.app' || parsed.hostname === 'flowmusic.app';
  } catch {
    return false;
  }
}

function buildWallError(state) {
  if (state?.isVerificationWall) {
    return new Error(
      '检测到 Google 人机验证或安全挑战页面，已立即停止自动化操作。请到本机 Chrome 窗口中手动完成验证后重试。'
    );
  }
  if (state?.isLoginWall) {
    return new Error(
      '检测到 Flow Music (flowmusic.app) 尚未登录。请先在专用 Chrome 的 flowmusic.app 标签页点击“Log in”手动登录 Google 账号后重试。'
    );
  }
  return null;
}

function extFromContentType(contentType, url = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('audio/mpeg') || ct.includes('audio/mp3')) return '.mp3';
  if (ct.includes('audio/wav') || ct.includes('audio/x-wav')) return '.wav';
  if (ct.includes('audio/mp4') || ct.includes('audio/m4a')) return '.m4a';
  if (ct.includes('video/mp4')) return '.mp4';
  const extMatch = String(url).match(/\.(mp3|wav|m4a|mp4|ogg)(?:\?|$)/i);
  return extMatch ? `.${extMatch[1].toLowerCase()}` : '.mp3';
}

export class FlowMusicClient {
  constructor({
    cdpUrl = process.env.FLOW_CDP_URL || process.env.GEMINI_CDP_URL || 'http://127.0.0.1:9222',
    autoLaunch = process.env.FLOW_AUTO_LAUNCH_CHROME !== 'false',
    chromeBin = process.env.FLOW_CHROME_BIN || process.env.GEMINI_CHROME_BIN || DEFAULT_CHROME_BIN,
    chromeProfileDir = process.env.FLOW_CHROME_PROFILE ||
      process.env.GEMINI_CHROME_PROFILE ||
      path.join(os.homedir(), '.gemini-app-mcp-chrome'),
    launchChrome = null,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.cdpUrl = assertLoopbackCdpUrl(cdpUrl);
    this.autoLaunch = Boolean(autoLaunch);
    this.chromeBin = chromeBin;
    this.chromeProfileDir = chromeProfileDir;
    this.launchChrome = launchChrome;
    this.fetchImpl = fetchImpl;
    this._lockChain = Promise.resolve();
  }

  withLock(fn) {
    const run = this._lockChain.then(fn, fn);
    this._lockChain = run.catch(() => {});
    return run;
  }

  async ensureChromeRunning() {
    return ensureChromeRunning({
      cdpUrl: this.cdpUrl,
      autoLaunch: this.autoLaunch,
      chromeBin: this.chromeBin,
      chromeProfileDir: this.chromeProfileDir,
      launchChrome: this.launchChrome,
      initialUrl: FLOW_MUSIC_HOME,
    });
  }

  async _findMusicTabs() {
    const pages = await listPageTargets(this.cdpUrl);
    return pages.filter((t) => typeof t.url === 'string' && isFlowMusicTabUrl(t.url));
  }

  async _pickTab({ targetUrl = null, reuseExisting = true } = {}) {
    const tabs = await this._findMusicTabs();
    if (targetUrl && reuseExisting) {
      const exact = tabs.find((t) => t.url === targetUrl || t.url.startsWith(targetUrl));
      if (exact) return { target: exact, needNavigate: false };
    }
    if (tabs.length > 0) {
      return {
        target: tabs[0],
        needNavigate: Boolean(targetUrl && tabs[0].url !== targetUrl),
      };
    }
    const created = await createPageTarget(this.cdpUrl, targetUrl || FLOW_MUSIC_HOME);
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

  async _waitForEditorReady(session, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await session.evaluate(buildInspectPageScript());
      const wallErr = buildWallError(last);
      if (wallErr) throw wallErr;
      if (last?.hasEditor) return last;
      await sleep(400);
    }
    const wallErr = buildWallError(last);
    if (wallErr) throw wallErr;
    throw new Error(
      `等待 Flow Music 输入框就绪超时（当前状态: ${last?.state ?? 'unknown'}, URL: ${last?.url ?? ''}）。请调用 flow_music_inspect_dom 排查。`
    );
  }

  async _uploadInputFiles(session, selector, filePaths, label) {
    const resolved = [];
    for (const filePath of filePaths) {
      const abs = path.resolve(filePath);
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new Error(`${label}文件不存在或不是普通文件: ${filePath}`);
      }
      resolved.push(abs);
    }

    const doc = await session.send('DOM.getDocument', { depth: -1 });
    const query = await session.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    });
    if (!query?.nodeId) {
      throw new Error(`未找到${label}上传输入框 (${selector})。`);
    }
    await session.send('DOM.setFileInputFiles', {
      nodeId: query.nodeId,
      files: resolved,
    });
    await sleep(600);
  }

  async _fillAndSend(session, prompt) {
    const fillRes = await session.evaluate(buildFillPromptScript(prompt));
    if (!fillRes?.ok) {
      throw new Error('未找到 Flow Music 对话输入框，请确认已登录并位于会话页面。');
    }

    if (!fillRes.canSend) {
      await session.send('Input.insertText', { text: prompt });
      await sleep(250);
    }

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
  }

  async _fetchMediaViaNode(session, mediaUrl, maxBytes = 100 * 1024 * 1024) {
    const parsed = new URL(mediaUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error(`Node 侧仅支持 https:// 下载，收到: ${mediaUrl}`);
    }
    let cookieHeader = '';
    try {
      const { cookies = [] } = await session.send('Network.getCookies', {
        urls: [FLOW_MUSIC_HOME, mediaUrl],
      });
      cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {
      cookieHeader = '';
    }
    const headers = { referer: FLOW_MUSIC_HOME };
    if (cookieHeader) headers.cookie = cookieHeader;

    const res = await this.fetchImpl(mediaUrl, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${mediaUrl}`);
    }
    const contentType = res.headers?.get?.('content-type') || 'application/octet-stream';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Media exceeds maxBytes limit: ${buf.byteLength}`);
    }
    return { contentType, byteLength: buf.byteLength, buffer: buf };
  }

  async _downloadTracks(session, tracks, downloadDir) {
    const outDir = path.resolve(downloadDir);
    await fs.mkdir(outDir, { recursive: true });
    const saved = [];

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      if (!track?.url) continue;

      let contentType;
      let byteLength;
      let buffer;
      try {
        const data = await session.evaluate(buildFetchMediaBase64Script(track.url), {
          timeoutMs: 60000,
        });
        contentType = data.contentType;
        byteLength = data.byteLength;
        buffer = Buffer.from(data.base64, 'base64');
      } catch (err) {
        if (!String(track.url).startsWith('https://')) {
          throw err;
        }
        const nodeData = await this._fetchMediaViaNode(session, track.url);
        contentType = nodeData.contentType;
        byteLength = nodeData.byteLength;
        buffer = nodeData.buffer;
      }

      const ext = extFromContentType(contentType, track.url);
      const filename = `flow-music-${Date.now()}-${i + 1}${ext}`;
      const fullPath = path.join(outDir, filename);
      await fs.writeFile(fullPath, buffer);
      saved.push({
        type: track.type,
        path: fullPath,
        bytes: byteLength,
        source_url: track.url,
      });
    }
    return saved;
  }

  async _readCredits(session) {
    const rect = await session.evaluate(buildGetSettingsMenuRectScript());
    if (!rect?.ok) {
      return { ok: false, error: '未找到 Settings menu 按钮' };
    }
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
    await sleep(500);
    const extracted = await session.evaluate(buildExtractCreditsScript());
    await session.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await sleep(200);
    return {
      ok: Boolean(extracted?.creditsText),
      plan: rect.plan ?? null,
      creditsText: extracted?.creditsText ?? null,
      creditsNumber: extracted?.creditsNumber ?? null,
    };
  }

  async getStatus({ auto_launch = false, include_credits = false } = {}) {
    if (auto_launch === true) {
      await this.withLock(() => this.ensureChromeRunning());
    }

    let version;
    try {
      version = await getBrowserVersion(this.cdpUrl);
    } catch (err) {
      const autoNote = this.autoLaunch
        ? '调用 flow_music_generate 等工具或传 auto_launch=true 时会自动拉起专用 Chrome。'
        : '当前已禁用自动启动，请先启动调试版 Chrome。';
      return {
        connected: false,
        cdp_url: this.cdpUrl,
        auto_launch: this.autoLaunch,
        chrome_version: null,
        music_tabs: [],
        active_tab_state: null,
        credits: null,
        message: `无法连接本地 Chrome CDP (${this.cdpUrl}): ${err.message}。${autoNote}`,
      };
    }

    const musicTabs = await this._findMusicTabs();
    let activeTabState = null;
    let credits = null;

    if (musicTabs.length > 0) {
      let session = null;
      try {
        session = await this._connectSession(musicTabs[0]);
        activeTabState = await session.evaluate(buildInspectPageScript());
        if (include_credits && !activeTabState?.isLoginWall && !activeTabState?.isVerificationWall) {
          credits = await this._readCredits(session);
        }
      } catch (err) {
        activeTabState = { state: 'inspect_failed', error: err.message };
      } finally {
        session?.close();
      }
    }

    return {
      connected: true,
      cdp_url: this.cdpUrl,
      auto_launch: this.autoLaunch,
      chrome_version: version?.Browser || null,
      music_tabs: musicTabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
      active_tab_state: activeTabState,
      credits,
      message:
        musicTabs.length === 0
          ? 'Chrome CDP 已连接，当前没有打开 flowmusic.app 标签页；首次操作时会自动打开。'
          : activeTabState?.isLoginWall
            ? 'Chrome 已连接，但 Flow Music 尚未登录，请先在 flowmusic.app 标签页点击 Log in 登录。'
            : activeTabState?.isVerificationWall
              ? 'Chrome 已连接，但检测到人机验证，请先在 Chrome 中手动完成验证。'
              : 'Chrome CDP 与 Flow Music 页面就绪。',
    };
  }

  async generate({
    prompt,
    audio_files = [],
    image_files = [],
    new_session = false,
    session_url,
    wait_for_completion = true,
    timeout_seconds = 180,
    download_dir,
  }) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt 不能为空。');
    }
    const validatedSessionUrl = session_url ? assertFlowMusicUrl(session_url) : null;
    const clampedSeconds = Math.max(15, Math.min(600, Number(timeout_seconds) || 180));
    const timeoutMs = clampedSeconds * 1000;

    return this.withLock(async () => {
      const startedAt = Date.now();
      await this.ensureChromeRunning();
      const targetUrl = validatedSessionUrl || (new_session ? FLOW_MUSIC_NEW_SESSION : null);
      const { target, needNavigate } = await this._pickTab({
        targetUrl,
        reuseExisting: !new_session,
      });

      await activateTarget(this.cdpUrl, target.id).catch(() => {});
      const session = await this._connectSession(target);

      try {
        if (needNavigate && targetUrl) {
          await session.send('Page.navigate', { url: targetUrl });
          await sleep(600);
        }

        await this._waitForEditorReady(session, 20000);

        if (Array.isArray(audio_files) && audio_files.length > 0) {
          await this._uploadInputFiles(session, SELECTORS.audioFileInput, audio_files, '参考音频');
        }
        if (Array.isArray(image_files) && image_files.length > 0) {
          await this._uploadInputFiles(session, SELECTORS.imageFileInput, image_files, '参考图片');
        }

        const before = await session.evaluate(buildListTracksScript());
        const beforeUrls = new Set(before.tracks.map((t) => t.url));

        await this._fillAndSend(session, prompt.trim());

        if (!wait_for_completion) {
          await sleep(1000);
          const after = await session.evaluate(buildListTracksScript());
          return {
            submitted: true,
            session_url: after.url,
            is_generating: after.isGenerating,
            before_track_count: before.tracks.length,
            elapsed_ms: Date.now() - startedAt,
          };
        }

        const deadline = Date.now() + timeoutMs;
        let latest = before;
        let newTracks = [];
        while (Date.now() < deadline) {
          await sleep(1500);
          latest = await session.evaluate(buildListTracksScript());
          const wallErr = buildWallError(latest);
          if (wallErr) throw wallErr;

          newTracks = latest.tracks.filter((t) => !beforeUrls.has(t.url));
          if (newTracks.length > 0 && !latest.isGenerating) {
            break;
          }
        }

        let downloaded = [];
        if (download_dir && newTracks.length > 0) {
          downloaded = await this._downloadTracks(session, newTracks, download_dir);
        }

        return {
          submitted: true,
          completed: newTracks.length > 0 && !latest.isGenerating,
          timed_out: newTracks.length === 0 && Date.now() >= deadline,
          session_url: latest.url,
          new_tracks: newTracks,
          downloaded,
          elapsed_ms: Date.now() - startedAt,
        };
      } finally {
        session.close();
      }
    });
  }

  async listTracks({ session_url, download_dir, limit = 10 } = {}) {
    const validatedUrl = session_url ? assertFlowMusicUrl(session_url) : null;
    const maxItems = Math.max(1, Math.min(50, Number(limit) || 10));

    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const { target, needNavigate } = await this._pickTab({
        targetUrl: validatedUrl,
        reuseExisting: true,
      });
      const session = await this._connectSession(target);
      try {
        if (needNavigate && validatedUrl) {
          await session.send('Page.navigate', { url: validatedUrl });
          await sleep(800);
          await this._waitForEditorReady(session, 10000).catch(() => {});
        }
        const inspect = await session.evaluate(buildInspectPageScript());
        const wallErr = buildWallError(inspect);
        if (wallErr) throw wallErr;

        let res = await session.evaluate(buildListTracksScript());
        if (needNavigate && res.tracks.length === 0) {
          const deadline = Date.now() + 4000;
          while (res.tracks.length === 0 && Date.now() < deadline) {
            await sleep(400);
            res = await session.evaluate(buildListTracksScript());
          }
        }
        const sliced = res.tracks.slice(0, maxItems);
        let downloaded = [];
        if (download_dir && sliced.length > 0) {
          downloaded = await this._downloadTracks(session, sliced, download_dir);
        }
        return {
          url: res.url,
          is_generating: res.isGenerating,
          tracks: sliced,
          downloaded,
        };
      } finally {
        session.close();
      }
    });
  }

  async inspectDom({ tab_url } = {}) {
    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const tabs = await this._findMusicTabs();
      if (tabs.length === 0) {
        throw new Error('当前没有打开 flowmusic.app 标签页。');
      }
      const target = tab_url ? tabs.find((t) => t.url.includes(tab_url)) || tabs[0] : tabs[0];
      const session = await this._connectSession(target);
      try {
        return await session.evaluate(buildInspectPageScript());
      } finally {
        session.close();
      }
    });
  }
}
