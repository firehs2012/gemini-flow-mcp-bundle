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

import { assertLoopbackCdpUrl } from '../src/cdp.mjs';
import { assertFlowVideoUrl, FlowVideoClient } from '../src/flow-video-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.mjs');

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
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let payloadLen = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;
    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
    }
    frames.push({ opcode, payload });
    offset = cursor + payloadLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

async function startMockFlowVideoServer(options = {}) {
  const state = {
    mode: options.mode || 'project_ready', // 'project_ready' | 'paste_fallback' | 'login_wall' | 'verification_wall' | 'dashboard'
    targetUrl:
      options.targetUrl || 'https://flow.google.com/project/4e80427a-def2-4740-8e46-42111648d130',
    isGenerating: false,
    videos: options.initialVideos || [],
    images: [],
    insertedTexts: [],
    dispatchedKeys: [],
    appliedSettings: null,
    creditsReadCount: 0,
  };

  let port = 0;
  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          Browser: 'Chrome/158.0.8127.37',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
        })
      );
      return;
    }
    if (reqUrl === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'flow-tab-1',
            type: 'page',
            title: 'Google Flow',
            url: state.targetUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/flow-tab-1`,
          },
        ])
      );
      return;
    }
    if (reqUrl.startsWith('/json/activate/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    let rx = Buffer.alloc(0);

    const triggerGeneration = () => {
      state.isGenerating = true;
      setTimeout(() => {
        state.isGenerating = false;
        state.videos.push({
          type: 'video',
          url: 'https://storage.googleapis.com/flow-mock/video-1.mp4',
          poster: null,
          visible: true,
        });
      }, 120);
    };

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { frames, remaining } = decodeWsFrames(rx);
      rx = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;
        const { id, method, params } = JSON.parse(frame.payload.toString('utf8'));
        let result = {};

        if (method === 'Page.navigate') {
          state.targetUrl = params.url;
          if (params.url === 'https://flow.google.com/') {
            state.mode = 'dashboard';
          }
          result = { frameId: 'f1' };
        } else if (method === 'Input.insertText') {
          state.insertedTexts.push(params.text);
        } else if (method === 'Input.dispatchKeyEvent') {
          state.dispatchedKeys.push(params);
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          let value = null;

          if (expr.includes('matchedSelectors')) {
            if (state.mode === 'login_wall') {
              value = {
                url: 'https://accounts.google.com/ServiceLogin',
                title: 'Sign in',
                isProjectPage: false,
                state: 'login_wall',
                hasEditor: false,
                canGenerate: false,
                isGenerating: false,
                videoCount: 0,
                imageCount: 0,
                isVerificationWall: false,
                isLoginWall: true,
                matchedSelectors: {},
              };
            } else if (state.mode === 'verification_wall') {
              value = {
                url: 'https://www.google.com/sorry/index',
                title: 'Unusual traffic',
                isProjectPage: false,
                state: 'verification_wall',
                hasEditor: false,
                canGenerate: false,
                isGenerating: false,
                videoCount: 0,
                imageCount: 0,
                isVerificationWall: true,
                isLoginWall: false,
                matchedSelectors: {},
              };
            } else if (state.mode === 'dashboard') {
              value = {
                url: 'https://flow.google.com/',
                title: 'Google Flow',
                isProjectPage: false,
                state: 'dashboard_ready',
                hasEditor: false,
                canGenerate: false,
                isGenerating: false,
                videoCount: 0,
                imageCount: 0,
                hasAccountBadge: true,
                isVerificationWall: false,
                isLoginWall: false,
                matchedSelectors: { accountTrigger: '[aria-label="账号详情"]' },
              };
            } else {
              // Note: simulates hidden g-recaptcha-response NOT setting isVerificationWall
              value = {
                url: state.targetUrl,
                title: 'Google Flow - Project',
                isProjectPage: true,
                state: state.isGenerating ? 'generating' : 'project_ready',
                hasEditor: true,
                canGenerate: true,
                settingsSummary: 'Veo 3.1 16:9 x1',
                isGenerating: state.isGenerating,
                videoCount: state.videos.length,
                imageCount: state.images.length,
                hasAccountBadge: true,
                isVerificationWall: false,
                isLoginWall: false,
                matchedSelectors: {
                  editor: 'div.ProseMirror[role="textbox"]',
                  generateButton: 'button[aria-label="开始生成"]',
                },
              };
            }
          } else if (expr.includes('新建项目|New project')) {
            state.mode = 'project_ready';
            state.targetUrl = 'https://flow.google.com/project/new-proj-999';
            value = { clicked: true, text: 'add 新建项目' };
          } else if (expr.includes('seen.add(id)')) {
            value = {
              url: 'https://flow.google.com/',
              projects: [
                {
                  id: '4e80427a-def2-4740-8e46-42111648d130',
                  url: 'https://flow.google.com/project/4e80427a-def2-4740-8e46-42111648d130',
                  title: '11月 29 - 10:56',
                },
              ],
            };
          } else if (expr.includes('videos: media.videos')) {
            value = {
              url: state.targetUrl,
              isGenerating: state.isGenerating,
              isVerificationWall: state.mode === 'verification_wall',
              isLoginWall: state.mode === 'login_wall',
              videos: state.videos,
              images: state.images,
            };
          } else if (expr.includes('closedByButton:')) {
            state.creditsReadCount += 1;
            value = {
              ok: true,
              creditsText: '1,050 个 Google Flow 点数',
              resetText: '重置时间：12月25日09:54',
              rawSnippet: '1,050 个 Google Flow 点数\n重置时间：12月25日09:54',
              closedByButton: true,
            };
          } else if (expr.includes('const opts =')) {
            const m = expr.match(/const opts = (\{[\s\S]*?\});/);
            state.appliedSettings = m ? JSON.parse(m[1]) : {};
            value = {
              ok: true,
              applied: state.appliedSettings,
              costText: '生成将消耗 20 个点数',
              settingsText: 'Veo 3.1 16:9 x1',
            };
          } else if (expr.includes('usedPaste')) {
            const m = expr.match(/const text = ("[\s\S]*?");\n/);
            const parsedText = m ? JSON.parse(m[1]) : '';
            if (state.mode === 'paste_fallback') {
              value = { ok: true, usedPaste: false, editorLength: 0 };
            } else {
              state.insertedTexts.push(parsedText);
              value = { ok: true, usedPaste: true, editorLength: parsedText.length };
            }
          } else if (expr.includes('selector: match.selector')) {
            triggerGeneration();
            value = { clicked: true, selector: 'button[aria-label="开始生成"]:not([disabled])' };
          } else if (expr.includes('arrayBuffer()')) {
            const fakeMp4 = Buffer.from('mock-mp4-binary-data');
            value = {
              contentType: 'video/mp4',
              byteLength: fakeMp4.length,
              base64: fakeMp4.toString('base64'),
            };
          }

          result = { result: { type: 'object', value } };
        }

        socket.write(encodeWsTextFrame(JSON.stringify({ id, result })));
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

test('assertLoopbackCdpUrl and assertFlowVideoUrl enforce strict local/origin rules', () => {
  assert.equal(assertLoopbackCdpUrl('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  assert.throws(() => assertLoopbackCdpUrl('http://192.168.1.2:9222'), /non-loopback/);

  assert.equal(
    assertFlowVideoUrl('https://flow.google.com/project/4e80427a-def2-4740-8e46-42111648d130'),
    'https://flow.google.com/project/4e80427a-def2-4740-8e46-42111648d130'
  );
  assert.throws(() => assertFlowVideoUrl('https://www.flowmusic.app/'), /flow\.google\.com/);
});

test('FlowVideoClient reads status with credits, lists projects, and creates project', async () => {
  const mock = await startMockFlowVideoServer();
  try {
    const client = new FlowVideoClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const status = await client.getStatus({ include_credits: true });
    assert.equal(status.connected, true);
    assert.equal(status.active_tab_state.isVerificationWall, false);
    assert.equal(status.credits.creditsText, '1,050 个 Google Flow 点数');
    assert.equal(mock.state.creditsReadCount, 1);

    const listed = await client.listProjects();
    assert.equal(listed.projects.length, 1);
    assert.equal(listed.projects[0].id, '4e80427a-def2-4740-8e46-42111648d130');

    const created = await client.createProject();
    assert.equal(created.created, true);
    assert.match(created.project_url, /new-proj-999/);
  } finally {
    await mock.close();
  }
});

test('FlowVideoClient generate applies settings, waits, and downloads media', async () => {
  const mock = await startMockFlowVideoServer();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-video-test-'));
  try {
    const client = new FlowVideoClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const res = await client.generate({
      prompt: '赛博朋克雨夜霓虹街道慢镜头',
      media_type: 'video',
      aspect_ratio: '16:9',
      count: 1,
      model: 'Veo',
      wait_for_completion: true,
      timeout_seconds: 15,
      download_dir: tmpDir,
    });

    assert.equal(res.submitted, true);
    assert.equal(res.completed, true);
    assert.equal(res.cost_text, '生成将消耗 20 个点数');
    assert.equal(res.downloaded.length, 1);
    assert.match(res.downloaded[0].path, /\.mp4$/);
    const bytes = await fs.readFile(res.downloaded[0].path, 'utf8');
    assert.equal(bytes, 'mock-mp4-binary-data');
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FlowVideoClient supports paste fallback and aborts on login/verification walls', async () => {
  const pasteMock = await startMockFlowVideoServer({ mode: 'paste_fallback' });
  try {
    const client = new FlowVideoClient({ cdpUrl: pasteMock.cdpUrl, autoLaunch: false });
    const res = await client.generate({
      prompt: '第一镜\n第二镜',
      wait_for_completion: false,
    });
    assert.equal(res.submitted, true);
    assert.deepEqual(pasteMock.state.insertedTexts, ['第一镜', '第二镜']);
    const shiftEnters = pasteMock.state.dispatchedKeys.filter(
      (k) => k.type === 'rawKeyDown' && k.key === 'Enter' && k.modifiers === 8
    );
    assert.equal(shiftEnters.length, 1);
  } finally {
    await pasteMock.close();
  }

  const wallMock = await startMockFlowVideoServer({ mode: 'verification_wall' });
  try {
    const client = new FlowVideoClient({ cdpUrl: wallMock.cdpUrl, autoLaunch: false });
    await assert.rejects(() => client.generate({ prompt: 'hi' }), /人机验证/);
  } finally {
    await wallMock.close();
  }
});

test('FlowVideoClient auto-launches Chrome on demand and respects autoLaunch=false', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let mock = null;
  const client = new FlowVideoClient({
    cdpUrl: `http://127.0.0.1:${freePort}`,
    autoLaunch: true,
    launchChrome: async ({ port }) => {
      mock = await startMockFlowVideoServer({ port: Number(port) });
    },
  });
  try {
    const res = await client.listProjects();
    assert.equal(res.projects.length, 1);
  } finally {
    await mock?.close();
  }

  const noAuto = new FlowVideoClient({
    cdpUrl: 'http://127.0.0.1:59997',
    autoLaunch: false,
  });
  await assert.rejects(() => noAuto.listProjects(), /禁用自动启动/);
});

test('flow-video-mcp stdio server handles initialize, tools/list, and tools/call end-to-end', async () => {
  const mock = await startMockFlowVideoServer();
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, FLOW_CDP_URL: mock.cdpUrl, FLOW_AUTO_LAUNCH_CHROME: 'false' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  const waiters = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.shift();
      if (w) w(msg);
      else responses.push(msg);
    }
  });

  const nextResponse = () =>
    responses.length > 0
      ? Promise.resolve(responses.shift())
      : new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('MCP stdout timeout')), 10000);
          waiters.push((m) => {
            clearTimeout(t);
            resolve(m);
          });
        });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    const init = await nextResponse();
    assert.equal(init.result.serverInfo.name, 'flow-video-mcp');

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await nextResponse();
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      [
        'flow_video_status',
        'flow_video_list_projects',
        'flow_video_create_project',
        'flow_video_generate',
        'flow_video_list_media',
        'flow_video_inspect_dom',
      ]
    );

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'flow_video_status', arguments: { include_credits: true } },
    });
    const statusRes = await nextResponse();
    const statusJson = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusJson.connected, true);
    assert.equal(statusJson.credits.creditsText, '1,050 个 Google Flow 点数');
  } finally {
    child.stdin.end();
    child.kill();
    await mock.close();
  }
});

test('FlowVideoClient falls back to Node fetch with CDP cookies when in-page fetch fails (CORS)', async () => {
  const mock = await startMockFlowVideoServer({
    initialVideos: [
      {
        type: 'video',
        url: 'https://flow.google.com/asb/mock-token=mm,22,15',
        poster: null,
        visible: true,
      },
    ],
  });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-video-cors-test-'));
  let capturedUrl = null;
  let capturedHeaders = null;

  try {
    const client = new FlowVideoClient({
      cdpUrl: mock.cdpUrl,
      autoLaunch: false,
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init?.headers || {};
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'video/mp4' }),
          arrayBuffer: async () => Buffer.from('node-fallback-mp4-bytes'),
        };
      },
    });
    // Force in-page fetch to throw by testing _fetchMediaViaNode directly via a failing session
    const fakeSession = {
      evaluate: async () => {
        throw new Error('Page evaluation error: TypeError: Failed to fetch');
      },
      send: async (method) => {
        if (method === 'Network.getCookies') {
          return { cookies: [{ name: 'SID', value: 'test-sid' }] };
        }
        return {};
      },
    };
    const downloaded = await client._downloadItems(
      fakeSession,
      [{ type: 'video', url: 'https://flow.google.com/asb/mock-token=mm,22,15' }],
      tmpDir
    );
    assert.equal(downloaded.length, 1);
    assert.equal(capturedUrl, 'https://flow.google.com/asb/mock-token=mm,22,15');
    assert.equal(capturedHeaders.cookie, 'SID=test-sid');
    assert.equal(capturedHeaders.referer, 'https://flow.google.com/');
    assert.equal(downloaded[0].bytes, Buffer.from('node-fallback-mp4-bytes').length);
    assert.match(downloaded[0].path, /\.mp4$/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('FlowVideoClient two-step reference_files upload handles consent dialog, multiple files, and same-name reuse', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-video-ref-test-'));
  const file1 = path.join(tmpDir, 'char_fresh.png');
  const file2 = path.join(tmpDir, 'char_existing.png');
  await fs.writeFile(file1, 'fake-png-1');
  await fs.writeFile(file2, 'fake-png-2');

  const ui = {
    menuOpen: false,
    uploadsTabSelected: false,
    consentOpen: false,
    uploadingName: null,
    uploadedNames: ['char_existing.png'],
    chipCount: 1, // starts with 1 stale chip to verify clearing
    fileChooserCount: 0,
    setFilesCalls: [],
    editorText: '',
    isGenerating: false,
  };

  let port = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/158.0', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/m` }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'tab-2step',
            type: 'page',
            title: 'Flow Project',
            url: 'https://flow.google.com/project/46bda864-ecee-46a7-a0f1-c66e3551da47',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-2step`,
          },
        ])
      );
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });

  server.on('upgrade', (req, socket) => {
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    let rx = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { frames, remaining } = decodeWsFrames(rx);
      rx = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;
        const { id, method, params } = JSON.parse(frame.payload.toString('utf8'));
        let result = {};

        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
          const { x, y } = params;
          if (x === 260 && y === 818) {
            // addAssetTrigger opens two-step menu (does NOT open fileChooser directly!)
            ui.menuOpen = true;
          } else if (x === 260 && y === 540) {
            // uploadsTab
            ui.uploadsTabSelected = true;
          } else if (x === 260 && y === 750) {
            // uploadMedia button triggers Page.fileChooserOpened!
            ui.fileChooserCount += 1;
            setTimeout(() => {
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    method: 'Page.fileChooserOpened',
                    params: { frameId: 'f1', mode: 'selectMultiple', backendNodeId: 777 },
                  })
                )
              );
            }, 20);
          } else if (x === 600 && y === 500) {
            // consent "我同意" button
            ui.consentOpen = false;
            const finishing = ui.uploadingName;
            setTimeout(() => {
              ui.uploadingName = null;
              if (finishing) ui.uploadedNames.unshift(finishing);
            }, 60);
          } else if (x === 446 && y === 280) {
            // click matched asset option -> attaches chip & closes menu
            ui.chipCount += 1;
            ui.menuOpen = false;
          } else if (x === 883 && y === 818) {
            // trusted mouse click on generate button
            ui.editorText = '';
            ui.isGenerating = true;
          }
        } else if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'Escape') {
          ui.menuOpen = false;
        } else if (method === 'DOM.setFileInputFiles') {
          ui.setFilesCalls.push(params.files);
          ui.uploadingName = path.basename(params.files[0]);
          ui.consentOpen = true;
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          let value = null;

          if (expr.includes('matchedSelectors')) {
            value = {
              url: 'https://flow.google.com/project/46bda864-ecee-46a7-a0f1-c66e3551da47',
              title: 'Flow',
              isProjectPage: true,
              state: ui.isGenerating ? 'generating' : 'project_ready',
              hasEditor: true,
              editorTextLength: ui.editorText.length,
              attachedAssetCount: ui.chipCount,
              canGenerate: ui.editorText.length > 0,
              settingsSummary: '视频 · 720p · 8 秒 crop_9_16 x1',
              isGenerating: ui.isGenerating,
              videoCount: 0,
              imageCount: 0,
              isVerificationWall: false,
              isLoginWall: false,
              matchedSelectors: {},
            };
          } else if (expr.includes('closedAccountPanel')) {
            value = {
              closedAccountPanel: false,
              overlayCount: ui.menuOpen || ui.consentOpen ? 1 : 0,
              backdropCount: ui.menuOpen || ui.consentOpen ? 1 : 0,
            };
          } else if (expr.includes('viaClearButton')) {
            const c = ui.chipCount;
            ui.chipCount = 0;
            value = { cleared: c, viaClearButton: true };
          } else if (expr.includes('switched')) {
            value = { ok: true, switched: false };
          } else if (expr.includes('hasUploadTrigger')) {
            value = {
              hasFileInput: false,
              fileInputCount: 0,
              hasUploadTrigger: true,
              triggerSelector: 'button[aria-label="在提示框中添加素材"]',
              triggerRect: { x: 260, y: 818 },
            };
          } else if (expr.includes('uploadMediaRect')) {
            const m = expr.match(/const targetName = ("[^"]*?")\.trim\(\);/);
            const targetName = m ? JSON.parse(m[1]) : '';
            const hasMatch = ui.uploadedNames.includes(targetName);
            value = {
              menuOpen: ui.menuOpen,
              chipCount: ui.chipCount,
              consentAgreeRect: ui.consentOpen ? { x: 600, y: 500 } : null,
              uploadsTab: { selected: ui.uploadsTabSelected, rect: { x: 260, y: 540 } },
              allTab: { selected: !ui.uploadsTabSelected, rect: { x: 260, y: 260 } },
              uploadMediaRect: { x: 260, y: 750 },
              addToPrompt: { disabled: !hasMatch, rect: { x: 760, y: 745 } },
              hasSearchInput: true,
              searchValue: '',
              isUploading: ui.uploadingName === targetName,
              optionCount: ui.uploadedNames.length,
              matchedOption: hasMatch
                ? { text: `${targetName} 图片`, active: true, hasPlaceholderIcon: false, rect: { x: 446, y: 280 } }
                : null,
            };
          } else if (expr.includes('input.dispatchEvent')) {
            value = { ok: true, value: '' };
          } else if (expr.includes('videos: media.videos')) {
            value = {
              url: 'https://flow.google.com/project/46bda864-ecee-46a7-a0f1-c66e3551da47',
              isGenerating: ui.isGenerating,
              isVerificationWall: false,
              isLoginWall: false,
              videos: [],
              images: [],
            };
          } else if (expr.includes('usedPaste')) {
            const m = expr.match(/const text = ("[\s\S]*?");\n/);
            ui.editorText = m ? JSON.parse(m[1]) : 'prompt';
            value = { ok: true, usedPaste: true, editorLength: ui.editorText.length };
          } else if (expr.includes('selector: match.selector')) {
            value = {
              clicked: true,
              selector: 'button[aria-label="开始生成"]:not([disabled])',
              rect: { x: 883, y: 818, width: 32, height: 32 },
            };
          }
          result = { result: { type: 'object', value } };
        }

        socket.write(encodeWsTextFrame(JSON.stringify({ id, result })));
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  try {
    const client = new FlowVideoClient({ cdpUrl: `http://127.0.0.1:${port}`, autoLaunch: false });
    const res = await client.generate({
      prompt: '仓鼠实习生坐在工位敲键盘',
      reference_files: [file1, file2],
      wait_for_completion: false,
    });

    assert.equal(res.submitted, true);
    assert.equal(res.attached_reference_count, 2);
    assert.equal(res.is_generating, true);
    // file1 uploaded via fileChooser + consent; file2 reused directly from Uploads without a 2nd fileChooser!
    assert.equal(ui.fileChooserCount, 1);
    assert.equal(ui.setFilesCalls.length, 1);
    assert.equal(path.basename(ui.setFilesCalls[0][0]), 'char_fresh.png');
    assert.equal(ui.chipCount, 2);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FlowVideoClient image mode switches aspect ratio dropdown, submits via real mouse click, and downloads image', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-image-mode-test-'));
  const ui = {
    arMenuOpen: false,
    aspectRatio: '16:9',
    editorText: '',
    isGenerating: false,
    images: [],
  };

  let port = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/158.0', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/m` }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'tab-img',
            type: 'page',
            title: 'Flow Image Project',
            url: 'https://flow.google.com/project/46bda864-ecee-46a7-a0f1-c66e3551da47',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-img`,
          },
        ])
      );
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });

  server.on('upgrade', (req, socket) => {
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    let rx = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { frames, remaining } = decodeWsFrames(rx);
      rx = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;
        const { id, method, params } = JSON.parse(frame.payload.toString('utf8'));
        let result = {};

        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
          if (params.x === 663 && params.y === 562) {
            ui.arMenuOpen = true;
          } else if (params.x === 595 && params.y === 410 && ui.arMenuOpen) {
            ui.aspectRatio = '9:16';
            ui.arMenuOpen = false;
          } else if (params.x === 883 && params.y === 818) {
            ui.editorText = '';
            ui.isGenerating = true;
            setTimeout(() => {
              ui.isGenerating = false;
              ui.images.push({
                type: 'image',
                url: 'https://flow.google.com/asb/generated-hamster=s512-rw',
                mediaId: 'img-uuid-1',
                title: 'Golden hamster intern portrait',
                complete: true,
                isVideoThumbnail: false,
              });
            }, 100);
          }
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          let value = null;

          if (expr.includes('matchedSelectors')) {
            value = {
              url: 'https://flow.google.com/project/46bda864-ecee-46a7-a0f1-c66e3551da47',
              title: 'Flow',
              isProjectPage: true,
              state: ui.isGenerating ? 'generating' : 'project_ready',
              hasEditor: true,
              editorTextLength: ui.editorText.length,
              attachedAssetCount: 0,
              canGenerate: ui.editorText.length > 0,
              settingsSummary: `🍌 Nano Banana 2.1 crop_${ui.aspectRatio.replace(':', '_')} x1`,
              isGenerating: ui.isGenerating,
              videoCount: 0,
              imageCount: ui.images.length,
              isVerificationWall: false,
              isLoginWall: false,
              matchedSelectors: {},
            };
          } else if (expr.includes('closedAccountPanel')) {
            value = { closedAccountPanel: false, overlayCount: 0, backdropCount: 0 };
          } else if (expr.includes('const opts =')) {
            value = {
              ok: true,
              applied: { mediaType: 'image 图片', count: 'x1' },
              pendingAspectRatioTriggerRect: { x: 663, y: 562 },
              pendingModelTriggerRect: null,
              costText: '生成将消耗 0 个点数',
              settingsText: '🍌 Nano Banana 2.1 crop_16_9 x1',
            };
          } else if (expr.includes('menuitemradio')) {
            value = ui.arMenuOpen ? { text: '9:16 故事', rect: { x: 595, y: 410 } } : null;
          } else if (expr.includes('const trigger = findFirstVisible(SELECTORS.settingsTrigger);') && expr.includes('let costText = null;')) {
            value = {
              settingsText: `🍌 Nano Banana 2.1 crop_${ui.aspectRatio.replace(':', '_')} x1`,
              costText: '生成将消耗 0 个点数',
            };
          } else if (expr.includes('videos: media.videos')) {
            value = {
              url: 'https://flow.google.com/project/46bda864-ecee-46a7-a0f1-c66e3551da47',
              isGenerating: ui.isGenerating,
              isVerificationWall: false,
              isLoginWall: false,
              videos: [],
              images: ui.images,
            };
          } else if (expr.includes('usedPaste')) {
            const m = expr.match(/const text = ("[\s\S]*?");\n/);
            ui.editorText = m ? JSON.parse(m[1]) : 'prompt';
            value = { ok: true, usedPaste: true, editorLength: ui.editorText.length };
          } else if (expr.includes('selector: match.selector')) {
            value = {
              clicked: true,
              selector: 'button[aria-label="开始生成"]:not([disabled])',
              rect: { x: 883, y: 818, width: 32, height: 32 },
            };
          } else if (expr.includes('arrayBuffer()')) {
            const fakePng = Buffer.from('mock-png-image-bytes');
            value = {
              contentType: 'image/png',
              byteLength: fakePng.length,
              base64: fakePng.toString('base64'),
            };
          }
          result = { result: { type: 'object', value } };
        }

        socket.write(encodeWsTextFrame(JSON.stringify({ id, result })));
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  try {
    const client = new FlowVideoClient({ cdpUrl: `http://127.0.0.1:${port}`, autoLaunch: false });
    const res = await client.generate({
      prompt: '金色仓鼠实习生正装证件照',
      media_type: 'image',
      aspect_ratio: '9:16',
      count: 1,
      wait_for_completion: true,
      timeout_seconds: 15,
      download_dir: tmpDir,
    });

    assert.equal(res.submitted, true);
    assert.equal(res.completed, true);
    assert.equal(ui.aspectRatio, '9:16');
    assert.equal(res.settings_summary, '🍌 Nano Banana 2.1 crop_9_16 x1');
    assert.equal(res.cost_text, '生成将消耗 0 个点数');
    assert.equal(res.new_media.length, 1);
    assert.equal(res.downloaded.length, 1);
    assert.match(res.downloaded[0].path, /\.png$/);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
