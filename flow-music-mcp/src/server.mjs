#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { FlowMusicClient } from './flow-music-client.mjs';

const SUPPORTED_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

const TOOLS = [
  {
    name: 'flow_music_status',
    description:
      '检查本机 Chrome CDP 连接状态、已打开的 flowmusic.app 标签页及登录态（只读，不消耗积分）。可选 include_credits=true 读取剩余音乐积分。',
    inputSchema: {
      type: 'object',
      properties: {
        auto_launch: {
          type: 'boolean',
          description: '若专用 Chrome 未启动，是否自动拉起（默认 false）。',
        },
        include_credits: {
          type: 'boolean',
          description: '是否打开左下角设置菜单读取当前剩余音乐积分（默认 false）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'flow_music_generate',
    description:
      '向 Google Flow Music (https://www.flowmusic.app/) 发送歌曲/音效创作指令（会消耗音乐积分！）。支持附加参考音频/图片、新建会话、等待生成并自动下载到本地目录。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '描述想要创作的歌曲、曲风、歌词或音效提示词。',
        },
        audio_files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，本地参考音频文件路径列表。',
        },
        image_files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，本地参考图片文件路径列表。',
        },
        new_session: {
          type: 'boolean',
          description: '是否新建音乐创作会话（默认 false，复用当前会话）。',
        },
        session_url: {
          type: 'string',
          description: '可选，指定会话 URL（仅限 https://www.flowmusic.app/...）。',
        },
        wait_for_completion: {
          type: 'boolean',
          description: '是否等待音乐生成完成（默认 true）。',
        },
        timeout_seconds: {
          type: 'number',
          description: '等待超时秒数（默认 180，范围 15-600）。',
        },
        download_dir: {
          type: 'string',
          description: '可选，生成完成后将新音轨下载保存到该本地目录。',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'flow_music_list_tracks',
    description: '读取当前或指定 Flow Music 会话中已生成的音轨列表，并支持下载到本地目录。',
    inputSchema: {
      type: 'object',
      properties: {
        session_url: {
          type: 'string',
          description: '可选，指定会话 URL。',
        },
        download_dir: {
          type: 'string',
          description: '可选，将音轨下载保存到指定本地目录。',
        },
        limit: {
          type: 'number',
          description: '最多返回/下载条数（默认 10，最大 50）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'flow_music_inspect_dom',
    description: '诊断当前 Flow Music 页面状态与命中的 DOM 选择器（只读，不返回整页 HTML 或截图）。',
    inputSchema: {
      type: 'object',
      properties: {
        tab_url: {
          type: 'string',
          description: '可选，按 URL 子串筛选标签页。',
        },
      },
      additionalProperties: false,
    },
  },
];

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

export function startServer({
  cdpUrl = process.env.FLOW_CDP_URL || process.env.GEMINI_CDP_URL || 'http://127.0.0.1:9222',
} = {}) {
  const client = new FlowMusicClient({ cdpUrl });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        const clientVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_VERSIONS.has(clientVersion) ? clientVersion : '2024-11-05';
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'flow-music-mcp', version: '1.0.0' },
        });
        return;
      }

      if (method === 'notifications/initialized') return;

      if (method === 'ping') {
        if (!isNotification) sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        sendResult(id, { tools: TOOLS });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments ?? {};
        try {
          let payload;
          if (toolName === 'flow_music_status') {
            payload = await client.getStatus(args);
          } else if (toolName === 'flow_music_generate') {
            payload = await client.generate(args);
          } else if (toolName === 'flow_music_list_tracks') {
            payload = await client.listTracks(args);
          } else if (toolName === 'flow_music_inspect_dom') {
            payload = await client.inspectDom(args);
          } else {
            sendResult(id, {
              content: [{ type: 'text', text: `未知工具: ${toolName}` }],
              isError: true,
            });
            return;
          }
          sendResult(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          });
        } catch (toolErr) {
          sendResult(id, {
            content: [{ type: 'text', text: toolErr?.message || String(toolErr) }],
            isError: true,
          });
        }
        return;
      }

      if (!isNotification) {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      console.error('[flow-music-mcp] unhandled request error:', err);
      if (!isNotification) {
        sendError(id, -32603, err?.message || 'Internal error');
      }
    }
  });

  rl.on('close', () => {
    process.exit(0);
  });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  startServer();
}
