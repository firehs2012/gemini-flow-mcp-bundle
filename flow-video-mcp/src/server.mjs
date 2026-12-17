#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { FlowVideoClient } from './flow-video-client.mjs';

const SUPPORTED_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

const TOOLS = [
  {
    name: 'flow_video_status',
    description:
      '检查本机 Chrome CDP 连接状态、已打开的 flow.google.com 标签页及登录态（只读，不消耗积分）。可选 include_credits=true 查询剩余 Flow 点数。',
    inputSchema: {
      type: 'object',
      properties: {
        auto_launch: {
          type: 'boolean',
          description: '若专用 Chrome 未启动，是否自动拉起（默认 false）。',
        },
        include_credits: {
          type: 'boolean',
          description: '是否打开账号面板读取剩余 Flow 点数与重置时间（默认 false）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'flow_video_list_projects',
    description: '列出 https://flow.google.com/ 首页中已有的创意项目列表及项目链接（只读，不消耗积分）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'flow_video_create_project',
    description: '在 Google Flow 首页点击“新建项目”并等待进入项目编辑器，返回新项目 URL（不消耗积分）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'flow_video_generate',
    description:
      '在指定（或当前）Google Flow 项目中设置模式/画幅/数量/模型、写入提示词并点击开始生成（会消耗 Flow 点数！）。支持 wait_for_completion=false 异步提交或 wait_for_completion=true 等待完成并下载到本地。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '视频或图片的生成提示词。',
        },
        project_url: {
          type: 'string',
          description: '可选，项目 URL（仅限 https://flow.google.com/...）。若当前标签页已在项目页可省略。',
        },
        media_type: {
          type: 'string',
          enum: ['video', 'image'],
          description: '可选，切换生成模式：video（视频）或 image（图片）。',
        },
        aspect_ratio: {
          type: 'string',
          enum: ['16:9', '4:3', '1:1', '3:4', '9:16'],
          description: '可选，画面比例。',
        },
        count: {
          type: 'number',
          description: '可选，每次生成数量（1-4）。',
        },
        model: {
          type: 'string',
          description: '可选，模型名称关键词（例如 Veo、Nano Banana 等）。',
        },
        reference_files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，要添加到提示框的本地参考图片路径列表。',
        },
        wait_for_completion: {
          type: 'boolean',
          description: '是否等待本次生成完成（默认 false，异步提交后立即返回；视频生成建议 false，再用 flow_video_list_media 检查/下载）。',
        },
        timeout_seconds: {
          type: 'number',
          description: 'wait_for_completion=true 时的最大等待秒数（默认 240，范围 15-600）。',
        },
        download_dir: {
          type: 'string',
          description: '可选，wait_for_completion=true 且生成完成后将新产物下载到该本地目录。',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'flow_video_list_media',
    description: '读取指定或当前 Google Flow 项目中已生成的视频/图片列表，并支持直接下载到本地目录。',
    inputSchema: {
      type: 'object',
      properties: {
        project_url: {
          type: 'string',
          description: '可选，项目 URL（仅限 https://flow.google.com/...）。',
        },
        download_dir: {
          type: 'string',
          description: '可选，将查到的媒体文件下载保存到指定本地目录。',
        },
        limit: {
          type: 'number',
          description: '最多返回/下载的媒体条数（默认 10，最大 50）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'flow_video_inspect_dom',
    description: '诊断当前 Google Flow 页面状态与命中的 DOM 选择器（只读，不返回整页 HTML 或截图）。',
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
  const client = new FlowVideoClient({ cdpUrl });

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
          serverInfo: { name: 'flow-video-mcp', version: '1.0.0' },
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
          if (toolName === 'flow_video_status') {
            payload = await client.getStatus(args);
          } else if (toolName === 'flow_video_list_projects') {
            payload = await client.listProjects();
          } else if (toolName === 'flow_video_create_project') {
            payload = await client.createProject();
          } else if (toolName === 'flow_video_generate') {
            payload = await client.generate(args);
          } else if (toolName === 'flow_video_list_media') {
            payload = await client.listMedia(args);
          } else if (toolName === 'flow_video_inspect_dom') {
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
      console.error('[flow-video-mcp] unhandled request error:', err);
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
