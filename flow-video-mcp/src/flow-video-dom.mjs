/**
 * Centralized selectors for Google Flow Video/Image Studio (https://flow.google.com).
 */
export const SELECTORS = {
  editor: [
    'div.ProseMirror[role="textbox"]',
    'div[contenteditable="true"][role="textbox"]',
    'div.ProseMirror',
  ],
  generateButtonEnabled: [
    'button[aria-label="开始生成"]:not([disabled])',
    'button[aria-label*="Generate" i]:not([disabled])',
    'button[aria-label*="Create" i]:not([disabled])',
  ],
  generateButtonAny: [
    'button[aria-label="开始生成"]',
    'button[aria-label*="Generate" i]',
    'button[aria-label*="Create" i]',
  ],
  settingsTrigger: [
    'button[aria-label="设置触发器"]',
    'button[aria-label*="Settings trigger" i]',
    'button[aria-label*="设置"]',
  ],
  modelDropdownTrigger: [
    'button[aria-label="选择模型系列"]',
    'button[aria-label*="Choose model" i]',
    'button[aria-label*="Select model" i]',
  ],
  accountTrigger: [
    '[aria-label="账号详情"]',
    '[aria-label*="Account details" i]',
  ],
  accountClose: [
    'button[aria-label="关闭账号面板"]',
    'button[aria-label*="Close account" i]',
  ],
  addAssetTrigger: [
    'button[aria-label="在提示框中添加素材"]',
    'button.add-menu-trigger',
    'button[aria-label*="Add asset" i]',
    'button[aria-label*="Add to prompt" i]',
    'button[aria-label*="Add media" i]',
  ],
  aspectRatioDropdownTrigger: [
    'button[aria-label^="宽高比"]',
    'button[aria-label*="宽高比"]',
    'button[aria-label*="Aspect ratio" i]',
    'button.aspect-ratio-menu-trigger',
  ],
  stopIndicators: [
    'button[aria-label*="停止"]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Cancel" i]',
    '[role="progressbar"][aria-busy="true"]',
  ],
  projectLinks: [
    'a[aria-label="打开项目"]',
    'a[aria-label*="Open project" i]',
    'a[href*="/project/"]',
  ],
  // Only visible interactive challenge markers; never hidden g-recaptcha-response!
  verificationMarkers: [
    '#captcha-form',
    'iframe[src*="recaptcha/api2/bframe"]',
    'iframe[src*="recaptcha/enterprise/bframe"]',
  ],
  loginMarkers: [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'button[data-test-id="sign-in-button"]',
  ],
};

const SHARED_HELPERS = `
const SELECTORS = ${JSON.stringify(SELECTORS)};

function isVisible(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findFirstVisible(selectors, root = document) {
  for (const sel of selectors) {
    let nodes;
    try {
      nodes = root.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of nodes) {
      if (isVisible(el)) return { el, selector: sel };
    }
  }
  return null;
}

function detectWalls(hasEditor, hasProjects) {
  const href = String(window.location.href || '');
  let isVerificationWall =
    href.includes('/sorry/') || href.includes('accounts.google.com/v3/signin/challenge');

  if (!isVerificationWall) {
    for (const sel of SELECTORS.verificationMarkers) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (!isVisible(el)) continue;
        if (el.tagName === 'IFRAME') {
          const r = el.getBoundingClientRect();
          if (r.width > 100 && r.height > 100) {
            isVerificationWall = true;
            break;
          }
        } else {
          isVerificationWall = true;
          break;
        }
      }
      if (isVerificationWall) break;
    }
  }

  const hasAccountBadge = Boolean(findFirstVisible(SELECTORS.accountTrigger));
  let isLoginWall = false;
  if (!hasEditor && !hasProjects && !hasAccountBadge) {
    if (href.includes('accounts.google.com')) {
      isLoginWall = true;
    } else if (findFirstVisible(SELECTORS.loginMarkers)) {
      isLoginWall = true;
    } else {
      const btns = Array.from(document.querySelectorAll('a, button'));
      for (const btn of btns) {
        if (!isVisible(btn)) continue;
        const label = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
        if (/^(Sign in|Log in|登录)$/i.test(label)) {
          isLoginWall = true;
          break;
        }
      }
    }
  }

  return { isVerificationWall, isLoginWall };
}

function centerOf(el) {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

function normalizeAsbBase(url) {
  return String(url || '').replace(/=(?:mm|s\\d+)[^&?#]*$/i, '');
}

function isVideoThumbnailImg(img) {
  if (!img) return false;
  if (typeof img.closest === 'function') {
    if (img.closest('flow-image-tile')) return false;
    if (img.closest('flow-video-tile')) return true;
  }
  const alt = String(img?.alt || '');
  if (/视频缩略图|video\\s*thumbnail/i.test(alt)) return true;
  if (/显示用户图片的图块|user\\s*image|generated\\s*image|生成的图片/i.test(alt)) return false;
  const src = img?.currentSrc || img?.src || '';
  if (!/\\/asb\\//.test(src)) return false;
  const card =
    (typeof img.closest === 'function' &&
      img.closest('flow-grid-tile-container, [role="listitem"], article, figure, button, a')) ||
    img.parentElement;
  if (!card) return false;
  return /play_circle|play_arrow/i.test(String(card.innerText || ''));
}

function collectMedia() {
  const nodeOrder = new Map();
  Array.from(document.querySelectorAll('video, img')).forEach((el, idx) => {
    nodeOrder.set(el, idx);
  });

  const videos = [];
  const videoSeen = new Set();
  const videoBases = new Set();
  for (const v of Array.from(document.querySelectorAll('video'))) {
    if (typeof v.closest === 'function' && v.closest('flow-prompt-box, .cdk-overlay-container, .cdk-overlay-pane')) {
      continue;
    }
    const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
    if (!src || videoSeen.has(src)) continue;
    videoSeen.add(src);
    videoBases.add(normalizeAsbBase(src));
    const gridTile = typeof v.closest === 'function' ? v.closest('flow-grid-tile-container') : null;
    videos.push({
      type: 'video',
      url: src,
      mediaId: v.getAttribute('data-media-id') || null,
      title: gridTile?.getAttribute('aria-label') || null,
      poster: v.poster || null,
      visible: isVisible(v),
      domOrder: nodeOrder.get(v) ?? Number.MAX_SAFE_INTEGER,
    });
  }

  const images = [];
  const imageSeen = new Set();
  for (const img of Array.from(document.querySelectorAll('img'))) {
    if (
      typeof img.closest === 'function' &&
      img.closest('flow-prompt-box, .cdk-overlay-container, .cdk-overlay-pane, flow-account-panel, header, nav')
    ) {
      continue;
    }
    const src = img.currentSrc || img.src || '';
    if (!src || imageSeen.has(src)) continue;
    if (
      src.includes('ssl.gstatic.com') ||
      src.includes('www.gstatic.com') ||
      src.includes('lh3.google.com/u/0/ogw') ||
      src.includes('lh3.googleusercontent.com/a/') ||
      src.startsWith('data:image/svg')
    ) {
      continue;
    }
    const inMediaTile =
      typeof img.closest === 'function' && Boolean(img.closest('flow-image-tile, flow-video-tile'));
    const r = img.getBoundingClientRect();
    const natW = img.naturalWidth || 0;
    const natH = img.naturalHeight || 0;
    if (inMediaTile) {
      if (r.width < 24 || r.height < 24) continue;
    } else {
      if (r.width < 80 || r.height < 80) continue;
      if (natW > 0 && natH > 0 && (natW < 120 || natH < 120)) continue;
    }
    const isThumb = isVideoThumbnailImg(img);
    if (isThumb && videoBases.has(normalizeAsbBase(src))) {
      continue;
    }
    imageSeen.add(src);
    const gridTile = typeof img.closest === 'function' ? img.closest('flow-grid-tile-container') : null;
    images.push({
      type: 'image',
      url: src,
      mediaId: img.getAttribute('data-media-id') || null,
      title: gridTile?.getAttribute('aria-label') || null,
      alt: img.alt || '',
      width: natW || Math.round(r.width),
      height: natH || Math.round(r.height),
      complete: Boolean(img.complete && (natW > 0 || !inMediaTile)),
      isVideoThumbnail: isThumb,
      domOrder: nodeOrder.get(img) ?? Number.MAX_SAFE_INTEGER,
    });
  }

  return { videos, images };
}

function isFlowGenerating() {
  if (findFirstVisible(SELECTORS.stopIndicators)) return true;
  const progressBars = Array.from(document.querySelectorAll('[role="progressbar"]'));
  for (const bar of progressBars) {
    if (typeof bar.closest === 'function' && bar.closest('.cdk-overlay-container, .cdk-overlay-pane')) {
      continue;
    }
    if (isVisible(bar)) return true;
  }
  const tileProgressNodes = Array.from(
    document.querySelectorAll(
      'flow-grid-tile-container [class*="generating"], flow-grid-tile-container [class*="progress"], flow-grid-tile-container [class*="pending"], flow-grid-tile-container [class*="loading"], [class*="generating"], [class*="pending"]'
    )
  );
  for (const node of tileProgressNodes) {
    if (!isVisible(node)) continue;
    const txt = String(node.innerText || '').trim();
    if (/^\\d{1,3}%$/.test(txt)) return true;
  }
  return false;
}
`;

/**
 * Inspects current Flow page state, settings summary, media counts, and matched selectors.
 */
export function buildInspectPageScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const href = String(window.location.href || '');
    const isProjectPage = /\\/project\\/[a-zA-Z0-9-]+/.test(href);
    const editorMatch = findFirstVisible(SELECTORS.editor);
    const genEnabledMatch = findFirstVisible(SELECTORS.generateButtonEnabled);
    const genAnyMatch = findFirstVisible(SELECTORS.generateButtonAny);
    const settingsMatch = findFirstVisible(SELECTORS.settingsTrigger);
    const accountMatch = findFirstVisible(SELECTORS.accountTrigger);
    const addAssetMatch = findFirstVisible(SELECTORS.addAssetTrigger);
    const projectLinks = document.querySelectorAll(SELECTORS.projectLinks.join(','));
    const hasEditor = Boolean(editorMatch);
    const hasProjects = projectLinks.length > 0;
    const { isVerificationWall, isLoginWall } = detectWalls(hasEditor, hasProjects);
    const generating = isFlowGenerating();
    const media = collectMedia();

    let state = 'loading';
    if (isVerificationWall) state = 'verification_wall';
    else if (isLoginWall) state = 'login_wall';
    else if (generating) state = 'generating';
    else if (isProjectPage && hasEditor) state = 'project_ready';
    else if (hasProjects || accountMatch) state = 'dashboard_ready';

    const settingsSummary = settingsMatch
      ? String(settingsMatch.el.innerText || '').replace(/\\s+/g, ' ').trim()
      : null;
    const editorText = editorMatch
      ? String(editorMatch.el.innerText || editorMatch.el.textContent || '').trim()
      : '';
    const attachedAssetCount = document.querySelectorAll('flow-prompt-box flow-ingredient-chip').length;

    return {
      url: href,
      title: String(document.title || ''),
      isProjectPage,
      state,
      hasEditor,
      editorTextLength: editorText.length,
      attachedAssetCount,
      canGenerate: Boolean(genEnabledMatch),
      hasGenerateButton: Boolean(genAnyMatch),
      settingsSummary,
      isGenerating: generating,
      videoCount: media.videos.length,
      imageCount: media.images.length,
      hasAccountBadge: Boolean(accountMatch),
      isVerificationWall,
      isLoginWall,
      matchedSelectors: {
        editor: editorMatch?.selector ?? null,
        generateButton: genAnyMatch?.selector ?? null,
        settingsTrigger: settingsMatch?.selector ?? null,
        addAssetTrigger: addAssetMatch?.selector ?? null,
        accountTrigger: accountMatch?.selector ?? null,
      },
    };
  })()`;
}

/**
 * Lists Flow projects visible on the dashboard (`https://flow.google.com/`).
 */
export function buildListProjectsScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const seen = new Set();
    const projects = [];
    for (const sel of SELECTORS.projectLinks) {
      let links;
      try {
        links = Array.from(document.querySelectorAll(sel));
      } catch {
        continue;
      }
      for (const link of links) {
        const rawHref = link.getAttribute('href') || '';
        const match = rawHref.match(/\\/project\\/([a-zA-Z0-9-]+)/);
        if (!match) continue;
        const id = match[1];
        if (seen.has(id)) continue;
        seen.add(id);

        const card = link.closest('[role="listitem"], article, section') || link.parentElement;
        let title = '';
        if (card) {
          const textLines = String(card.innerText || '')
            .split('\\n')
            .map((s) => s.trim())
            .filter((s) => s && !/^(edit|delete|more_vert)$/i.test(s));
          title = textLines[0] || '';
        }
        projects.push({
          id,
          url: new URL(rawHref, window.location.origin).toString(),
          title: title || null,
        });
      }
    }
    return { projects, url: String(window.location.href || '') };
  })()`;
}

/**
 * Clicks the "新建项目" / "New project" button on the Flow dashboard.
 */
export function buildClickNewProjectScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const buttons = Array.from(document.querySelectorAll('button, a'));
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const text = String(btn.innerText || btn.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      if (/新建项目|New project/i.test(text)) {
        btn.click();
        return { clicked: true, text };
      }
    }
    return { clicked: false, text: null };
  })()`;
}

/**
 * Opens the account popover briefly, extracts Flow credits & reset date, and closes it.
 */
export function buildReadCreditsScript() {
  return `(async () => {
    ${SHARED_HELPERS}
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const trigger = findFirstVisible(SELECTORS.accountTrigger);
    if (!trigger) {
      return { ok: false, error: '未找到账号详情入口' };
    }
    trigger.el.click();
    await sleepMs(500);

    const panels = Array.from(
      document.querySelectorAll('[role="dialog"], .cdk-overlay-pane, [data-radix-popper-content-wrapper]')
    ).filter(isVisible);

    let rawSnippet = '';
    for (const p of panels) {
      const txt = String(p.innerText || '').trim();
      if (/点数|credits?|重置|reset/i.test(txt)) {
        rawSnippet = txt;
        break;
      }
    }
    if (!rawSnippet && panels.length > 0) {
      rawSnippet = String(panels[0].innerText || '').trim();
    }

    const creditsMatch = rawSnippet.match(/\\d[\\d,]*\\s*个?\\s*Google\\s*Flow\\s*点数|\\d[\\d,]*\\s*credits?/i);
    const resetMatch = rawSnippet.match(/重置时间[:：]?[^\\n]+|Resets?[:：]?[^\\n]+/i);

    const closeBtn = findFirstVisible(SELECTORS.accountClose);
    if (closeBtn) closeBtn.el.click();

    return {
      ok: true,
      creditsText: creditsMatch ? creditsMatch[0].trim() : null,
      resetText: resetMatch ? resetMatch[0].trim() : null,
      rawSnippet: rawSnippet.slice(0, 500),
      closedByButton: Boolean(closeBtn),
    };
  })()`;
}

/**
 * Applies Flow generation settings (media type, aspect ratio, count, model) via the settings popover.
 */
export function buildApplySettingsScript({ mediaType, aspectRatio, count, model } = {}) {
  return `(async () => {
    ${SHARED_HELPERS}
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const opts = ${JSON.stringify({ mediaType, aspectRatio, count, model })};
    const trigger = findFirstVisible(SELECTORS.settingsTrigger);
    if (!trigger) {
      return { ok: false, error: '未找到设置触发器按钮' };
    }

    trigger.el.click();
    await sleepMs(450);

    const getPopover = () => {
      const candidates = Array.from(
        document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], [data-radix-popper-content-wrapper]')
      ).filter(isVisible);
      for (const c of candidates) {
        if (c.querySelector('button[role="radio"]')) return c;
      }
      return candidates[candidates.length - 1] || document;
    };

    const applied = {};
    const pop = getPopover();

    const clickRadio = (regex) => {
      const radios = Array.from(pop.querySelectorAll('button[role="radio"]')).filter(isVisible);
      for (const r of radios) {
        const txt = String(r.innerText || r.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (regex.test(txt)) {
          r.click();
          return txt;
        }
      }
      return null;
    };

    if (opts.mediaType) {
      const mt = String(opts.mediaType).toLowerCase();
      if (mt === 'video' || mt === '视频') {
        applied.mediaType = clickRadio(/视频|Video/i);
      } else if (mt === 'image' || mt === '图片') {
        applied.mediaType = clickRadio(/图片|Image/i);
      }
      await sleepMs(350);
    }

    let pendingAspectRatioTriggerRect = null;
    if (opts.aspectRatio) {
      const ar = String(opts.aspectRatio).trim();
      const escapedAr = ar.replace(/[.*+?^$|()\\[\\]{}\\\\]/g, '\\\\$&');
      const arRegex = new RegExp('(?:^|[^0-9])' + escapedAr + '(?:$|[^0-9])');
      const radios = Array.from(getPopover().querySelectorAll('button[role="radio"]')).filter(isVisible);
      let matchedRadio = false;
      for (const r of radios) {
        const txt = String(r.innerText || r.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (arRegex.test(txt)) {
          r.click();
          applied.aspectRatio = txt;
          matchedRadio = true;
          break;
        }
      }
      if (!matchedRadio) {
        const arDropdown = findFirstVisible(SELECTORS.aspectRatioDropdownTrigger, getPopover());
        if (arDropdown) {
          const curLabel = String(
            arDropdown.el.getAttribute('aria-label') || arDropdown.el.innerText || ''
          )
            .replace(/\\s+/g, ' ')
            .trim();
          if (arRegex.test(curLabel)) {
            applied.aspectRatio = curLabel;
          } else {
            pendingAspectRatioTriggerRect = centerOf(arDropdown.el);
          }
        }
      }
      await sleepMs(200);
    }

    if (opts.count !== undefined && opts.count !== null) {
      const normCount = String(opts.count).startsWith('x') ? String(opts.count) : 'x' + String(opts.count);
      const radios = Array.from(getPopover().querySelectorAll('button[role="radio"]')).filter(isVisible);
      for (const r of radios) {
        const txt = String(r.innerText || '').trim();
        if (txt === normCount) {
          r.click();
          applied.count = txt;
          break;
        }
      }
      await sleepMs(200);
    }

    let pendingModelTriggerRect = null;
    if (opts.model) {
      const modelBtn = findFirstVisible(SELECTORS.modelDropdownTrigger, getPopover());
      if (modelBtn) {
        modelBtn.el.click();
        await sleepMs(350);
        const query = String(opts.model).toLowerCase();
        const items = Array.from(
          document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="listbox"] button')
        ).filter(isVisible);
        if (items.length === 0) {
          pendingModelTriggerRect = centerOf(modelBtn.el);
        } else {
          for (const item of items) {
            const txt = String(item.innerText || '').replace(/\\s+/g, ' ').trim();
            if (txt.toLowerCase().includes(query)) {
              item.click();
              applied.model = txt;
              await sleepMs(250);
              break;
            }
          }
        }
      }
    }

    const popText = String(getPopover().innerText || '');
    const costMatch = popText.match(/生成将消耗\\s*\\d+\\s*个点数|costs?\\s*\\d+\\s*credits?/i);
    const settingsText = String(trigger.el.innerText || '').replace(/\\s+/g, ' ').trim();

    return {
      ok: true,
      applied,
      pendingAspectRatioTriggerRect,
      pendingModelTriggerRect,
      costText: costMatch ? costMatch[0].trim() : null,
      settingsText,
    };
  })()`;
}

/**
 * Focuses Flow's ProseMirror editor, clears draft, and attempts synthetic paste.
 */
export function buildFocusAndPasteScript(prompt) {
  return `(() => {
    ${SHARED_HELPERS}
    const text = ${JSON.stringify(prompt)};
    const match = findFirstVisible(SELECTORS.editor);
    if (!match) {
      return { ok: false, usedPaste: false, editorLength: 0 };
    }
    const el = match.el;
    el.focus();

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
    } catch {
      el.textContent = '';
    }

    let usedPaste = false;
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      el.dispatchEvent(pasteEvent);
      const cur = (el.innerText || el.textContent || '').trim();
      if (cur.length >= Math.min(text.trim().length, 1)) {
        usedPaste = true;
      }
    } catch {
      usedPaste = false;
    }

    if (!usedPaste) {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false);
      } catch {
        el.textContent = '';
      }
      el.focus();
    }

    const editorLength = (el.innerText || el.textContent || '').trim().length;
    return { ok: true, usedPaste, editorLength };
  })()`;
}

/**
 * Locates the enabled generate button in Flow (and scrolls it into view) for trusted CDP mouse clicking.
 * Falls back to DOM .click() only when bounding rect has zero dimensions (e.g. non-layout mocks).
 */
export function buildClickGenerateScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const match = findFirstVisible(SELECTORS.generateButtonEnabled);
    if (match) {
      try {
        match.el.scrollIntoView({ block: 'center', inline: 'center' });
      } catch {
        // ignore
      }
      const rect = centerOf(match.el);
      if (rect.width <= 0 || rect.height <= 0) {
        match.el.click();
        return { clicked: true, selector: match.selector, rect: null };
      }
      return { clicked: true, selector: match.selector, rect };
    }
    return { clicked: false, selector: null, rect: null };
  })()`;
}

/**
 * Closes any open account panel via its close button and reports remaining visible overlay panes/backdrops.
 */
export function buildInspectOverlaysScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const closeAccount = findFirstVisible(SELECTORS.accountClose);
    if (closeAccount) {
      closeAccount.el.click();
    }
    const visiblePanes = Array.from(document.querySelectorAll('.cdk-overlay-pane')).filter(isVisible);
    const visibleBackdrops = Array.from(document.querySelectorAll('.cdk-overlay-backdrop')).filter(isVisible);
    return {
      closedAccountPanel: Boolean(closeAccount),
      overlayCount: visiblePanes.length,
      backdropCount: visibleBackdrops.length,
    };
  })()`;
}

/**
 * Finds a menu item inside an opened dropdown menu (e.g. Image-mode aspect ratio or model menu).
 */
export function buildFindDropdownMenuItemScript({ query, isAspectRatio = false } = {}) {
  return `(() => {
    ${SHARED_HELPERS}
    const raw = ${JSON.stringify(String(query || ''))}.trim();
    if (!raw) return null;
    const isAr = ${Boolean(isAspectRatio)};
    const escaped = raw.replace(/[.*+?^$|()\\[\\]{}\\\\]/g, '\\\\$&');
    const arRegex = new RegExp('(?:^|[^0-9])' + escaped + '(?:$|[^0-9])');
    const items = Array.from(
      document.querySelectorAll(
        '.cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane mat-option'
      )
    ).filter(isVisible);
    for (const item of items) {
      const txt = String(item.innerText || item.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      const matched = isAr ? arRegex.test(txt) : txt.toLowerCase().includes(raw.toLowerCase());
      if (matched) {
        return { text: txt, rect: centerOf(item) };
      }
    }
    return null;
  })()`;
}

/**
 * Reads current settings summary text and any visible popover cost text.
 */
export function buildReadSettingsSummaryScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const trigger = findFirstVisible(SELECTORS.settingsTrigger);
    const settingsText = trigger ? String(trigger.el.innerText || '').replace(/\\s+/g, ' ').trim() : null;
    let costText = null;
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane')).filter(isVisible);
    for (const p of panes) {
      const m = String(p.innerText || '').match(/生成将消耗\\s*\\d+\\s*个点数|costs?\\s*\\d+\\s*credits?/i);
      if (m) {
        costText = m[0].trim();
        break;
      }
    }
    return { settingsText, costText };
  })()`;
}

/**
 * Ensures Flow is in Ingredients ("素材") mode if we are in Video mode and the add-asset button is hidden (Frames mode).
 */
export function buildEnsureIngredientsModeScript() {
  return `(async () => {
    ${SHARED_HELPERS}
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    if (findFirstVisible(SELECTORS.addAssetTrigger)) {
      return { ok: true, switched: false };
    }
    const trigger = findFirstVisible(SELECTORS.settingsTrigger);
    if (!trigger) return { ok: false, switched: false };
    trigger.el.click();
    await sleepMs(400);
    const radios = Array.from(document.querySelectorAll('.cdk-overlay-pane button[role="radio"]')).filter(isVisible);
    let switched = false;
    for (const r of radios) {
      const txt = String(r.innerText || r.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      if (/素材|Ingredients/i.test(txt)) {
        if (r.getAttribute('aria-checked') !== 'true') {
          r.click();
          switched = true;
          await sleepMs(300);
        }
        break;
      }
    }
    return { ok: true, switched };
  })()`;
}

/**
 * Clears pre-existing reference ingredient chips in the prompt box before attaching a fresh set.
 */
export function buildClearAttachedAssetsScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const pb = document.querySelector('flow-prompt-box');
    if (!pb) return { cleared: 0 };
    const chips = Array.from(pb.querySelectorAll('flow-ingredient-chip'));
    if (chips.length === 0) return { cleared: 0 };
    const clearBtn = pb.querySelector('button.clear-button');
    if (clearBtn && isVisible(clearBtn)) {
      clearBtn.click();
      return { cleared: chips.length, viaClearButton: true };
    }
    for (const chip of chips) {
      const btn = chip.querySelector('button');
      if (btn) btn.click();
    }
    return { cleared: chips.length, viaClearButton: false };
  })()`;
}

/**
 * Inspects the state of the two-step Flow Add Asset popover, upload consent dialog, upload progress, and matching asset option.
 */
export function buildInspectAddMenuScript(fileName = '') {
  return `(() => {
    ${SHARED_HELPERS}
    const targetName = ${JSON.stringify(String(fileName || ''))}.trim();
    const chipCount = document.querySelectorAll('flow-prompt-box flow-ingredient-chip').length;

    let consentAgreeRect = null;
    const consentDialog = document.querySelector('flow-upload-consent-dialog, mat-dialog-container');
    if (consentDialog && isVisible(consentDialog)) {
      const btns = Array.from(consentDialog.querySelectorAll('button')).filter(isVisible);
      const agree = btns.find((b) =>
        /我同意|同意|I agree|Agree|Accept/i.test(String(b.innerText || b.getAttribute('aria-label') || ''))
      );
      if (agree) consentAgreeRect = centerOf(agree);
    }

    const popover = Array.from(
      document.querySelectorAll('.cdk-overlay-pane flow-add-menu-popover-content, .cdk-overlay-pane .add-menu-popover-container')
    ).find(isVisible);

    if (!popover) {
      return {
        menuOpen: false,
        chipCount,
        consentAgreeRect,
      };
    }

    const tabs = Array.from(popover.querySelectorAll('[role="tab"]')).filter(isVisible);
    const uploadsTab = tabs.find((t) => /上传的内容|Uploads/i.test(String(t.innerText || '')));
    const allTab = tabs.find((t) => /全部|All/i.test(String(t.innerText || '')));

    const buttons = Array.from(popover.querySelectorAll('button')).filter(isVisible);
    const uploadMediaBtn = buttons.find((b) =>
      /上传媒体|上传图片|Upload media|Upload image|^upload\\s*上传/i.test(
        String(b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()
      )
    );
    const addToPromptBtn = buttons.find((b) =>
      /添加到提示|Add to prompt/i.test(
        String(b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()
      )
    );

    const searchInput = Array.from(popover.querySelectorAll('input[type="text"], input[aria-label*="搜索"], input[aria-label*="Search" i]')).find(isVisible);

    const options = Array.from(popover.querySelectorAll('[role="option"]')).filter(isVisible);
    let isUploading = false;
    let matchedOption = null;
    const lowerTarget = targetName.toLowerCase();

    for (const opt of options) {
      const txt = String(opt.innerText || opt.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      const optUploading = /正在上传|Uploading/i.test(txt);
      if (optUploading) {
        if (!lowerTarget || txt.toLowerCase().includes(lowerTarget)) {
          isUploading = true;
        }
        continue;
      }
      if (lowerTarget && !matchedOption && txt.toLowerCase().includes(lowerTarget)) {
        matchedOption = {
          text: txt,
          active: opt.classList.contains('asset-item-active') || opt.getAttribute('aria-selected') === 'true',
          hasPlaceholderIcon: /^image\\s+/i.test(txt),
          rect: centerOf(opt),
        };
      }
    }

    return {
      menuOpen: true,
      chipCount,
      consentAgreeRect,
      uploadsTab: uploadsTab
        ? {
            selected: uploadsTab.getAttribute('aria-selected') === 'true',
            rect: centerOf(uploadsTab),
          }
        : null,
      allTab: allTab
        ? {
            selected: allTab.getAttribute('aria-selected') === 'true',
            rect: centerOf(allTab),
          }
        : null,
      uploadMediaRect: uploadMediaBtn ? centerOf(uploadMediaBtn) : null,
      addToPrompt: addToPromptBtn
        ? {
            disabled: Boolean(addToPromptBtn.disabled),
            rect: centerOf(addToPromptBtn),
          }
        : null,
      hasSearchInput: Boolean(searchInput),
      searchValue: searchInput ? String(searchInput.value || '') : '',
      isUploading,
      optionCount: options.length,
      matchedOption,
    };
  })()`;
}

/**
 * Sets or clears the search filter inside Flow's Add Asset popover so virtual-scrolled lists reveal matching filenames.
 */
export function buildSetAddMenuSearchScript(query = '') {
  return `(() => {
    ${SHARED_HELPERS}
    const q = ${JSON.stringify(String(query || ''))};
    const popover = Array.from(
      document.querySelectorAll('.cdk-overlay-pane flow-add-menu-popover-content, .cdk-overlay-pane .add-menu-popover-container')
    ).find(isVisible);
    if (!popover) return { ok: false };
    const input = Array.from(
      popover.querySelectorAll('input[type="text"], input[aria-label*="搜索"], input[aria-label*="Search" i]')
    ).find(isVisible);
    if (!input) return { ok: false };
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, q);
    else input.value = q;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: input.value };
  })()`;
}

/**
 * Finds visible unhydrated video thumbnail cards so the client can hover them to mount <video>.
 */
export function buildFindVideoThumbnailsScript(limit = 10) {
  return `(() => {
    ${SHARED_HELPERS}
    const maxItems = ${Math.max(1, Math.min(50, Number(limit) || 10))};
    const videoBases = new Set();
    for (const v of Array.from(document.querySelectorAll('video'))) {
      const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
      if (src) videoBases.add(normalizeAsbBase(src));
    }
    const thumbs = [];
    for (const img of Array.from(document.querySelectorAll('img'))) {
      if (!isVisible(img) || !isVideoThumbnailImg(img)) continue;
      const src = img.currentSrc || img.src || '';
      if (src && videoBases.has(normalizeAsbBase(src))) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) continue;
      thumbs.push({
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        src,
      });
      if (thumbs.length >= maxItems) break;
    }
    return { thumbs };
  })()`;
}

/**
 * Lists generated videos and images currently present in the Flow project.
 */
export function buildListMediaScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const media = collectMedia();
    const generating = isFlowGenerating();
    const editorMatch = findFirstVisible(SELECTORS.editor);
    const projectLinks = document.querySelectorAll(SELECTORS.projectLinks.join(','));
    const walls = detectWalls(Boolean(editorMatch), projectLinks.length > 0);
    return {
      url: String(window.location.href || ''),
      isGenerating: generating,
      isVerificationWall: walls.isVerificationWall,
      isLoginWall: walls.isLoginWall,
      videos: media.videos,
      images: media.images,
    };
  })()`;
}

/**
 * Inspects asset upload trigger coordinates on the prompt box.
 */
export function buildFindUploadControlScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const triggerMatch = findFirstVisible(SELECTORS.addAssetTrigger);
    let triggerRect = null;
    if (triggerMatch) {
      const r = triggerMatch.el.getBoundingClientRect();
      triggerRect = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return {
      hasFileInput: fileInputs.length > 0,
      fileInputCount: fileInputs.length,
      hasUploadTrigger: Boolean(triggerMatch),
      triggerSelector: triggerMatch?.selector ?? null,
      triggerRect,
    };
  })()`;
}

/**
 * Fetches an authenticated media URL inside the page and returns base64 + contentType.
 */
export function buildFetchMediaBase64Script(mediaUrl, maxBytes = 60 * 1024 * 1024) {
  return `(async () => {
    const url = ${JSON.stringify(mediaUrl)};
    const maxBytes = ${Number(maxBytes)};
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) {
      throw new Error('HTTP ' + res.status + ' fetching ' + url);
    }
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error('Media exceeds maxBytes limit: ' + buf.byteLength);
    }
    const bytes = new Uint8Array(buf);
    const chunkSize = 0x8000;
    const chunks = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return {
      contentType,
      byteLength: buf.byteLength,
      base64: btoa(chunks.join('')),
    };
  })()`;
}
