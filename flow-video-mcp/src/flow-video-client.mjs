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
  buildInspectPageScript,
  buildListProjectsScript,
  buildClickNewProjectScript,
  buildReadCreditsScript,
  buildApplySettingsScript,
  buildFocusAndPasteScript,
  buildClickGenerateScript,
  buildInspectOverlaysScript,
  buildFindDropdownMenuItemScript,
  buildReadSettingsSummaryScript,
  buildEnsureIngredientsModeScript,
  buildClearAttachedAssetsScript,
  buildInspectAddMenuScript,
  buildSetAddMenuSearchScript,
  buildFindVideoThumbnailsScript,
  buildListMediaScript,
  buildFindUploadControlScript,
  buildFetchMediaBase64Script,
} from './flow-video-dom.mjs';

const FLOW_ORIGIN = 'https://flow.google.com';
const FLOW_HOME_URL = 'https://flow.google.com/';

/**
 * Validates that a URL targets the official Google Flow Studio origin.
 * @param {string} rawUrl
 * @returns {string}
 */
export function assertFlowVideoUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Flow URL 不能为空。');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 Flow URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'flow.google.com') {
    throw new Error(`仅允许访问 https://flow.google.com/...，收到: ${rawUrl}`);
  }
  return parsed.toString();
}

function buildWallError(state) {
  if (state?.isVerificationWall) {
    return new Error(
      '检测到 Google 人机验证或安全挑战页面，已立即停止自动化操作。请到本机 Chrome 窗口中手动完成验证后重试。'
    );
  }
  if (state?.isLoginWall) {
    return new Error(
      '检测到 Google Flow 未登录或登录态已过期。请到本机调试版 Chrome 窗口中手动登录 Google 账号后重试。'
    );
  }
  return null;
}

function extFromContentType(contentType, fallbackType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('video/mp4')) return '.mp4';
  if (ct.includes('video/webm')) return '.webm';
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return '.jpg';
  if (ct.includes('image/webp')) return '.webp';
  return fallbackType === 'video' ? '.mp4' : '.png';
}

export class FlowVideoClient {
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
      initialUrl: FLOW_HOME_URL,
    });
  }

  async _findFlowTabs() {
    const pages = await listPageTargets(this.cdpUrl);
    return pages.filter((t) => typeof t.url === 'string' && t.url.startsWith(FLOW_ORIGIN));
  }

  _isDashboardUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return u.origin === FLOW_ORIGIN && (u.pathname === '/' || u.pathname === '');
    } catch {
      return false;
    }
  }

  async _pickTab({ targetUrl = null, preferProjectTab = false } = {}) {
    const tabs = await this._findFlowTabs();
    if (targetUrl) {
      const exact =
        targetUrl === FLOW_HOME_URL
          ? tabs.find((t) => this._isDashboardUrl(t.url))
          : tabs.find((t) => t.url === targetUrl || t.url.startsWith(targetUrl));
      if (exact) return { target: exact, needNavigate: false };
    }
    if (preferProjectTab) {
      const proj = tabs.find((t) => /\/project\/[a-zA-Z0-9-]+/.test(t.url));
      if (proj) return { target: proj, needNavigate: Boolean(targetUrl && proj.url !== targetUrl) };
    }
    if (tabs.length > 0) {
      return {
        target: tabs[0],
        needNavigate: Boolean(targetUrl && tabs[0].url !== targetUrl),
      };
    }
    const created = await createPageTarget(this.cdpUrl, targetUrl || FLOW_HOME_URL);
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

  async _realClick(session, rect) {
    if (!rect || typeof rect.x !== 'number' || typeof rect.y !== 'number') return;
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: rect.x,
      y: rect.y,
    });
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
  }

  async _dismissPopover(session) {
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
    await sleep(250);
  }

  async _dismissAllOverlays(session, maxPresses = 3) {
    const initial = await session.evaluate(buildInspectOverlaysScript()).catch(() => null);
    if (!initial) {
      await this._dismissPopover(session);
      return;
    }
    if (initial.closedAccountPanel) {
      await sleep(200);
    }
    for (let i = 0; i < maxPresses; i++) {
      const state = i === 0 && !initial.closedAccountPanel
        ? initial
        : await session.evaluate(buildInspectOverlaysScript()).catch(() => null);
      if (!state || (state.overlayCount === 0 && state.backdropCount === 0)) {
        return;
      }
      await this._dismissPopover(session);
    }
  }

  async _applySettings(session, { mediaType, aspectRatio, count, model }) {
    await this._dismissAllOverlays(session);
    const settingsResult = await session.evaluate(
      buildApplySettingsScript({ mediaType, aspectRatio, count, model })
    );
    if (!settingsResult?.ok) {
      await this._dismissAllOverlays(session);
      throw new Error(settingsResult?.error || '应用生成参数设置失败。');
    }

    let usedInteractiveDropdown = false;

    if (settingsResult.pendingAspectRatioTriggerRect && aspectRatio) {
      usedInteractiveDropdown = true;
      await this._realClick(session, settingsResult.pendingAspectRatioTriggerRect);
      await sleep(350);
      const item = await session.evaluate(
        buildFindDropdownMenuItemScript({ query: aspectRatio, isAspectRatio: true })
      );
      if (item?.rect) {
        await this._realClick(session, item.rect);
        settingsResult.applied = settingsResult.applied || {};
        settingsResult.applied.aspectRatio = item.text;
        await sleep(300);
      } else {
        await this._dismissPopover(session);
      }
    }

    if (settingsResult.pendingModelTriggerRect && model) {
      usedInteractiveDropdown = true;
      await this._realClick(session, settingsResult.pendingModelTriggerRect);
      await sleep(350);
      const item = await session.evaluate(
        buildFindDropdownMenuItemScript({ query: model, isAspectRatio: false })
      );
      if (item?.rect) {
        await this._realClick(session, item.rect);
        settingsResult.applied = settingsResult.applied || {};
        settingsResult.applied.model = item.text;
        await sleep(300);
      } else {
        await this._dismissPopover(session);
      }
    }

    if (usedInteractiveDropdown) {
      const summary = await session.evaluate(buildReadSettingsSummaryScript()).catch(() => null);
      if (summary?.settingsText) settingsResult.settingsText = summary.settingsText;
      if (summary?.costText) settingsResult.costText = summary.costText;
    }

    await this._dismissAllOverlays(session);
    return settingsResult;
  }

  async _waitForReadyState(session, { requireEditor = false, timeoutMs = 20000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await session.evaluate(buildInspectPageScript());
      const wallErr = buildWallError(last);
      if (wallErr) throw wallErr;
      if (requireEditor ? last?.hasEditor : last?.state !== 'loading') {
        return last;
      }
      await sleep(400);
    }
    const wallErr = buildWallError(last);
    if (wallErr) throw wallErr;
    throw new Error(
      `等待 Flow 页面就绪超时（当前状态: ${last?.state ?? 'unknown'}, URL: ${last?.url ?? ''}）。请确认已登录并打开了项目页面，或调用 flow_video_inspect_dom 排查。`
    );
  }

  async _selectOptionAndAttach(session, basename, beforeCount) {
    let st = await session.evaluate(buildInspectAddMenuScript(basename));
    if ((st?.chipCount ?? 0) > beforeCount) return true;

    if (st?.matchedOption?.rect) {
      await this._realClick(session, st.matchedOption.rect);
      await sleep(550);
    }

    st = await session.evaluate(buildInspectAddMenuScript(basename));
    if ((st?.chipCount ?? 0) > beforeCount) return true;

    if (st?.menuOpen) {
      if (st?.addToPrompt && !st.addToPrompt.disabled && st.addToPrompt.rect) {
        await this._realClick(session, st.addToPrompt.rect);
        await sleep(550);
        st = await session.evaluate(buildInspectAddMenuScript(basename));
        if ((st?.chipCount ?? 0) > beforeCount) return true;
      }
      if (st?.matchedOption?.rect) {
        await this._realClick(session, st.matchedOption.rect);
        await sleep(550);
        st = await session.evaluate(buildInspectAddMenuScript(basename));
        if ((st?.chipCount ?? 0) > beforeCount) return true;
      }
    }

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      await sleep(300);
      st = await session.evaluate(buildInspectAddMenuScript(basename));
      if ((st?.chipCount ?? 0) > beforeCount) return true;
    }
    return false;
  }

  async _attachSingleReferenceFile(session, { absPath, basename }) {
    const initialMenu = await session.evaluate(buildInspectAddMenuScript(basename));
    const beforeCount = initialMenu?.chipCount ?? 0;

    let chooserEvent = null;
    const onFileChooser = (ev) => {
      chooserEvent = ev;
    };

    await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
    session.on('Page.fileChooserOpened', onFileChooser);

    try {
      let menuState = initialMenu;
      if (!menuState?.menuOpen) {
        const control = await session.evaluate(buildFindUploadControlScript());
        if (!control?.hasUploadTrigger || !control?.triggerRect) {
          throw new Error('未在 Flow 提示框找到素材上传按钮。');
        }
        await this._realClick(session, control.triggerRect);

        const openDeadline = Date.now() + 4500;
        while (Date.now() < openDeadline) {
          await sleep(250);
          if (chooserEvent?.backendNodeId) {
            await session.send('DOM.setFileInputFiles', {
              backendNodeId: chooserEvent.backendNodeId,
              files: [absPath],
            });
            await sleep(1000);
            return;
          }
          menuState = await session.evaluate(buildInspectAddMenuScript(basename));
          if (menuState?.menuOpen) break;
        }
      }

      if (!menuState?.menuOpen) {
        const fallbackControl = await session.evaluate(buildFindUploadControlScript());
        if (fallbackControl?.hasFileInput) {
          const doc = await session.send('DOM.getDocument', { depth: -1 });
          const q = await session.send('DOM.querySelector', {
            nodeId: doc.root.nodeId,
            selector: 'input[type="file"]',
          });
          if (q?.nodeId) {
            await session.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [absPath] });
            await sleep(1000);
            return;
          }
        }
        throw new Error('点击“在提示框中添加素材”后未弹出素材菜单或文件选择器。');
      }

      // Step 2a: Reuse existing same-named asset in "上传的内容" (Uploads) tab if already present
      if (menuState.uploadsTab && !menuState.uploadsTab.selected) {
        await this._realClick(session, menuState.uploadsTab.rect);
        await sleep(450);
        menuState = await session.evaluate(buildInspectAddMenuScript(basename));
      }

      let appliedSearch = false;
      if (!menuState?.matchedOption && !menuState?.isUploading && menuState?.hasSearchInput) {
        const searchRes = await session.evaluate(buildSetAddMenuSearchScript(basename));
        if (searchRes?.ok) {
          appliedSearch = true;
          await sleep(450);
          menuState = await session.evaluate(buildInspectAddMenuScript(basename));
        }
      }

      if (menuState?.matchedOption && !menuState.isUploading) {
        const attached = await this._selectOptionAndAttach(session, basename, beforeCount);
        if (appliedSearch) {
          await session.evaluate(buildSetAddMenuSearchScript('')).catch(() => {});
        }
        if (attached) return;
      }

      if (appliedSearch) {
        await session.evaluate(buildSetAddMenuSearchScript('')).catch(() => {});
        await sleep(250);
        menuState = await session.evaluate(buildInspectAddMenuScript(basename));
      }

      // Step 2b: Upload fresh via "上传媒体" (Upload media) button if not already uploading
      if (!menuState?.isUploading) {
        if (!menuState?.uploadMediaRect) {
          throw new Error('未在 Flow 素材抽屉中找到“上传媒体”按钮。');
        }
        chooserEvent = null;
        await this._realClick(session, menuState.uploadMediaRect);

        const chooserDeadline = Date.now() + 8000;
        while (!chooserEvent && Date.now() < chooserDeadline) {
          await sleep(150);
        }

        if (chooserEvent?.backendNodeId) {
          await session.send('DOM.setFileInputFiles', {
            backendNodeId: chooserEvent.backendNodeId,
            files: [absPath],
          });
        } else {
          const ctrl = await session.evaluate(buildFindUploadControlScript());
          if (!ctrl?.hasFileInput) {
            throw new Error(`点击“上传媒体”后等待文件选择器超时 (${basename})。`);
          }
          const doc = await session.send('DOM.getDocument', { depth: -1 });
          const q = await session.send('DOM.querySelector', {
            nodeId: doc.root.nodeId,
            selector: 'input[type="file"]',
          });
          if (!q?.nodeId) {
            throw new Error('DOM.querySelector 未命中 input[type="file"]');
          }
          await session.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [absPath] });
        }
      }

      // Step 2c: Handle first-time consent dialog ("此图片的使用权" -> "我同意") and wait for upload + attach
      const uploadDeadline = Date.now() + 45000;
      while (Date.now() < uploadDeadline) {
        await sleep(600);
        menuState = await session.evaluate(buildInspectAddMenuScript(basename));

        if ((menuState?.chipCount ?? 0) > beforeCount) {
          return;
        }

        if (menuState?.consentAgreeRect) {
          await this._realClick(session, menuState.consentAgreeRect);
          await sleep(400);
          continue;
        }

        if (!menuState?.menuOpen) {
          await sleep(400);
          const recheck = await session.evaluate(buildInspectAddMenuScript(basename));
          if ((recheck?.chipCount ?? 0) > beforeCount) return;
          const reopenCtrl = await session.evaluate(buildFindUploadControlScript());
          if (reopenCtrl?.triggerRect) {
            await this._realClick(session, reopenCtrl.triggerRect);
            await sleep(500);
          }
          continue;
        }

        if (!menuState.isUploading && menuState.matchedOption) {
          if (menuState.matchedOption.hasPlaceholderIcon) {
            await sleep(400);
          }
          const attached = await this._selectOptionAndAttach(session, basename, beforeCount);
          if (attached) return;
        }
      }

      throw new Error(`上传并挂载参考图超时 (45s): ${basename}`);
    } finally {
      session.off('Page.fileChooserOpened', onFileChooser);
      await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
    }
  }

  async _uploadFiles(session, referenceFiles) {
    const resolved = [];
    for (const filePath of referenceFiles) {
      const absPath = path.resolve(filePath);
      const stat = await fs.stat(absPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new Error(`参考素材文件不存在: ${filePath}`);
      }
      resolved.push({ absPath, basename: path.basename(absPath) });
    }

    await this._dismissAllOverlays(session);

    const ensured = await session.evaluate(buildEnsureIngredientsModeScript()).catch(() => null);
    if (ensured?.switched) {
      await this._dismissAllOverlays(session);
    }

    const cleared = await session.evaluate(buildClearAttachedAssetsScript()).catch(() => null);
    if (cleared?.cleared > 0) {
      await sleep(300);
    }

    const control = await session.evaluate(buildFindUploadControlScript());
    if (!control?.hasUploadTrigger && control?.hasFileInput) {
      const doc = await session.send('DOM.getDocument', { depth: -1 });
      const q = await session.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: 'input[type="file"]',
      });
      if (!q?.nodeId) throw new Error('DOM.querySelector 未命中 input[type="file"]');
      await session.send('DOM.setFileInputFiles', {
        nodeId: q.nodeId,
        files: resolved.map((f) => f.absPath),
      });
      await sleep(1000);
      return;
    }

    for (const file of resolved) {
      await this._attachSingleReferenceFile(session, file);
      await this._dismissAllOverlays(session);
      await sleep(250);
    }
  }

  async _insertPromptAndGenerate(session, prompt, beforeCounts = null) {
    await this._dismissAllOverlays(session);

    const pasteRes = await session.evaluate(buildFocusAndPasteScript(prompt));
    if (!pasteRes?.ok) {
      throw new Error('未找到 Flow 提示词输入框，请确认当前在项目页面或调用 flow_video_inspect_dom 排查。');
    }

    if (!pasteRes.usedPaste || pasteRes.editorLength === 0) {
      const lines = prompt.split(/\r?\n/);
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

    let clickRes = null;
    const enableDeadline = Date.now() + 2500;
    while (Date.now() < enableDeadline) {
      await sleep(300);
      clickRes = await session.evaluate(buildClickGenerateScript());
      if (clickRes?.clicked) break;
    }

    if (!clickRes?.clicked) {
      throw new Error('点击“开始生成”按钮失败（按钮可能仍为禁用状态，请确认文本已成功写入或检查积分是否充足）。');
    }

    if (!clickRes.rect) {
      return null;
    }

    await this._realClick(session, clickRes.rect);

    const isSubmittedState = (st) => {
      if (!st) return false;
      if (st.isGenerating) return true;
      if (!st.canGenerate) return true;
      if (typeof st.editorTextLength === 'number' && st.editorTextLength === 0) return true;
      if (
        beforeCounts &&
        (st.videoCount > beforeCounts.videos || st.imageCount > beforeCounts.images)
      ) {
        return true;
      }
      return false;
    };

    let retried = false;
    const confirmDeadline = Date.now() + 4500;
    let lastState = null;
    while (Date.now() < confirmDeadline) {
      await sleep(400);
      lastState = await session.evaluate(buildInspectPageScript());
      const wallErr = buildWallError(lastState);
      if (wallErr) throw wallErr;
      if (isSubmittedState(lastState)) {
        return lastState;
      }
      if (!retried && Date.now() + 2200 >= confirmDeadline) {
        retried = true;
        await this._dismissAllOverlays(session);
        const retryClick = await session.evaluate(buildClickGenerateScript());
        if (retryClick?.clicked && retryClick.rect) {
          await this._realClick(session, retryClick.rect);
        }
      }
    }

    throw new Error(
      '已点击“开始生成”按钮，但 Flow 未提交生成请求（提示词仍停留在输入框中）。请检查页面是否有弹窗遮挡或当前模型配额受限。'
    );
  }

  async _hydrateVideos(session, targetId, maxThumbs = 10) {
    const res = await session.evaluate(buildFindVideoThumbnailsScript(maxThumbs)).catch(() => null);
    const thumbs = Array.isArray(res?.thumbs) ? res.thumbs : [];
    if (thumbs.length === 0) return 0;

    if (targetId) {
      await activateTarget(this.cdpUrl, targetId).catch(() => {});
      await sleep(250);
    }
    for (const item of thumbs) {
      await session
        .send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: item.x,
          y: item.y,
        })
        .catch(() => {});
      await sleep(500);
    }
    return thumbs.length;
  }

  async _fetchMediaViaNode(session, mediaUrl, maxBytes = 100 * 1024 * 1024) {
    const parsed = new URL(mediaUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error(`Node 侧仅支持 https:// 下载，收到: ${mediaUrl}`);
    }
    let cookieHeader = '';
    try {
      const { cookies = [] } = await session.send('Network.getCookies', {
        urls: [FLOW_HOME_URL, mediaUrl],
      });
      cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {
      cookieHeader = '';
    }
    const headers = { referer: FLOW_HOME_URL };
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

  async _downloadItems(session, items, downloadDir) {
    const outDir = path.resolve(downloadDir);
    await fs.mkdir(outDir, { recursive: true });
    const saved = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item?.url) continue;

      const rawUrl = String(item.url);
      const candidateUrls =
        item.type === 'image' && /\/asb\/[^?#]+=s\d+[^&?#]*$/i.test(rawUrl)
          ? [rawUrl.replace(/=s\d+[^&?#]*$/i, '=s0'), rawUrl]
          : [rawUrl];

      let contentType;
      let byteLength;
      let buffer;
      let downloadedUrl = rawUrl;
      let lastErr = null;

      for (const candidateUrl of candidateUrls) {
        try {
          try {
            const data = await session.evaluate(buildFetchMediaBase64Script(candidateUrl), {
              timeoutMs: 60000,
            });
            contentType = data.contentType;
            byteLength = data.byteLength;
            buffer = Buffer.from(data.base64, 'base64');
            downloadedUrl = candidateUrl;
            lastErr = null;
            break;
          } catch (err) {
            if (!candidateUrl.startsWith('https://')) {
              throw err;
            }
            const nodeData = await this._fetchMediaViaNode(session, candidateUrl);
            contentType = nodeData.contentType;
            byteLength = nodeData.byteLength;
            buffer = nodeData.buffer;
            downloadedUrl = candidateUrl;
            lastErr = null;
            break;
          }
        } catch (err) {
          lastErr = err;
        }
      }

      if (lastErr) {
        throw lastErr;
      }

      const ext = extFromContentType(contentType, item.type);
      const filename = `flow-${item.type}-${Date.now()}-${i + 1}${ext}`;
      const fullPath = path.join(outDir, filename);
      await fs.writeFile(fullPath, buffer);
      saved.push({
        type: item.type,
        path: fullPath,
        bytes: byteLength,
        source_url: downloadedUrl,
      });
    }
    return saved;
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
        ? '调用 flow_video_generate / flow_video_list_projects 等工具或传 auto_launch=true 时会自动拉起专用 Chrome。'
        : '当前已禁用自动启动，请先启动调试版 Chrome。';
      return {
        connected: false,
        cdp_url: this.cdpUrl,
        auto_launch: this.autoLaunch,
        chrome_version: null,
        flow_tabs: [],
        active_tab_state: null,
        credits: null,
        message: `无法连接本地 Chrome CDP (${this.cdpUrl}): ${err.message}。${autoNote}`,
      };
    }

    const flowTabs = await this._findFlowTabs();
    let activeTabState = null;
    let credits = null;

    if (flowTabs.length > 0) {
      let session = null;
      try {
        session = await this._connectSession(flowTabs[0]);
        activeTabState = await session.evaluate(buildInspectPageScript());
        if (include_credits && !activeTabState?.isLoginWall && !activeTabState?.isVerificationWall) {
          credits = await session.evaluate(buildReadCreditsScript());
          if (credits?.ok && !credits?.closedByButton) {
            await this._dismissPopover(session);
          }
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
      flow_tabs: flowTabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
      active_tab_state: activeTabState,
      credits,
      message:
        flowTabs.length === 0
          ? 'Chrome CDP 已连接，当前没有打开 flow.google.com 标签页；首次操作时会自动打开。'
          : activeTabState?.isLoginWall
            ? 'Chrome 已连接，但 Flow 处于未登录状态，请先在 Chrome 中登录。'
            : activeTabState?.isVerificationWall
              ? 'Chrome 已连接，但检测到人机验证，请先在 Chrome 中手动完成验证。'
              : 'Chrome CDP 与 Google Flow 页面就绪。',
    };
  }

  async listProjects() {
    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const { target, needNavigate } = await this._pickTab({ targetUrl: FLOW_HOME_URL });
      const session = await this._connectSession(target);
      try {
        if (needNavigate || /\/project\//.test(target.url)) {
          await session.send('Page.navigate', { url: FLOW_HOME_URL });
          await sleep(600);
        }
        await this._waitForReadyState(session, { requireEditor: false });
        const deadline = Date.now() + 6000;
        let res = await session.evaluate(buildListProjectsScript());
        while (res.projects.length === 0 && Date.now() < deadline) {
          await sleep(400);
          res = await session.evaluate(buildListProjectsScript());
        }
        return res;
      } finally {
        session.close();
      }
    });
  }

  async createProject() {
    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const { target, needNavigate } = await this._pickTab({ targetUrl: FLOW_HOME_URL });
      await activateTarget(this.cdpUrl, target.id).catch(() => {});
      const session = await this._connectSession(target);
      try {
        if (needNavigate || /\/project\//.test(target.url)) {
          await session.send('Page.navigate', { url: FLOW_HOME_URL });
          await sleep(600);
        }
        await this._waitForReadyState(session, { requireEditor: false });
        const clicked = await session.evaluate(buildClickNewProjectScript());
        if (!clicked?.clicked) {
          throw new Error('未在 Flow 首页找到“新建项目”按钮。');
        }
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          const state = await session.evaluate(buildInspectPageScript());
          const wallErr = buildWallError(state);
          if (wallErr) throw wallErr;
          if (state?.isProjectPage && state?.hasEditor) {
            return {
              created: true,
              project_url: state.url,
              title: state.title,
              settings_summary: state.settingsSummary,
            };
          }
          await sleep(400);
        }
        throw new Error('已点击新建项目，但 20 秒内未跳转到项目编辑器页面。');
      } finally {
        session.close();
      }
    });
  }

  async generate({
    prompt,
    project_url,
    media_type,
    aspect_ratio,
    count,
    model,
    reference_files = [],
    wait_for_completion = false,
    timeout_seconds = 240,
    download_dir,
  }) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt 不能为空。');
    }
    const validatedProjectUrl = project_url ? assertFlowVideoUrl(project_url) : null;
    const clampedSeconds = Math.max(15, Math.min(600, Number(timeout_seconds) || 240));
    const timeoutMs = clampedSeconds * 1000;

    if (Array.isArray(reference_files) && reference_files.length > 0) {
      for (const filePath of reference_files) {
        const abs = path.resolve(filePath);
        const stat = await fs.stat(abs).catch(() => null);
        if (!stat || !stat.isFile()) {
          throw new Error(`参考文件不存在或不是普通文件: ${filePath}`);
        }
      }
    }

    return this.withLock(async () => {
      const startedAt = Date.now();
      await this.ensureChromeRunning();
      const { target, needNavigate } = await this._pickTab({
        targetUrl: validatedProjectUrl,
        preferProjectTab: !validatedProjectUrl,
      });

      if (!validatedProjectUrl && !/\/project\/[a-zA-Z0-9-]+/.test(target.url)) {
        throw new Error(
          '当前 Flow 标签页停留在首页，未指定 project_url。请传入 project_url，或先调用 flow_video_list_projects / flow_video_create_project。'
        );
      }

      await activateTarget(this.cdpUrl, target.id).catch(() => {});
      const session = await this._connectSession(target);

      try {
        if (needNavigate && validatedProjectUrl) {
          await session.send('Page.navigate', { url: validatedProjectUrl });
          await sleep(600);
        }

        const readyState = await this._waitForReadyState(session, { requireEditor: true });

        let settingsResult = null;
        if (media_type || aspect_ratio || count !== undefined || model) {
          settingsResult = await this._applySettings(session, {
            mediaType: media_type,
            aspectRatio: aspect_ratio,
            count,
            model,
          });
        }

        const uploadedBasenames = new Set();
        if (Array.isArray(reference_files) && reference_files.length > 0) {
          for (const f of reference_files) {
            uploadedBasenames.add(path.basename(f).trim().toLowerCase());
          }
          await this._uploadFiles(session, reference_files);
        }

        const normalizeBase = (u) => String(u || '').replace(/=(?:mm|s\d+)[^&?#]*$/i, '');
        const beforeMedia = await session.evaluate(buildListMediaScript());
        const beforeUrls = new Set([
          ...beforeMedia.videos.map((v) => v.url),
          ...beforeMedia.images.map((i) => i.url),
        ]);
        const beforeBases = new Set([
          ...beforeMedia.videos.map((v) => normalizeBase(v.url)),
          ...beforeMedia.images.map((i) => normalizeBase(i.url)),
        ]);
        const beforeMediaIds = new Set(
          [...beforeMedia.videos, ...beforeMedia.images].map((m) => m.mediaId).filter(Boolean)
        );

        const isNewMediaItem = (item) => {
          if (!item?.url) return false;
          if (item.mediaId && beforeMediaIds.has(item.mediaId)) return false;
          if (beforeUrls.has(item.url)) return false;
          if (beforeBases.has(normalizeBase(item.url))) return false;
          if (
            item.type === 'image' &&
            item.title &&
            uploadedBasenames.has(String(item.title).trim().toLowerCase())
          ) {
            return false;
          }
          return true;
        };

        await this._insertPromptAndGenerate(session, prompt.trim(), {
          videos: beforeMedia.videos.length,
          images: beforeMedia.images.length,
        });

        if (!wait_for_completion) {
          await sleep(800);
          const afterSubmit = await session.evaluate(buildInspectPageScript());
          return {
            submitted: true,
            project_url: afterSubmit.url,
            settings_summary: settingsResult?.settingsText || afterSubmit.settingsSummary || readyState.settingsSummary,
            cost_text: settingsResult?.costText || null,
            attached_reference_count: Array.isArray(reference_files) ? reference_files.length : 0,
            before_video_count: beforeMedia.videos.length,
            before_image_count: beforeMedia.images.length,
            is_generating: afterSubmit.isGenerating,
            elapsed_ms: Date.now() - startedAt,
          };
        }

        const deadline = Date.now() + timeoutMs;
        let latest = beforeMedia;
        let newItems = [];
        while (Date.now() < deadline) {
          await sleep(1500);
          latest = await session.evaluate(buildListMediaScript());
          const wallErr = buildWallError(latest);
          if (wallErr) throw wallErr;

          newItems = [
            ...latest.videos.filter(isNewMediaItem),
            ...latest.images.filter(isNewMediaItem),
          ];
          const allImagesLoaded = newItems.every(
            (item) => item.type !== 'image' || item.complete !== false
          );
          if (newItems.length > 0 && allImagesLoaded && !latest.isGenerating) {
            if (newItems.some((item) => item.isVideoThumbnail)) {
              await this._hydrateVideos(session, target.id, newItems.length);
              latest = await session.evaluate(buildListMediaScript());
              newItems = [
                ...latest.videos.filter(isNewMediaItem),
                ...latest.images.filter(isNewMediaItem),
              ];
            }
            break;
          }
        }

        let downloaded = [];
        if (download_dir && newItems.length > 0) {
          downloaded = await this._downloadItems(session, newItems, download_dir);
        }

        return {
          submitted: true,
          completed: newItems.length > 0 && !latest.isGenerating,
          timed_out: newItems.length === 0 && Date.now() >= deadline,
          project_url: latest.url,
          settings_summary: settingsResult?.settingsText || readyState.settingsSummary,
          cost_text: settingsResult?.costText || null,
          new_media: newItems,
          downloaded,
          elapsed_ms: Date.now() - startedAt,
        };
      } finally {
        session.close();
      }
    });
  }

  async listMedia({ project_url, download_dir, limit = 10 } = {}) {
    const validatedUrl = project_url ? assertFlowVideoUrl(project_url) : null;
    const maxItems = Math.max(1, Math.min(50, Number(limit) || 10));

    return this.withLock(async () => {
      await this.ensureChromeRunning();
      const { target, needNavigate } = await this._pickTab({
        targetUrl: validatedUrl,
        preferProjectTab: !validatedUrl,
      });
      const session = await this._connectSession(target);
      try {
        if (needNavigate && validatedUrl) {
          await session.send('Page.navigate', { url: validatedUrl });
          await sleep(600);
        }
        await this._waitForReadyState(session, { requireEditor: false });
        await this._hydrateVideos(session, target.id, maxItems);
        const media = await session.evaluate(buildListMediaScript());
        const combined = [...media.videos, ...media.images]
          .sort(
            (a, b) =>
              (a.domOrder ?? Number.MAX_SAFE_INTEGER) - (b.domOrder ?? Number.MAX_SAFE_INTEGER)
          )
          .slice(0, maxItems);
        let downloaded = [];
        if (download_dir && combined.length > 0) {
          downloaded = await this._downloadItems(session, combined, download_dir);
        }
        return {
          url: media.url,
          is_generating: media.isGenerating,
          videos: media.videos.slice(0, maxItems),
          images: media.images.slice(0, maxItems),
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
      const tabs = await this._findFlowTabs();
      if (tabs.length === 0) {
        throw new Error('当前没有打开 flow.google.com 标签页。');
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
