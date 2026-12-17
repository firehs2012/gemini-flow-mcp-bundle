/**
 * Centralized selectors for Google Flow Music (https://www.flowmusic.app).
 */
export const SELECTORS = {
  editor: [
    'textarea[aria-label="Chat message"]',
    'textarea[placeholder*="Describe your song" i]',
    'textarea[placeholder*="song" i]',
  ],
  sendButton: [
    'button[aria-label="Send message"]:not([disabled])',
    'button[aria-label*="Send" i]:not([disabled])',
  ],
  sendButtonAny: [
    'button[aria-label="Send message"]',
    'button[aria-label*="Send" i]',
  ],
  audioFileInput: 'input[type="file"][aria-label="Upload audio file"]',
  imageFileInput: 'input[type="file"][aria-label="Upload image file"]',
  settingsMenuTrigger: 'button[aria-label="Settings menu"]',
  stopIndicators: [
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Cancel" i]',
    '[role="progressbar"]',
    '[aria-busy="true"]',
  ],
  verificationMarkers: [
    '#captcha-form',
    'iframe[src*="recaptcha/api2/bframe"]',
    'iframe[src*="recaptcha/enterprise/bframe"]',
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

function detectWalls() {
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

  let isLoginWall = href.includes('accounts.google.com');
  if (!isLoginWall) {
    const btns = Array.from(document.querySelectorAll('button, a'));
    for (const btn of btns) {
      if (!isVisible(btn)) continue;
      const label = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
      if (/^(Log in|Sign up|Sign in|登录)$/i.test(label)) {
        isLoginWall = true;
        break;
      }
    }
  }

  return { isVerificationWall, isLoginWall };
}

function isMarketingMediaUrl(url) {
  return /\\/(starters|marketing)\\//i.test(String(url || '')) || /producer-app-public\\/assets\\//i.test(String(url || ''));
}

function collectTracks() {
  const tracks = [];
  const seen = new Set();
  const seenSongIds = new Set();

  // 1. Direct <audio> elements
  for (const a of Array.from(document.querySelectorAll('audio'))) {
    const src = a.currentSrc || a.src || a.querySelector('source')?.src || '';
    if (!src || isMarketingMediaUrl(src) || seen.has(src)) continue;
    seen.add(src);
    tracks.push({
      type: 'audio',
      url: src,
      duration: Number.isFinite(a.duration) ? a.duration : null,
    });
  }

  // 2. Explicit download / audio file links
  for (const link of Array.from(document.querySelectorAll('a[download], a[href*=".mp3"], a[href*=".wav"], a[href*=".m4a"]'))) {
    const href = link.href || link.getAttribute('href') || '';
    if (!href || isMarketingMediaUrl(href) || seen.has(href)) continue;
    seen.add(href);
    tracks.push({
      type: 'audio_link',
      url: new URL(href, window.location.origin).toString(),
      title: (link.getAttribute('download') || link.innerText || '').trim() || null,
    });
  }

  // 3. Performance resource entries for Flow Music audio clips (custom WebAudio player)
  const perfClipById = new Map();
  try {
    const entries = performance.getEntriesByType('resource') || [];
    for (const entry of entries) {
      const name = String(entry?.name || '');
      if (!name || isMarketingMediaUrl(name)) continue;
      const m = name.match(/\\/clips\\/([0-9a-f-]{8,})\\.(m4a|mp3|wav|ogg|aac)(?:\\?|$)/i);
      if (m) {
        perfClipById.set(m[1], name);
      }
    }
  } catch {
    // ignore if performance API unavailable
  }

  // 4. Flow Music song cards (<a href="/song/<uuid>">) with playable controls
  const hasPlayControlForTitle = (title) => {
    const btns = Array.from(document.querySelectorAll('button[aria-label]'));
    for (const b of btns) {
      if (!isVisible(b)) continue;
      const aria = String(b.getAttribute('aria-label') || '');
      if (title && aria.toLowerCase().includes('play') && aria.toLowerCase().includes(title.toLowerCase())) {
        return true;
      }
      if (title && aria.toLowerCase().includes('pause') && aria.toLowerCase().includes(title.toLowerCase())) {
        return true;
      }
    }
    return false;
  };

  for (const link of Array.from(document.querySelectorAll('a[href*="/song/"]'))) {
    if (!isVisible(link)) continue;
    const rawHref = link.getAttribute('href') || link.href || '';
    const m = rawHref.match(/\\/song\\/([0-9a-f-]{8,})/i);
    if (!m) continue;
    const songId = m[1];
    if (seenSongIds.has(songId)) continue;

    const title = (link.innerText || link.getAttribute('aria-label') || '').trim() || null;
    const card = link.closest('article, section, li, [role="listitem"]') || link.parentElement?.parentElement;
    const cardHasPlay = Boolean(
      card && Array.from(card.querySelectorAll('button[aria-label]')).some((b) => /\\b(play|pause)\\b/i.test(String(b.getAttribute('aria-label') || '')))
    );
    const clipUrl =
      perfClipById.get(songId) ||
      ('https://storage.googleapis.com/producer-app-public/clips/' + songId + '.m4a');

    if (!perfClipById.has(songId) && !cardHasPlay && !hasPlayControlForTitle(title)) {
      continue;
    }
    if (seen.has(clipUrl)) continue;
    seen.add(clipUrl);
    seenSongIds.add(songId);
    tracks.push({
      type: 'audio',
      url: clipUrl,
      songId,
      title,
      songUrl: new URL(rawHref, window.location.origin).toString(),
    });
  }

  // Also include any loaded clip resource from performance entries not matched by a song card
  for (const [songId, clipUrl] of perfClipById.entries()) {
    if (seenSongIds.has(songId) || seen.has(clipUrl)) continue;
    seen.add(clipUrl);
    seenSongIds.add(songId);
    tracks.push({
      type: 'audio',
      url: clipUrl,
      songId,
      title: null,
    });
  }

  // 5. Video tracks
  for (const v of Array.from(document.querySelectorAll('video'))) {
    const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
    if (!src || isMarketingMediaUrl(src) || seen.has(src)) continue;
    seen.add(src);
    tracks.push({
      type: 'video',
      url: src,
      poster: v.poster || null,
    });
  }

  return tracks;
}
`;

/**
 * Inspects Flow Music page state, file input availability, login wall, and matched selectors.
 */
export function buildInspectPageScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const editorMatch = findFirstVisible(SELECTORS.editor);
    const sendMatch = findFirstVisible(SELECTORS.sendButton);
    const sendAnyMatch = findFirstVisible(SELECTORS.sendButtonAny);
    const stopMatch = findFirstVisible(SELECTORS.stopIndicators);
    const audioInput = document.querySelector(SELECTORS.audioFileInput);
    const imageInput = document.querySelector(SELECTORS.imageFileInput);
    const { isVerificationWall, isLoginWall } = detectWalls();
    const tracks = collectTracks();

    let state = 'loading';
    if (isVerificationWall) state = 'verification_wall';
    else if (isLoginWall) state = 'login_wall';
    else if (stopMatch) state = 'generating';
    else if (editorMatch) state = 'ready';

    return {
      url: String(window.location.href || ''),
      title: String(document.title || ''),
      state,
      hasEditor: Boolean(editorMatch),
      canSend: Boolean(sendMatch),
      hasSendButton: Boolean(sendAnyMatch),
      hasAudioInput: Boolean(audioInput),
      hasImageInput: Boolean(imageInput),
      isGenerating: Boolean(stopMatch),
      trackCount: tracks.length,
      isVerificationWall,
      isLoginWall,
      matchedSelectors: {
        editor: editorMatch?.selector ?? null,
        sendButton: sendAnyMatch?.selector ?? null,
        stopIndicator: stopMatch?.selector ?? null,
        audioFileInput: audioInput ? SELECTORS.audioFileInput : null,
        imageFileInput: imageInput ? SELECTORS.imageFileInput : null,
      },
    };
  })()`;
}

/**
 * Sets prompt value on React-controlled textarea and dispatches input/change events.
 */
export function buildFillPromptScript(prompt) {
  return `(() => {
    ${SHARED_HELPERS}
    const text = ${JSON.stringify(prompt)};
    const match = findFirstVisible(SELECTORS.editor);
    if (!match) {
      return { ok: false, valueLength: 0, canSend: false };
    }
    const el = match.el;
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(el, text);
    } else {
      el.value = text;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const sendMatch = findFirstVisible(SELECTORS.sendButton);
    return {
      ok: true,
      valueLength: String(el.value || '').length,
      canSend: Boolean(sendMatch),
    };
  })()`;
}

/**
 * Clicks the enabled Send message button on Flow Music.
 */
export function buildClickSendScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const match = findFirstVisible(SELECTORS.sendButton);
    if (match) {
      match.el.click();
      return { clicked: true, selector: match.selector };
    }
    return { clicked: false, selector: null };
  })()`;
}

/**
 * Lists generated audio/video tracks (excluding landing page marketing samples).
 */
export function buildListTracksScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const tracks = collectTracks();
    const stopMatch = findFirstVisible(SELECTORS.stopIndicators);
    const { isVerificationWall, isLoginWall } = detectWalls();
    return {
      url: String(window.location.href || ''),
      isGenerating: Boolean(stopMatch),
      isVerificationWall,
      isLoginWall,
      tracks,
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

/**
 * Returns viewport coordinates and plan label for the Settings menu button.
 */
export function buildGetSettingsMenuRectScript() {
  return `(() => {
    ${SHARED_HELPERS}
    const btn = document.querySelector(SELECTORS.settingsMenuTrigger);
    if (!btn || !isVisible(btn)) {
      return { ok: false };
    }
    const r = btn.getBoundingClientRect();
    const rawText = String(btn.innerText || '').trim();
    const planMatch = rawText.match(/\\b(PLUS|PRO|ULTRA|FREE)\\b/);
    return {
      ok: true,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      text: rawText.replace(/\\s+/g, ' '),
      plan: planMatch ? planMatch[1] : null,
    };
  })()`;
}

/**
 * Extracts remaining Flow Music credit balance from the open Settings menu.
 */
export function buildExtractCreditsScript() {
  return `(() => {
    const text = String(document.body.innerText || '');
    const m = text.match(/(\\d[\\d,]*)\\s*credits?/i);
    return {
      creditsText: m ? m[0].trim() : null,
      creditsNumber: m ? Number(m[1].replace(/,/g, '')) : null,
    };
  })()`;
}
