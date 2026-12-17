import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { assertLoopbackCdpUrl, createPageTarget } from '../src/cdp.mjs';
import { assertGeminiUrl, GeminiAppClient } from '../src/gemini-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.mjs');

/**
 * Minimal RFC 6455 WebSocket server encoder/decoder supporting 7-bit, 16-bit, and 64-bit frames.
 */
function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte0 = buffer[offset];
    const byte1 = buffer[offset + 1];
    const opcode = byte0 & 0x0f;
    const masked = (byte1 & 0x80) !== 0;
    let payloadLen = byte1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let maskKey = null;
    if (masked) {
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i % 4];
      }
    }

    frames.push({ opcode, payload });
    offset = cursor + payloadLen;
  }

  return { frames, remaining: buffer.subarray(offset) };
}

/**
 * Starts a local mock CDP HTTP + WebSocket server simulating Chrome + Gemini Web App.
 */
async function startMockCdpServer(options = {}) {
  const state = {
    rejectPutJsonNew: Boolean(options.rejectPutJsonNew),
    mode: options.mode || 'ready', // 'ready' | 'paste_fallback' | 'retry_send' | 'empty_stopped' | 'login_wall' | 'verification_wall'
    targetUrl: options.targetUrl || 'https://gemini.google.com/app/conv-123',
    responseText: options.responseText || '## 审查结论\n\n一切正常，未发现问题。',
    responseCount: 0,
    editorTextLength: 0,
    isGenerating: false,
    hasActionBar: false,
    insertedTexts: [],
    dispatchedKeys: [],
    mouseClicks: 0,
    navigatedUrls: [],
    createdTargets: [],
  };

  let port = 0;
  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          Browser: 'Chrome/158.0.8127.37',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock-browser`,
        })
      );
      return;
    }

    if (reqUrl === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'tab-1',
            type: 'page',
            title: 'Gemini',
            url: state.targetUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-1`,
          },
        ])
      );
      return;
    }

    if (reqUrl.startsWith('/json/new')) {
      if (state.rejectPutJsonNew || req.method !== 'PUT') {
        res.writeHead(405, { 'content-type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      const queryUrl = decodeURIComponent(reqUrl.split('?')[1] || 'https://gemini.google.com/app');
      const created = {
        id: 'tab-created',
        type: 'page',
        title: 'Gemini',
        url: queryUrl,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-created`,
      };
      state.createdTargets.push(created);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }

    if (reqUrl.startsWith('/json/activate/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('Target activated');
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  const sockets = new Set();

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );

    sockets.add(socket);
    let rxBuffer = Buffer.alloc(0);

    const triggerGeneration = () => {
      state.editorTextLength = 0;
      if (state.mode === 'empty_stopped') {
        state.isGenerating = false;
        state.targetUrl = 'https://gemini.google.com/app/empty-conv-1';
        state.responseText = '';
        return;
      }
      if (state.mode === 'image_only') {
        state.targetUrl = 'https://gemini.google.com/app/image-conv-1';
        state.responseText = '';
      }
      if (state.mode === 'slow_stream') {
        state.targetUrl = 'https://gemini.google.com/app/slow-conv-1';
      }
      state.isGenerating = true;
      state.hasActionBar = false;
      state.responseCount += 1;
      const delay = state.mode === 'slow_stream' ? (options.streamDelayMs ?? 1500) : 120;
      setTimeout(() => {
        state.isGenerating = false;
        state.hasActionBar = true;
      }, delay);
    };

    socket.on('data', (chunk) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      const { frames, remaining } = decodeWsFrames(rxBuffer);
      rxBuffer = remaining;

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;

        const msg = JSON.parse(frame.payload.toString('utf8'));
        const { id, method, params } = msg;
        let result = {};
        let postResponseEvent = null;

        if (method === 'Target.createTarget') {
          const created = {
            id: 'tab-ws-created',
            type: 'page',
            url: params.url,
          };
          state.createdTargets.push(created);
          result = { targetId: 'tab-ws-created' };
        } else if (method === 'Page.navigate') {
          state.navigatedUrls.push(params.url);
          state.targetUrl = params.url;
          if (params.url === 'https://gemini.google.com/app') {
            state.responseCount = 0;
          }
          result = { frameId: 'frame-1' };
          postResponseEvent = {
            method: 'Page.loadEventFired',
            params: { timestamp: Date.now() / 1000 },
          };
        } else if (method === 'Input.insertText') {
          state.insertedTexts.push(params.text);
          state.editorTextLength += String(params.text || '').length;
          result = {};
        } else if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseReleased') {
            state.mouseClicks += 1;
            triggerGeneration();
          }
          result = {};
        } else if (method === 'Input.dispatchKeyEvent') {
          state.dispatchedKeys.push(params);
          if (params.type === 'rawKeyDown' && params.key === 'Enter' && !params.modifiers) {
            triggerGeneration();
          }
          result = {};
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          let value = null;

          if (expr.includes('matchedSelectors')) {
            // buildInspectPageScript
            if (state.mode === 'login_wall') {
              value = {
                url: 'https://accounts.google.com/ServiceLogin',
                title: 'Sign in',
                state: 'login_wall',
                hasEditor: false,
                hasSendButton: false,
                isGenerating: false,
                responseCount: 0,
                isVerificationWall: false,
                isLoginWall: true,
                matchedSelectors: {},
              };
            } else if (state.mode === 'verification_wall') {
              value = {
                url: 'https://www.google.com/sorry/index',
                title: 'Unusual traffic',
                state: 'verification_wall',
                hasEditor: false,
                hasSendButton: false,
                isGenerating: false,
                responseCount: 0,
                isVerificationWall: true,
                isLoginWall: false,
                matchedSelectors: {},
              };
            } else {
              value = {
                url: state.targetUrl,
                title: 'Gemini',
                state: state.isGenerating ? 'generating' : 'ready',
                hasEditor: true,
                hasSendButton: true,
                isGenerating: state.isGenerating,
                responseCount: state.responseCount,
                isVerificationWall: false,
                isLoginWall: false,
                matchedSelectors: {
                  editor: 'rich-textarea div.ql-editor[contenteditable="true"]',
                  sendButton: 'button.send-button:not([disabled])',
                },
              };
            }
          } else if (expr.includes('usedPaste')) {
            // buildFocusAndPasteScript
            const match = expr.match(/const text = ("[\s\S]*?");\n/);
            const parsedText = match ? JSON.parse(match[1]) : '';
            if (state.mode === 'paste_fallback') {
              value = {
                ok: true,
                usedPaste: false,
                editorLength: 0,
                rect: { x: 400, y: 500 },
              };
            } else {
              state.insertedTexts.push(parsedText);
              state.editorTextLength = parsedText.length;
              value = {
                ok: true,
                usedPaste: true,
                editorLength: parsedText.length,
                rect: { x: 400, y: 500 },
              };
            }
          } else if (expr.includes('sendRect')) {
            // buildGetEditorStateScript
            value = {
              ok: true,
              length: state.editorTextLength,
              hasSendButton: state.editorTextLength > 0,
              sendRect: { x: 700, y: 500 },
              isGenerating: state.isGenerating,
              url: state.targetUrl,
            };
          } else if (expr.includes('mat-icon[fonticon="send"]')) {
            // buildClickSendScript
            if (state.mode === 'paste_fallback') {
              value = { clicked: false, selector: null, rect: null };
            } else if (state.mode === 'retry_send') {
              // Simulate first click leaving text unsent so CDP mouse retry is exercised
              value = {
                clicked: true,
                selector: 'button.send-button:not([disabled]):not([aria-disabled="true"])',
                rect: { x: 700, y: 500 },
              };
            } else {
              triggerGeneration();
              value = {
                clicked: true,
                selector: 'button.send-button:not([disabled]):not([aria-disabled="true"])',
                rect: { x: 700, y: 500 },
              };
            }
          } else if (expr.includes('blobToDataUrl')) {
            // buildExtractImagesScript
            const tinyPngBase64 =
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
            const hasImage = state.mode === 'image_only' && state.responseCount > 0;
            value = {
              url: state.targetUrl,
              images: hasImage
                ? [
                    {
                      index: 0,
                      alt: '，AI 生成',
                      width: 1376,
                      height: 768,
                      mimeType: 'image/png',
                      base64: tinyPngBase64,
                      method: 'canvas',
                      ok: true,
                    },
                  ]
                : [],
            };
          } else if (expr.includes('htmlNodeToMarkdown(')) {
            // buildReadLatestResponseScript
            const hasImage = state.mode === 'image_only' && state.responseCount > 0;
            value = {
              responseCount: state.responseCount,
              isGenerating: state.isGenerating,
              hasActionBar: state.hasActionBar,
              isVerificationWall: state.mode === 'verification_wall',
              isLoginWall: state.mode === 'login_wall',
              markdown: state.responseCount > 0 ? state.responseText : '',
              plainText: state.responseCount > 0 ? state.responseText : '',
              images: hasImage
                ? [
                    {
                      index: 0,
                      src: 'blob:https://gemini.google.com/mock-img-1',
                      alt: '，AI 生成',
                      width: 1376,
                      height: 768,
                      complete: true,
                      ready: !state.isGenerating,
                    },
                  ]
                : [],
              imageCount: hasImage ? 1 : 0,
              hasPendingImages: hasImage && state.isGenerating,
              url: state.targetUrl,
            };
          }

          result = { result: { type: 'object', value } };
        }

        socket.write(encodeWsTextFrame(JSON.stringify({ id, result })));
        if (postResponseEvent) {
          socket.write(encodeWsTextFrame(JSON.stringify(postResponseEvent)));
        }
      }
    });

    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  port = server.address().port;

  return {
    cdpUrl: `http://127.0.0.1:${port}`,
    state,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('assertLoopbackCdpUrl enforces loopback HTTP only', () => {
  assert.equal(assertLoopbackCdpUrl('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  assert.equal(assertLoopbackCdpUrl('http://localhost:9222'), 'http://localhost:9222');
  assert.equal(assertLoopbackCdpUrl('http://[::1]:9222'), 'http://[::1]:9222');

  assert.throws(() => assertLoopbackCdpUrl('https://127.0.0.1:9222'), /http:\/\//);
  assert.throws(() => assertLoopbackCdpUrl('http://192.168.1.10:9222'), /non-loopback/);
  assert.throws(() => assertLoopbackCdpUrl('http://example.com:9222'), /non-loopback/);
});

test('assertGeminiUrl restricts to official gemini.google.com HTTPS URLs', () => {
  assert.equal(
    assertGeminiUrl('https://gemini.google.com/gem/abc123'),
    'https://gemini.google.com/gem/abc123'
  );
  assert.throws(() => assertGeminiUrl('http://gemini.google.com/app'), /gemini\.google\.com/);
  assert.throws(() => assertGeminiUrl('https://evil.example.com/app'), /gemini\.google\.com/);
});

test('createPageTarget falls back to Target.createTarget when PUT /json/new returns 405', async () => {
  const mock = await startMockCdpServer({ rejectPutJsonNew: true });
  try {
    const target = await createPageTarget(mock.cdpUrl, 'https://gemini.google.com/app');
    assert.equal(target.id, 'tab-ws-created');
    assert.equal(mock.state.createdTargets.length, 1);
  } finally {
    await mock.close();
  }
});

test('GeminiAppClient.getStatus handles disconnected CDP gracefully', async () => {
  const client = new GeminiAppClient({ cdpUrl: 'http://127.0.0.1:59999' });
  const status = await client.getStatus();
  assert.equal(status.connected, false);
  assert.equal(status.auto_launch, true);
  assert.match(status.message, /自动拉起专用 Chrome/);
});

test('GeminiAppClient auto-launches Chrome on demand when CDP is unreachable', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let mock = null;
  let launchedWith = null;
  const client = new GeminiAppClient({
    cdpUrl: `http://127.0.0.1:${freePort}`,
    autoLaunch: true,
    launchChrome: async (opts) => {
      launchedWith = opts;
      mock = await startMockCdpServer({ port: Number(opts.port) });
    },
  });

  try {
    const res = await client.ask({
      prompt: '自动拉起测试',
      timeout_seconds: 15,
    });
    assert.ok(launchedWith);
    assert.equal(launchedWith.port, String(freePort));
    assert.equal(res.text, '## 审查结论\n\n一切正常，未发现问题。');
  } finally {
    await mock?.close();
  }
});

test('GeminiAppClient fails fast without launching when autoLaunch is false', async () => {
  let called = false;
  const client = new GeminiAppClient({
    cdpUrl: 'http://127.0.0.1:59998',
    autoLaunch: false,
    launchChrome: async () => {
      called = true;
    },
  });

  await assert.rejects(
    () => client.ask({ prompt: 'should fail', timeout_seconds: 15 }),
    /禁用自动启动/
  );
  assert.equal(called, false);
});

test('GeminiAppClient ask injects context_files, completes roundtrip, and saves output', async () => {
  const mock = await startMockCdpServer();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-mcp-test-'));
  const ctxFile = path.join(tmpDir, 'sample.js');
  const outFile = path.join(tmpDir, 'nested', 'review.md');
  await fs.writeFile(ctxFile, 'export const answer = 42;\n', 'utf8');

  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });

    const status = await client.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.gemini_tabs.length, 1);
    assert.equal(status.active_tab_state.state, 'ready');

    const res = await client.ask({
      prompt: '请审查这段代码',
      context_files: [ctxFile],
      save_to_file: outFile,
      timeout_seconds: 15,
    });

    assert.equal(res.saved_to, outFile);
    assert.match(res.preview, /审查结论/);
    const written = await fs.readFile(outFile, 'utf8');
    assert.equal(written, mock.state.responseText);

    assert.equal(mock.state.insertedTexts.length, 1);
    assert.match(mock.state.insertedTexts[0], /export const answer = 42;/);
    assert.match(mock.state.insertedTexts[0], /请审查这段代码/);

    const diag = await client.inspectDom();
    assert.equal(diag.hasEditor, true);

    const last = await client.readLastResponse();
    assert.equal(last.text, mock.state.responseText);
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GeminiAppClient falls back to Input.insertText + Shift+Enter and Enter send', async () => {
  const mock = await startMockCdpServer({ mode: 'paste_fallback' });
  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const res = await client.ask({
      prompt: '第一行\n第二行',
      timeout_seconds: 15,
    });

    assert.equal(res.text, mock.state.responseText);
    assert.deepEqual(mock.state.insertedTexts, ['第一行', '第二行']);
    const shiftEnters = mock.state.dispatchedKeys.filter(
      (k) => k.type === 'rawKeyDown' && k.key === 'Enter' && k.modifiers === 8
    );
    const submitEnters = mock.state.dispatchedKeys.filter(
      (k) => k.type === 'rawKeyDown' && k.key === 'Enter' && !k.modifiers
    );
    assert.equal(shiftEnters.length, 1);
    assert.equal(submitEnters.length, 1);
  } finally {
    await mock.close();
  }
});

test('GeminiAppClient aborts immediately on login wall and verification wall', async () => {
  const loginMock = await startMockCdpServer({ mode: 'login_wall' });
  try {
    const client = new GeminiAppClient({ cdpUrl: loginMock.cdpUrl, autoLaunch: false });
    await assert.rejects(() => client.ask({ prompt: 'hi', timeout_seconds: 15 }), /未登录|登录/);
  } finally {
    await loginMock.close();
  }

  const captchaMock = await startMockCdpServer({ mode: 'verification_wall' });
  try {
    const client = new GeminiAppClient({ cdpUrl: captchaMock.cdpUrl, autoLaunch: false });
    await assert.rejects(() => client.ask({ prompt: 'hi', timeout_seconds: 15 }), /人机验证/);
  } finally {
    await captchaMock.close();
  }
});

test('GeminiAppClient retries submit via CDP mouse click when first click leaves draft unsent', async () => {
  const mock = await startMockCdpServer({ mode: 'retry_send' });
  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const res = await client.ask({
      prompt: '测试二次点击发送',
      timeout_seconds: 999, // also exercises clamping <= 150s cleanly
    });
    assert.equal(mock.state.mouseClicks, 1);
    assert.equal(res.text, mock.state.responseText);
  } finally {
    await mock.close();
  }
});

test('GeminiAppClient fails fast when Gemini stops generating with empty response', async () => {
  const mock = await startMockCdpServer({ mode: 'empty_stopped' });
  try {
    const client = new GeminiAppClient({
      cdpUrl: mock.cdpUrl,
      autoLaunch: false,
      emptyIdleTimeoutMs: 600,
    });
    await assert.rejects(
      () => client.ask({ prompt: '空回复测试', timeout_seconds: 30 }),
      /停止生成但页面未出现回复内容/
    );
  } finally {
    await mock.close();
  }
});

test('GeminiAppClient supports async wait_for_completion=false + resumable readLastResponse', async () => {
  const mock = await startMockCdpServer({ mode: 'slow_stream', streamDelayMs: 900 });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-async-test-'));
  const outFile = path.join(tmpDir, 'async-result.md');

  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const submitted = await client.ask({
      prompt: '大文件异步分析测试',
      wait_for_completion: false,
    });
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.conversation_url, 'https://gemini.google.com/app/slow-conv-1');

    const finalRes = await client.readLastResponse({
      conversation_url: submitted.conversation_url,
      wait_seconds: 6,
      save_to_file: outFile,
    });
    assert.equal(finalRes.saved_to, outFile);
    const saved = await fs.readFile(outFile, 'utf8');
    assert.equal(saved, mock.state.responseText);
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GeminiAppClient returns still_generating without writing partial output to save_to_file', async () => {
  const mock = await startMockCdpServer({ mode: 'slow_stream', streamDelayMs: 2500 });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-still-test-'));
  const outFile = path.join(tmpDir, 'should-not-exist.md');

  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const submitted = await client.ask({
      prompt: '超长任务分段等待测试',
      wait_for_completion: false,
    });
    assert.equal(submitted.status, 'submitted');

    const mid = await client.readLastResponse({
      conversation_url: submitted.conversation_url,
      wait_seconds: 1,
      save_to_file: outFile,
    });
    assert.equal(mid.status, 'still_generating');
    assert.equal(mid.is_generating, true);
    const exists = await fs.stat(outFile).catch(() => null);
    assert.equal(exists, null);
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GeminiAppClient rejects context_files exceeding 1MB inline limit', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-bigfile-test-'));
  const bigFile = path.join(tmpDir, 'huge.txt');
  await fs.writeFile(bigFile, 'a'.repeat(1_000_005), 'utf8');

  try {
    const client = new GeminiAppClient({ cdpUrl: 'http://127.0.0.1:59999', autoLaunch: false });
    await assert.rejects(
      () => client.ask({ prompt: '分析这个超大文件', context_files: [bigFile] }),
      /attach_files/
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('MCP stdio server handles initialize, ping, tools/list, and tools/call end-to-end', async () => {
  const mock = await startMockCdpServer();
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, GEMINI_CDP_URL: mock.cdpUrl, GEMINI_AUTO_LAUNCH_CHROME: 'false' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let lineBuffer = '';
  const waiters = [];

  child.stdout.on('data', (chunk) => {
    lineBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = lineBuffer.indexOf('\n')) !== -1) {
      const line = lineBuffer.slice(0, idx).trim();
      lineBuffer = lineBuffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) {
        waiter(msg);
      } else {
        responses.push(msg);
      }
    }
  });

  function nextResponse() {
    if (responses.length > 0) {
      return Promise.resolve(responses.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP stdout response')), 10000);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  function send(msg) {
    child.stdin.write(JSON.stringify(msg) + '\n');
  }

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    const initRes = await nextResponse();
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.protocolVersion, '2025-03-26');
    assert.equal(initRes.result.serverInfo.name, 'gemini-app-mcp');

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    const pingRes = await nextResponse();
    assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 2, result: {} });

    send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const listRes = await nextResponse();
    const names = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'gemini_app_status',
      'gemini_app_ask',
      'gemini_app_read_last',
      'gemini_app_download_images',
      'gemini_app_inspect_dom',
    ]);

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'gemini_app_status', arguments: {} },
    });
    const statusRes = await nextResponse();
    assert.equal(statusRes.result.isError, undefined);
    const statusJson = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusJson.connected, true);

    send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'gemini_app_ask',
        arguments: { prompt: 'hello from stdio', timeout_seconds: 15 },
      },
    });
    const askRes = await nextResponse();
    assert.equal(askRes.result.isError, undefined);
    assert.match(askRes.result.content[0].text, /审查结论/);

    send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    const errRes = await nextResponse();
    assert.equal(errRes.result.isError, true);
    assert.match(errRes.result.content[0].text, /未知工具/);
  } finally {
    child.stdin.end();
    child.kill();
    await mock.close();
  }
});

test('GeminiAppClient handles image-only responses in ask and readLastResponse without empty-text error', async () => {
  const mock = await startMockCdpServer({ mode: 'image_only' });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-img-test-'));

  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const askRes = await client.ask({
      prompt: '画一张校门概念图',
      download_images_dir: tmpDir,
      timeout_seconds: 15,
    });
    assert.equal(askRes.text, '');
    assert.equal(askRes.images.length, 1);
    assert.equal(askRes.saved_images.length, 1);
    assert.equal(askRes.saved_images[0].width, 1376);
    assert.equal(askRes.saved_images[0].height, 768);
    assert.equal(askRes.saved_images[0].method, 'canvas');
    const buf = await fs.readFile(askRes.saved_images[0].path);
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);

    // readLastResponse without download_images_dir also succeeds and reports image metadata
    const readRes = await client.readLastResponse({});
    assert.equal(readRes.images.length, 1);
    assert.equal(readRes.saved_images.length, 0);

    // downloadImages supports writing directly to a specific .png file path
    const singleFile = path.join(tmpDir, 'boss_gate.png');
    const dlRes = await client.downloadImages({ output_dir: singleFile });
    assert.equal(dlRes.count, 1);
    assert.equal(dlRes.saved_images[0].path, singleFile);
    const stat = await fs.stat(singleFile);
    assert.ok(stat.size > 0);
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GeminiAppClient.ask navigates to explicit conversation_url and continues there even with default new_chat', async () => {
  const mock = await startMockCdpServer();
  const targetConv = 'https://gemini.google.com/app/project-conv-42';

  try {
    const client = new GeminiAppClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const res = await client.ask({
      prompt: '继续上一轮的风格，生成下一张场景',
      conversation_url: targetConv,
      timeout_seconds: 15,
    });
    assert.equal(res.conversation_url, targetConv);
    assert.deepEqual(mock.state.navigatedUrls, [targetConv]);

    // Second call to the same conversation_url reuses the open tab without re-navigating
    const res2 = await client.ask({
      prompt: '再微调一下光影',
      conversation_url: targetConv,
      timeout_seconds: 15,
    });
    assert.equal(res2.conversation_url, targetConv);
    assert.deepEqual(mock.state.navigatedUrls, [targetConv]);

    // Reject conflicting conversation_url + gem_url
    await assert.rejects(
      () =>
        client.ask({
          prompt: '冲突测试',
          conversation_url: targetConv,
          gem_url: 'https://gemini.google.com/gem/abc',
        }),
      /不能同时指定/
    );
  } finally {
    await mock.close();
  }
});
