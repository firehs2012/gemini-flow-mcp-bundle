/**
 * Centralized selectors for Gemini Web App (https://gemini.google.com).
 * Updating a selector here fixes UI drift in one place.
 */
export const SELECTORS = {
  editor: [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"][role="textbox"]',
    'rich-textarea [contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="Gemini" i]',
    'textarea[aria-label*="prompt" i]',
  ],
  sendButton: [
    'button.send-button:not([disabled]):not([aria-disabled="true"])',
    'button[data-test-id="send-button"]:not([disabled]):not([aria-disabled="true"])',
    'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
    'button[aria-label*="发送"]:not([disabled]):not([aria-disabled="true"])',
  ],
  stopIndicators: [
    'button.stop-button',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="停止"]',
    'mat-icon[fonticon="stop"]',
    '.response-streaming',
    'bard-avatar[aria-busy="true"]',
  ],
  responseContainers: [
    'model-response message-content',
    'model-response .markdown',
    'message-content .markdown',
    '.model-response-text .markdown',
    'response-container .markdown',
    'model-response',
  ],
  generatedImages: [
    'generated-image img',
    'single-image img',
    'img.image.loaded',
    'img[src^="blob:https://gemini.google.com/"]',
    'img[src*="googleusercontent.com"]',
  ],
  imagePendingMarkers: [
    'generated-image .loader',
    'single-image .loader',
  ],
  thoughtContainers: [
    'model-thoughts',
    '.thoughts-container',
    '[data-test-id="thoughts-container"]',
  ],
  uploadTriggers: [
    'button[aria-label*="Upload" i]',
    'button[aria-label*="Add files" i]',
    'button[aria-label*="上传"]',
    'button[aria-label*="添加文件"]',
    'button.upload-card-button',
    'uploader button',
  ],
  fileInputs: ['input[type="file"]'],
  actionBars: [
    'message-actions',
    '.response-footer',
    '[data-test-id="response-actions"]',
    'button[aria-label*="Copy" i]',
    'button[aria-label*="复制"]',
  ],
  verificationMarkers: [
    'iframe[src*="recaptcha"]',
    '#captcha-form',
    '[data-sitekey]',
  ],
  loginMarkers: [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com"]',
    'button[data-test-id="sign-in-button"]',
  ],
};

const SHARED_DOM_HELPERS = `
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

function findAllMatches(selectors, root = document) {
  for (const sel of selectors) {
    let nodes;
    try {
      nodes = Array.from(root.querySelectorAll(sel));
    } catch {
      continue;
    }
    if (nodes.length > 0) return { nodes, selector: sel };
  }
  return { nodes: [], selector: null };
}

function detectWalls(hasEditor) {
  const href = String(window.location.href || '');
  const isVerificationWall =
    href.includes('/sorry/') ||
    href.includes('accounts.google.com/v3/signin/challenge') ||
    Boolean(findFirstVisible(SELECTORS.verificationMarkers));

  let isLoginWall = false;
  if (!hasEditor) {
    if (href.includes('accounts.google.com')) {
      isLoginWall = true;
    } else if (findFirstVisible(SELECTORS.loginMarkers)) {
      isLoginWall = true;
    } else {
      const buttons = Array.from(document.querySelectorAll('a, button'));
      for (const btn of buttons) {
        if (!isVisible(btn)) continue;
        const label = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
        if (/^(Sign in|Log in|登录)$/i.test(label)) {
          isLoginWall = true;
          break;
        }
      }
    }
  }
  return { isVerificationWall, isLoginWall };
}

function getLatestResponseRoot(latestNode) {
  if (!latestNode) return null;
  if (typeof latestNode.closest === 'function') {
    return latestNode.closest('model-response') || latestNode;
  }
  return latestNode;
}

function collectGeneratedImages(root) {
  if (!root) return { elements: [], items: [], hasPendingImages: false };
  const seenSrc = new Set();
  const seenEl = new Set();
  const elements = [];

  const isIgnoredImg = (img) => {
    if (!img || img.tagName !== 'IMG') return true;
    if (typeof img.closest === 'function') {
      if (img.closest('bard-avatar, message-actions, .avatar, [data-test-id="avatar"]')) {
        return true;
      }
    }
    const src = String(img.currentSrc || img.src || '');
    if (!src) return true;
    if (/\\.svg(\\?|$)/i.test(src) || src.includes('gstatic.com/lamda/images/')) return true;
    return false;
  };

  for (const sel of SELECTORS.generatedImages) {
    let nodes;
    try {
      nodes = Array.from(root.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const img of nodes) {
      if (seenEl.has(img) || isIgnoredImg(img)) continue;
      const src = String(img.currentSrc || img.src || '');
      if (seenSrc.has(src)) continue;
      const inGeneratedWrapper = Boolean(
        typeof img.closest === 'function' && img.closest('generated-image, single-image')
      );
      const nw = Number(img.naturalWidth || 0);
      const nh = Number(img.naturalHeight || 0);
      if (!inGeneratedWrapper && (nw < 128 || nh < 128)) continue;
      seenEl.add(img);
      seenSrc.add(src);
      elements.push(img);
    }
  }

  const items = elements.map((img, idx) => {
    const nw = Number(img.naturalWidth || 0);
    const nh = Number(img.naturalHeight || 0);
    const complete = Boolean(img.complete);
    return {
      index: idx,
      src: String(img.currentSrc || img.src || ''),
      alt: String(img.alt || '').trim(),
      width: nw,
      height: nh,
      complete,
      ready: complete && nw > 0 && nh > 0,
    };
  });

  const readyElements = elements.filter((_, idx) => items[idx]?.ready);
  const containerHasReadyImage = (container) => {
    if (!container || typeof container.contains !== 'function') return false;
    return readyElements.some((img) => container.contains(img));
  };

  let hasPendingImages = items.some((item) => !item.ready);
  if (!hasPendingImages) {
    const wrappers = Array.from(root.querySelectorAll('generated-image, single-image'));
    if (wrappers.length > 0 && items.length === 0) {
      hasPendingImages = true;
    }
  }
  if (!hasPendingImages) {
    for (const sel of SELECTORS.imagePendingMarkers || []) {
      let loaders;
      try {
        loaders = Array.from(root.querySelectorAll(sel));
      } catch {
        continue;
      }
      if (
        loaders.some((el) => {
          if (!isVisible(el)) return false;
          const container =
            typeof el.closest === 'function'
              ? el.closest('single-image, generated-image')
              : null;
          if (container && containerHasReadyImage(container)) {
            return false;
          }
          return true;
        })
      ) {
        hasPendingImages = true;
        break;
      }
    }
  }

  return { elements, items, hasPendingImages };
}
`;

/**
 * Returns browser-evaluable JavaScript helper source defining `htmlNodeToMarkdown(rootNode, includeThoughts)`.
 * Keeps DOM conversion deterministic and non-mutating via `cloneNode(true)`.
 * @returns {string}
 */
export function htmlNodeToMarkdownScript() {
  return `
function htmlNodeToMarkdown(rootNode, includeThoughts) {
  if (!rootNode) return '';
  const clone = rootNode.cloneNode(true);

  if (!includeThoughts) {
    for (const sel of ${JSON.stringify(SELECTORS.thoughtContainers)}) {
      clone.querySelectorAll(sel).forEach((el) => el.remove());
    }
  }

  const chromeSelectors = [
    'button',
    '[role="button"]',
    '.copy-button',
    '.code-block-decoration button',
    '.visually-hidden',
    '.cdk-visually-hidden',
    'mat-icon',
    'svg',
  ];
  for (const sel of chromeSelectors) {
    clone.querySelectorAll(sel).forEach((el) => el.remove());
  }

  function cleanInline(str) {
    return str.replace(/[ \\t\\r\\n]+/g, ' ');
  }

  function extractCodeBlock(blockEl) {
    let lang = '';
    const langEl = blockEl.querySelector(
      '.code-block-decoration span, [data-test-id="code-language"], .header-formatted span'
    );
    if (langEl) {
      const candidate = (langEl.textContent || '').trim();
      if (candidate && !/^(copy|copy code|复制|复制代码)$/i.test(candidate)) {
        lang = candidate.replace(/[^a-zA-Z0-9_+#.-]/g, '');
      }
    }
    const codeEl = blockEl.querySelector('pre code') || blockEl.querySelector('code') || blockEl.querySelector('pre');
    if (!lang && codeEl && codeEl.className) {
      const match = String(codeEl.className).match(/language-([a-zA-Z0-9_+#.-]+)/);
      if (match) lang = match[1];
    }
    const rawCode = (codeEl ? codeEl.textContent : blockEl.textContent) || '';
    const code = rawCode.replace(/^\\n+|\\n+$/g, '');
    let fence = '\`\`\`';
    while (code.includes(fence)) {
      fence += '\`';
    }
    return '\\n\\n' + fence + lang + '\\n' + code + '\\n' + fence + '\\n\\n';
  }

  function convertTable(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll('tr'));
    if (rows.length === 0) return '';
    const matrix = rows.map((tr) =>
      Array.from(tr.querySelectorAll('th, td')).map((cell) =>
        convertChildren(cell).replace(/\\n+/g, ' ').replace(/\\|/g, '\\\\|').trim()
      )
    );
    const colCount = Math.max(...matrix.map((r) => r.length), 0);
    if (colCount === 0) return '';
    const padRow = (r) => {
      const cells = r.slice();
      while (cells.length < colCount) cells.push('');
      return '| ' + cells.join(' | ') + ' |';
    };
    const header = padRow(matrix[0]);
    const sep = '| ' + new Array(colCount).fill('---').join(' | ') + ' |';
    const body = matrix.slice(1).map(padRow);
    return '\\n\\n' + [header, sep, ...body].join('\\n') + '\\n\\n';
  }

  function convertList(listEl, depth) {
    const ordered = listEl.tagName.toLowerCase() === 'ol';
    const start = Number(listEl.getAttribute('start') || '1');
    const indent = '  '.repeat(depth);
    let idx = Number.isFinite(start) ? start : 1;
    const items = [];
    for (const child of Array.from(listEl.children)) {
      if (child.tagName.toLowerCase() !== 'li') continue;
      const prefix = ordered ? (idx++) + '. ' : '- ';
      const parts = [];
      for (const liChild of Array.from(child.childNodes)) {
        if (liChild.nodeType === 1) {
          const tag = liChild.tagName.toLowerCase();
          if (tag === 'ul' || tag === 'ol') {
            parts.push('\\n' + convertList(liChild, depth + 1).trimEnd());
            continue;
          }
        }
        parts.push(convertNode(liChild, depth));
      }
      const line = parts.join('').replace(/^\\n+|\\n+$/g, '').replace(/\\n{2,}/g, '\\n' + indent + '  ');
      items.push(indent + prefix + line);
    }
    const rendered = items.join('\\n');
    return depth === 0 ? '\\n\\n' + rendered + '\\n\\n' : '\\n' + rendered;
  }

  function convertChildren(node, depth = 0) {
    let out = '';
    for (const child of Array.from(node.childNodes)) {
      out += convertNode(child, depth);
    }
    return out;
  }

  function convertNode(node, depth = 0) {
    if (!node) return '';
    if (node.nodeType === 3) {
      return cleanInline(node.nodeValue || '');
    }
    if (node.nodeType !== 1) return '';

    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
    if (tag === 'code-block') return extractCodeBlock(node);
    if (tag === 'pre') {
      if (node.closest('code-block')) return extractCodeBlock(node);
      return extractCodeBlock(node);
    }
    if (tag === 'br') return '\\n';
    if (tag === 'hr') return '\\n\\n---\\n\\n';
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const text = convertChildren(node, depth).trim();
      return text ? '\\n\\n' + '#'.repeat(level) + ' ' + text + '\\n\\n' : '';
    }
    if (tag === 'p') {
      const text = convertChildren(node, depth).trim();
      return text ? '\\n\\n' + text + '\\n\\n' : '';
    }
    if (tag === 'strong' || tag === 'b') {
      const text = convertChildren(node, depth).trim();
      return text ? '**' + text + '**' : '';
    }
    if (tag === 'em' || tag === 'i') {
      const text = convertChildren(node, depth).trim();
      return text ? '*' + text + '*' : '';
    }
    if (tag === 'code') {
      const text = (node.textContent || '').trim();
      if (!text) return '';
      return text.includes('\`') ? '\`\` ' + text + ' \`\`' : '\`' + text + '\`';
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      const label = convertChildren(node, depth).trim() || href;
      if (!href) return label;
      return '[' + label + '](' + href + ')';
    }
    if (tag === 'blockquote') {
      const inner = convertChildren(node, depth).trim();
      if (!inner) return '';
      const quoted = inner
        .split('\\n')
        .map((line) => '> ' + line)
        .join('\\n');
      return '\\n\\n' + quoted + '\\n\\n';
    }
    if (tag === 'ul' || tag === 'ol') {
      return convertList(node, depth);
    }
    if (tag === 'table') {
      return convertTable(node);
    }
    return convertChildren(node, depth);
  }

  return convertChildren(clone, 0)
    .replace(/[ \\t]+\\n/g, '\\n')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim();
}
`;
}

/**
 * Script to inspect current Gemini page state & matched selectors.
 */
export function buildInspectPageScript() {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const editorMatch = findFirstVisible(SELECTORS.editor);
    const sendMatch = findFirstVisible(SELECTORS.sendButton);
    const stopMatch = findFirstVisible(SELECTORS.stopIndicators);
    const responses = findAllMatches(SELECTORS.responseContainers);
    const uploadMatch = findFirstVisible(SELECTORS.uploadTriggers);
    const fileInputCount = document.querySelectorAll('input[type="file"]').length;
    const hasEditor = Boolean(editorMatch);
    const { isVerificationWall, isLoginWall } = detectWalls(hasEditor);

    let state = 'loading';
    if (isVerificationWall) state = 'verification_wall';
    else if (isLoginWall) state = 'login_wall';
    else if (stopMatch) state = 'generating';
    else if (hasEditor) state = 'ready';

    const latestNode = responses.nodes.length > 0 ? responses.nodes[responses.nodes.length - 1] : null;
    const latestImages = collectGeneratedImages(getLatestResponseRoot(latestNode));

    return {
      url: String(window.location.href || ''),
      title: String(document.title || ''),
      state,
      hasEditor,
      hasSendButton: Boolean(sendMatch),
      isGenerating: Boolean(stopMatch),
      responseCount: responses.nodes.length,
      imageCount: latestImages.items.length,
      hasPendingImages: latestImages.hasPendingImages,
      fileInputCount,
      hasUploadTrigger: Boolean(uploadMatch),
      isVerificationWall,
      isLoginWall,
      matchedSelectors: {
        editor: editorMatch?.selector ?? null,
        sendButton: sendMatch?.selector ?? null,
        stopIndicator: stopMatch?.selector ?? null,
        responseContainer: responses.selector ?? null,
        uploadTrigger: uploadMatch?.selector ?? null,
      },
    };
  })()`;
}

/**
 * Script to focus the editor, clear any draft, and attempt synthetic paste insertion.
 * @param {string} text
 */
export function buildFocusAndPasteScript(text) {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const text = ${JSON.stringify(text)};
    const match = findFirstVisible(SELECTORS.editor);
    if (!match) {
      return { ok: false, usedPaste: false, editorLength: 0, rect: null };
    }
    const el = match.el;
    el.focus();

    const rectObj = el.getBoundingClientRect();
    const rect = {
      x: rectObj.left + rectObj.width / 2,
      y: rectObj.top + rectObj.height / 2,
    };

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      el.value = '';
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        ok: true,
        usedPaste: true,
        editorLength: el.value.length,
        rect,
      };
    }

    // Clear existing contentEditable draft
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
      const currentText = (el.innerText || el.textContent || '').trim();
      if (currentText.length >= Math.min(text.trim().length, 1)) {
        usedPaste = true;
      }
    } catch {
      usedPaste = false;
    }

    if (!usedPaste) {
      // Clear partial paste debris before Strategy 2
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

      // Strategy 2: single-call execCommand('insertText') handles huge multi-line prompts without firing Enter
      try {
        document.execCommand('insertText', false, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        const currentText = (el.innerText || el.textContent || '').trim();
        if (currentText.length >= Math.min(text.trim().length, 1)) {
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
    }

    const editorLength = (el.innerText || el.textContent || '').trim().length;
    return { ok: true, usedPaste, editorLength, rect };
  })()`;
}

/**
 * Script to click the enabled send button (or send icon parent button).
 */
export function buildClickSendScript() {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const match = findFirstVisible(SELECTORS.sendButton);
    if (match) {
      const r = match.el.getBoundingClientRect();
      match.el.click();
      return {
        clicked: true,
        selector: match.selector,
        rect: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
      };
    }

    const icons = document.querySelectorAll('mat-icon[fonticon="send"]');
    for (const icon of icons) {
      const btn = icon.closest('button');
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && isVisible(btn)) {
        const r = btn.getBoundingClientRect();
        btn.click();
        return {
          clicked: true,
          selector: 'mat-icon[fonticon="send"] -> button',
          rect: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
        };
      }
    }
    return { clicked: false, selector: null, rect: null };
  })()`;
}

/**
 * Script to inspect current editor text length, Send button readiness, and generation state.
 */
export function buildGetEditorStateScript() {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const editorMatch = findFirstVisible(SELECTORS.editor);
    let sendMatch = findFirstVisible(SELECTORS.sendButton);
    if (!sendMatch) {
      const icons = document.querySelectorAll('mat-icon[fonticon="send"]');
      for (const icon of icons) {
        const btn = icon.closest('button');
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && isVisible(btn)) {
          sendMatch = { el: btn, selector: 'mat-icon[fonticon="send"] -> button' };
          break;
        }
      }
    }
    const stopMatch = findFirstVisible(SELECTORS.stopIndicators);
    let sendRect = null;
    if (sendMatch) {
      const r = sendMatch.el.getBoundingClientRect();
      sendRect = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    const text = editorMatch
      ? String(editorMatch.el.value ?? editorMatch.el.innerText ?? editorMatch.el.textContent ?? '').trim()
      : '';
    return {
      ok: Boolean(editorMatch),
      length: text.length,
      hasSendButton: Boolean(sendMatch),
      sendRect,
      isGenerating: Boolean(stopMatch),
      url: String(window.location.href || ''),
    };
  })()`;
}

/**
 * Script to extract the latest model response as clean Markdown and plain text.
 * @param {{ includeThoughts?: boolean }} [options]
 */
export function buildReadLatestResponseScript({ includeThoughts = false } = {}) {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    ${htmlNodeToMarkdownScript()}
    const includeThoughts = ${Boolean(includeThoughts)};
    const responses = findAllMatches(SELECTORS.responseContainers);
    const stopMatch = findFirstVisible(SELECTORS.stopIndicators);
    const hasActionBar = Boolean(findFirstVisible(SELECTORS.actionBars));
    const editorMatch = findFirstVisible(SELECTORS.editor);
    const walls = detectWalls(Boolean(editorMatch));

    if (responses.nodes.length === 0) {
      return {
        responseCount: 0,
        isGenerating: Boolean(stopMatch),
        hasActionBar,
        isVerificationWall: walls.isVerificationWall,
        isLoginWall: walls.isLoginWall,
        markdown: '',
        plainText: '',
        images: [],
        imageCount: 0,
        hasPendingImages: false,
        url: String(window.location.href || ''),
      };
    }

    const latest = responses.nodes[responses.nodes.length - 1];
    const markdown = htmlNodeToMarkdown(latest, includeThoughts);
    const plainText = String(latest.innerText || latest.textContent || '').trim();
    const imgInfo = collectGeneratedImages(getLatestResponseRoot(latest));

    return {
      responseCount: responses.nodes.length,
      isGenerating: Boolean(stopMatch),
      hasActionBar,
      isVerificationWall: walls.isVerificationWall,
      isLoginWall: walls.isLoginWall,
      markdown,
      plainText,
      images: imgInfo.items,
      imageCount: imgInfo.items.length,
      hasPendingImages: imgInfo.hasPendingImages,
      url: String(window.location.href || ''),
    };
  })()`;
}

/**
 * Async script to extract generated images from the latest model response as base64 payloads.
 * Uses a 3-tier extraction strategy:
 *   1) Direct data: URL parsing
 *   2) Same-session fetch(src, { credentials: 'include' }) to preserve original bytes
 *   3) 1:1 naturalWidth x naturalHeight <canvas> export (handles revoked same-origin blob: URLs)
 */
export function buildExtractImagesScript() {
  return `(async () => {
    ${SHARED_DOM_HELPERS}
    const responses = findAllMatches(SELECTORS.responseContainers);
    if (responses.nodes.length === 0) {
      return { url: String(window.location.href || ''), images: [] };
    }
    const latest = responses.nodes[responses.nodes.length - 1];
    const { elements, items } = collectGeneratedImages(getLatestResponseRoot(latest));

    function parseDataUrl(dataUrl) {
      const m = String(dataUrl || '').match(/^data:([^;,]+);base64,(.+)$/s);
      if (!m) return null;
      return { mimeType: m[1], base64: m[2] };
    }

    function blobToDataUrl(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('FileReader failed'));
        reader.readAsDataURL(blob);
      });
    }

    const results = [];
    for (let i = 0; i < elements.length; i++) {
      const img = elements[i];
      const meta = items[i];
      if (!meta.ready) {
        results.push({
          ...meta,
          ok: false,
          error: '图片尚未加载完成',
        });
        continue;
      }

      const src = meta.src;
      let extracted = null;
      let method = null;
      let lastErr = null;

      if (src.startsWith('data:image/')) {
        extracted = parseDataUrl(src);
        if (extracted) method = 'data_url';
      }

      if (!extracted && src) {
        try {
          const resp = await fetch(src, { credentials: 'include' });
          if (resp.ok) {
            const blob = await resp.blob();
            if (blob && blob.size > 0) {
              const du = await blobToDataUrl(blob);
              extracted = parseDataUrl(du);
              if (extracted) {
                if (blob.type && blob.type.startsWith('image/')) {
                  extracted.mimeType = blob.type;
                }
                method = 'fetch';
              }
            }
          }
        } catch (err) {
          lastErr = String(err && err.message ? err.message : err);
        }
      }

      if (!extracted) {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const du = canvas.toDataURL('image/png');
          extracted = parseDataUrl(du);
          if (extracted) method = 'canvas';
        } catch (err) {
          lastErr = String(err && err.message ? err.message : err);
        }
      }

      if (extracted) {
        results.push({
          index: meta.index,
          alt: meta.alt,
          width: meta.width,
          height: meta.height,
          mimeType: extracted.mimeType,
          base64: extracted.base64,
          method,
          ok: true,
        });
      } else {
        results.push({
          index: meta.index,
          alt: meta.alt,
          width: meta.width,
          height: meta.height,
          ok: false,
          error: lastErr || '无法提取图片像素数据',
        });
      }
    }

    return {
      url: String(window.location.href || ''),
      images: results,
    };
  })()`;
}

/**
 * Script to inspect available upload controls (`input[type="file"]` or upload button).
 */
export function buildFindUploadControlScript() {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const fileInputs = Array.from(document.querySelectorAll(SELECTORS.fileInputs.join(',')));
    const triggerMatch = findFirstVisible(SELECTORS.uploadTriggers);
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
