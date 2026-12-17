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
import { assertFlowMusicUrl, FlowMusicClient } from '../src/flow-music-client.mjs';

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

async function startMockFlowMusicServer(options = {}) {
  const state = {
    mode: options.mode || 'ready', // 'ready' | 'react_fallback' | 'login_wall' | 'verification_wall'
    targetUrl: options.targetUrl || 'https://www.flowmusic.app/session/s-101',
    isGenerating: false,
    tracks: options.initialTracks || [],
    uploadedFiles: [],
    filledPrompts: [],
    insertedTexts: [],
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
            id: 'music-tab-1',
            type: 'page',
            title: 'Google Flow Music',
            url: state.targetUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/music-tab-1`,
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
        state.tracks.push({
          type: 'audio',
          url: 'https://www.flowmusic.app/api/audio/track-1.mp3',
          duration: 62.5,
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

        if (method === 'DOM.getDocument') {
          result = { root: { nodeId: 1 } };
        } else if (method === 'DOM.querySelector') {
          result = { nodeId: params.selector.includes('audio') ? 10 : 11 };
        } else if (method === 'DOM.setFileInputFiles') {
          state.uploadedFiles.push({ nodeId: params.nodeId, files: params.files });
        } else if (method === 'Page.navigate') {
          state.targetUrl = params.url;
          result = { frameId: 'f1' };
        } else if (method === 'Input.insertText') {
          state.insertedTexts.push(params.text);
        } else if (method === 'Input.dispatchMouseEvent') {
          if (params.type === 'mouseReleased') {
            state.menuOpen = true;
          }
        } else if (method === 'Input.dispatchKeyEvent') {
          if (params.type === 'rawKeyDown' && params.key === 'Enter') {
            triggerGeneration();
          } else if (params.type === 'rawKeyDown' && params.key === 'Escape') {
            state.menuOpen = false;
          }
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          let value = null;

          if (expr.includes('matchedSelectors')) {
            if (state.mode === 'login_wall') {
              value = {
                url: 'https://www.flowmusic.app/',
                title: 'Google Flow Music',
                state: 'login_wall',
                hasEditor: true,
                canSend: false,
                hasAudioInput: true,
                hasImageInput: true,
                isGenerating: false,
                trackCount: 0,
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
                canSend: false,
                isGenerating: false,
                trackCount: 0,
                isVerificationWall: true,
                isLoginWall: false,
                matchedSelectors: {},
              };
            } else {
              value = {
                url: state.targetUrl,
                title: 'Google Flow Music',
                state: state.isGenerating ? 'generating' : 'ready',
                hasEditor: true,
                canSend: false,
                hasSendButton: true,
                hasAudioInput: true,
                hasImageInput: true,
                isGenerating: state.isGenerating,
                trackCount: state.tracks.length,
                isVerificationWall: false,
                isLoginWall: false,
                matchedSelectors: {
                  editor: 'textarea[aria-label="Chat message"]',
                  sendButton: 'button[aria-label="Send message"]',
                },
              };
            }
          } else if (expr.includes('HTMLTextAreaElement.prototype')) {
            const m = expr.match(/const text = ("[\s\S]*?");\n/);
            const parsedText = m ? JSON.parse(m[1]) : '';
            state.filledPrompts.push(parsedText);
            value = {
              ok: true,
              valueLength: parsedText.length,
              canSend: state.mode !== 'react_fallback',
            };
          } else if (expr.includes('match.el.click()')) {
            if (state.mode === 'react_fallback') {
              value = { clicked: false, selector: null };
            } else {
              triggerGeneration();
              value = { clicked: true, selector: 'button[aria-label="Send message"]:not([disabled])' };
            }
          } else if (!expr.includes('matchedSelectors') && expr.includes('const tracks = collectTracks()')) {
            value = {
              url: state.targetUrl,
              isGenerating: state.isGenerating,
              isVerificationWall: state.mode === 'verification_wall',
              isLoginWall: state.mode === 'login_wall',
              tracks: state.tracks,
            };
          } else if (!expr.includes('matchedSelectors') && expr.includes('settingsMenuTrigger')) {
            value = {
              ok: true,
              x: 124,
              y: 843,
              text: 'SpinSpaceship15 PLUS',
              plan: 'PLUS',
            };
          } else if (expr.includes('creditsNumber')) {
            value = state.menuOpen
              ? { creditsText: '10575 credits', creditsNumber: 10575 }
              : { creditsText: null, creditsNumber: null };
          } else if (expr.includes('arrayBuffer()')) {
            const fakeMp3 = Buffer.from('mock-mp3-audio-bytes');
            value = {
              contentType: 'audio/mpeg',
              byteLength: fakeMp3.length,
              base64: fakeMp3.toString('base64'),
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

test('assertLoopbackCdpUrl and assertFlowMusicUrl enforce strict local/origin rules', () => {
  assert.equal(assertLoopbackCdpUrl('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  assert.throws(() => assertLoopbackCdpUrl('http://10.0.0.5:9222'), /non-loopback/);

  assert.equal(assertFlowMusicUrl('https://www.flowmusic.app/session?t=true'), 'https://www.flowmusic.app/session?t=true');
  assert.throws(() => assertFlowMusicUrl('https://flow.google.com/'), /flowmusic\.app/);
});

test('FlowMusicClient.getStatus reads credits when include_credits is true', async () => {
  const mock = await startMockFlowMusicServer();
  try {
    const client = new FlowMusicClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const status = await client.getStatus({ include_credits: true });
    assert.equal(status.connected, true);
    assert.equal(status.credits.ok, true);
    assert.equal(status.credits.plan, 'PLUS');
    assert.equal(status.credits.creditsText, '10575 credits');
    assert.equal(status.credits.creditsNumber, 10575);
  } finally {
    await mock.close();
  }
});

test('FlowMusicClient aborts immediately on login_wall and verification_wall', async () => {
  const loginMock = await startMockFlowMusicServer({ mode: 'login_wall' });
  try {
    const client = new FlowMusicClient({ cdpUrl: loginMock.cdpUrl, autoLaunch: false });
    await assert.rejects(() => client.generate({ prompt: 'lo-fi chill beat' }), /尚未登录|Log in/);
  } finally {
    await loginMock.close();
  }

  const wallMock = await startMockFlowMusicServer({ mode: 'verification_wall' });
  try {
    const client = new FlowMusicClient({ cdpUrl: wallMock.cdpUrl, autoLaunch: false });
    await assert.rejects(() => client.generate({ prompt: 'lo-fi chill beat' }), /人机验证/);
  } finally {
    await wallMock.close();
  }
});

test('FlowMusicClient uploads audio/image, generates track, and downloads MP3', async () => {
  const mock = await startMockFlowMusicServer();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-music-test-'));
  const refAudio = path.join(tmpDir, 'ref.wav');
  const refImg = path.join(tmpDir, 'cover.png');
  const outDir = path.join(tmpDir, 'out');
  await fs.writeFile(refAudio, 'wav-bytes', 'utf8');
  await fs.writeFile(refImg, 'png-bytes', 'utf8');

  try {
    const client = new FlowMusicClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const res = await client.generate({
      prompt: '轻快治愈的城市流行风格纯音乐，BPM 105',
      audio_files: [refAudio],
      image_files: [refImg],
      wait_for_completion: true,
      timeout_seconds: 15,
      download_dir: outDir,
    });

    assert.equal(res.completed, true);
    assert.equal(mock.state.uploadedFiles.length, 2);
    assert.equal(res.downloaded.length, 1);
    assert.match(res.downloaded[0].path, /\.mp3$/);
    const bytes = await fs.readFile(res.downloaded[0].path, 'utf8');
    assert.equal(bytes, 'mock-mp3-audio-bytes');

    const listed = await client.listTracks({ limit: 5 });
    assert.equal(listed.tracks.length, 1);
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FlowMusicClient falls back to Input.insertText + Enter when React textarea send stays disabled', async () => {
  const mock = await startMockFlowMusicServer({ mode: 'react_fallback' });
  try {
    const client = new FlowMusicClient({ cdpUrl: mock.cdpUrl, autoLaunch: false });
    const res = await client.generate({
      prompt: 'Ambient synthwave intro',
      wait_for_completion: true,
      timeout_seconds: 15,
    });
    assert.equal(res.completed, true);
    assert.deepEqual(mock.state.insertedTexts, ['Ambient synthwave intro']);
  } finally {
    await mock.close();
  }
});

test('FlowMusicClient auto-launches Chrome on demand and respects autoLaunch=false', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let mock = null;
  const client = new FlowMusicClient({
    cdpUrl: `http://127.0.0.1:${freePort}`,
    autoLaunch: true,
    launchChrome: async ({ port }) => {
      mock = await startMockFlowMusicServer({ port: Number(port) });
    },
  });
  try {
    const tracks = await client.listTracks();
    assert.equal(tracks.tracks.length, 0);
  } finally {
    await mock?.close();
  }

  const noAuto = new FlowMusicClient({ cdpUrl: 'http://127.0.0.1:59996', autoLaunch: false });
  await assert.rejects(() => noAuto.listTracks(), /禁用自动启动/);
});

test('flow-music-mcp stdio server handles initialize, tools/list, and tools/call end-to-end', async () => {
  const mock = await startMockFlowMusicServer();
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
    assert.equal(init.result.serverInfo.name, 'flow-music-mcp');

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await nextResponse();
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      ['flow_music_status', 'flow_music_generate', 'flow_music_list_tracks', 'flow_music_inspect_dom']
    );

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'flow_music_status', arguments: {} },
    });
    const statusRes = await nextResponse();
    const statusJson = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusJson.connected, true);
    assert.equal(statusJson.active_tab_state.state, 'ready');
  } finally {
    child.stdin.end();
    child.kill();
    await mock.close();
  }
});

test('FlowMusicClient falls back to Node fetch when in-page fetch fails (CORS)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-music-cors-test-'));
  let capturedUrl = null;
  let capturedHeaders = null;

  try {
    const client = new FlowMusicClient({
      cdpUrl: 'http://127.0.0.1:9222',
      autoLaunch: false,
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init?.headers || {};
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'audio/mp4' }),
          arrayBuffer: async () => Buffer.from('node-fallback-m4a-bytes'),
        };
      },
    });
    const fakeSession = {
      evaluate: async () => {
        throw new Error('Page evaluation error: TypeError: Failed to fetch');
      },
      send: async (method) => {
        if (method === 'Network.getCookies') {
          return { cookies: [{ name: 'session', value: 'abc123' }] };
        }
        return {};
      },
    };
    const downloaded = await client._downloadTracks(
      fakeSession,
      [
        {
          type: 'audio',
          url: 'https://storage.googleapis.com/producer-app-public/clips/f12892e1-a053-41a7-8daf-15742b24cb59.m4a',
        },
      ],
      tmpDir
    );
    assert.equal(downloaded.length, 1);
    assert.equal(
      capturedUrl,
      'https://storage.googleapis.com/producer-app-public/clips/f12892e1-a053-41a7-8daf-15742b24cb59.m4a'
    );
    assert.equal(capturedHeaders.cookie, 'session=abc123');
    assert.equal(downloaded[0].bytes, Buffer.from('node-fallback-m4a-bytes').length);
    assert.match(downloaded[0].path, /\.m4a$/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
