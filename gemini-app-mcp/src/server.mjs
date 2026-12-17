#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { GeminiAppClient } from './gemini-client.mjs';

const SUPPORTED_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

const TOOLS = [
  {
    name: 'gemini_app_status',
    description:
      '检查本机 Chrome CDP 连接状态、已打开的 Gemini 标签页和登录态。遇到连接或登录问题时优先调用。',
    inputSchema: {
      type: 'object',
      properties: {
        auto_launch: {
          type: 'boolean',
          description: '若 Chrome 未启动，是否自动拉起专用调试版 Chrome（默认 false）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_app_ask',
    description:
      '通过本地 Chrome CDP 向已登录的 Gemini Web App 发送任务并取回纯文本/Markdown 结果（若专用 Chrome 未启动会自动按需拉起；消耗 Gemini App 订阅额度，零截图与零 DOM 开销）。支持用 context_files 直接把本地大文件注入提问，并用 save_to_file 把长回复直接落盘以节省主对话 Token。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '发送给 Gemini 的任务指令或问题。',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            '本地文本/代码文件路径列表。MCP 会在本机直接读取文件内容并拼入提问，避免主模型先读大文件浪费 Token。',
        },
        attach_files: {
          type: 'array',
          items: { type: 'string' },
          description: '通过 Gemini 网页上传框附加的本地文件（如图片、PDF 等）。',
        },
        new_chat: {
          type: 'boolean',
          description:
            '是否开启新对话（默认 true）；传 false 可复用当前打开的 Gemini 标签页继续追问。若指定了 conversation_url，则自动忽略此项并在目标对话中续写。',
        },
        conversation_url: {
          type: 'string',
          description:
            '可选，指定已有 Gemini 对话链接（如 https://gemini.google.com/app/xxx）并在该对话中精准续写，避免多任务串页；优先复用已打开该对话的标签页，未打开则自动导航过去。',
        },
        gem_url: {
          type: 'string',
          description: '可选，指定要调用的 Gem 链接（仅限 https://gemini.google.com/...，不可与 conversation_url 同时使用）。',
        },
        timeout_seconds: {
          type: 'number',
          description:
            '等待生成完成的超时秒数（默认 120，范围 10-150，留出余量避免触发宿主 3 分钟 MCP 超时；超长思考任务超时后可用 gemini_app_read_last 补取）。',
        },
        wait_for_completion: {
          type: 'boolean',
          description:
            '是否等待本次生成完成（默认 true）。处理超大文件、Deep Research 或预计超过 2 分钟的任务时建议设为 false，发送后立即返回对话链接，再用 gemini_app_read_last(wait_seconds: 120) 分段等待结果。',
        },
        include_thoughts: {
          type: 'boolean',
          description: '是否包含模型思考过程（默认 false，仅返回最终回答）。',
        },
        save_to_file: {
          type: 'string',
          description:
            '可选，将完整 Markdown 回复写入指定本地文件路径，仅向主模型返回文件路径与前 500 字摘要以大幅节省输出 Token。',
        },
        download_images_dir: {
          type: 'string',
          description:
            '可选，若 Gemini 回复包含生成图片，自动提取原图并保存到该目录路径（或单个 .png/.jpg/.webp 目标文件路径）。',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_app_read_last',
    description:
      '读取指定或当前 Gemini 标签页的最后一条模型回复（支持纯文本、纯图片或图文混合），支持 wait_seconds 分段等待以及 download_images_dir 自动保存生成图片。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_url: {
          type: 'string',
          description: '可选，指定要读取的 Gemini 对话链接。',
        },
        wait_seconds: {
          type: 'number',
          description: '可选，若当前仍在生成，最多继续等待的秒数（0-150，默认 0 立即读取）。',
        },
        include_thoughts: {
          type: 'boolean',
          description: '是否包含思考过程（默认 false）。',
        },
        save_to_file: {
          type: 'string',
          description: '可选，将文本结果写入本地文件并返回摘要。',
        },
        download_images_dir: {
          type: 'string',
          description:
            '可选，若最后一条回复包含生成图片，自动将原图保存到该目录路径（或单个 .png/.jpg/.webp 目标文件路径）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_app_download_images',
    description:
      '从指定或当前 Gemini 对话页的最后一条回复中提取所有生成的图片并直接保存到本地，返回文件路径、分辨率与字节大小。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_url: {
          type: 'string',
          description: '可选，指定要取图的 Gemini 对话链接；省略则读取当前打开的 Gemini 标签页。',
        },
        output_dir: {
          type: 'string',
          description:
            '保存目录路径（如 /abs/path/assets/concept）或单个图片文件路径（如 /abs/path/boss.png）。',
        },
        filename_prefix: {
          type: 'string',
          description: '可选，当 output_dir 为目录时的文件名前缀（默认 gemini_image）。',
        },
      },
      required: ['output_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'gemini_app_inspect_dom',
    description:
      '诊断当前 Gemini 网页状态及匹配的 DOM 选择器（不返回整页 HTML 或截图），用于排查页面改版或元素未命中。',
    inputSchema: {
      type: 'object',
      properties: {
        tab_url: {
          type: 'string',
          description: '可选，按 URL 子串筛选要检查的 Gemini 标签页。',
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
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

function formatImageSection(res) {
  const lines = [];
  if (Array.isArray(res.saved_images) && res.saved_images.length > 0) {
    lines.push(`已保存生成图片 (${res.saved_images.length} 张):`);
    for (const img of res.saved_images) {
      lines.push(
        `- ${img.path} (${img.width}x${img.height}, ${img.bytes} bytes, ${img.mime_type}, via ${img.method})`
      );
    }
  } else if (Array.isArray(res.images) && res.images.length > 0) {
    lines.push(`检测到 ${res.images.length} 张生成图片（尚未落盘）:`);
    for (const img of res.images) {
      lines.push(`- #${img.index + 1}: ${img.width}x${img.height}${img.alt ? ` (${img.alt})` : ''}`);
    }
    lines.push(
      '可调用 gemini_app_download_images(output_dir, conversation_url) 或传 download_images_dir 直接保存原图到本地。'
    );
  }
  if (Array.isArray(res.failed_images) && res.failed_images.length > 0) {
    lines.push(
      `部分图片提取失败 (${res.failed_images.length} 张): ${res.failed_images
        .map((f) => `#${f.index + 1} ${f.error}`)
        .join('; ')}`
    );
  }
  return lines.join('\n');
}

function formatAskOrReadText(res) {
  if (res.status === 'submitted') {
    return [
      `任务已提交，Gemini 正在后台生成（耗时: ${res.elapsed_ms}ms）。`,
      `对话链接: ${res.conversation_url || ''}`,
      '下一步请调用 gemini_app_read_last 并传入 conversation_url 与 wait_seconds: 120（可配合 save_to_file / download_images_dir）等待并取回完整结果。',
    ].join('\n');
  }
  if (res.status === 'still_generating') {
    return [
      `Gemini 仍在生成中（当前已生成字数: ${res.char_count}${res.image_count ? ` | 图片: ${res.image_count} 张` : ''}${res.elapsed_ms ? ` | 已等待: ${res.elapsed_ms}ms` : ''}）。`,
      `对话链接: ${res.conversation_url || ''}`,
      '尚未完成，请继续调用 gemini_app_read_last(conversation_url, wait_seconds: 120) 接续等待；完成前不会写入 save_to_file。',
      res.preview ? `\n--- 当前片段预览 ---\n${res.preview}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const imageSection = formatImageSection(res);
  if (res.saved_to) {
    return [
      `已保存完整回复到: ${res.saved_to}`,
      `字数: ${res.char_count}${res.elapsed_ms ? ` | 耗时: ${res.elapsed_ms}ms` : ''}${res.timed_out_partial ? ' | 状态: 超时截断' : ''}`,
      `对话链接: ${res.conversation_url || ''}`,
      imageSection ? `\n${imageSection}` : '',
      '',
      '--- 摘要预览 (前 500 字) ---',
      res.preview || '',
    ]
      .filter((part, idx) => part !== '' || idx === 4)
      .join('\n');
  }
  const meta = [
    `字数: ${res.char_count}`,
    Array.isArray(res.images) && res.images.length > 0 ? `图片: ${res.images.length} 张` : null,
    res.elapsed_ms ? `耗时: ${res.elapsed_ms}ms` : null,
    res.timed_out_partial ? '注意: 已达超时上限，以下为当前已生成部分' : null,
    res.conversation_url ? `对话链接: ${res.conversation_url}` : null,
  ]
    .filter(Boolean)
    .join(' | ');
  const bodyParts = [res.text || '', imageSection].filter(Boolean);
  return `${bodyParts.join('\n\n')}\n\n---\n${meta}`;
}

export function startServer({ cdpUrl = process.env.GEMINI_CDP_URL || 'http://127.0.0.1:9222' } = {}) {
  const client = new GeminiAppClient({ cdpUrl });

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
        const protocolVersion = SUPPORTED_VERSIONS.has(clientVersion)
          ? clientVersion
          : '2024-11-05';
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'gemini-app-mcp',
            version: '1.0.0',
          },
        });
        return;
      }

      if (method === 'notifications/initialized') {
        return;
      }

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
          let text;
          if (toolName === 'gemini_app_status') {
            const status = await client.getStatus(args);
            text = JSON.stringify(status, null, 2);
          } else if (toolName === 'gemini_app_ask') {
            const res = await client.ask(args);
            text = formatAskOrReadText(res);
          } else if (toolName === 'gemini_app_read_last') {
            const res = await client.readLastResponse(args);
            text = formatAskOrReadText(res);
          } else if (toolName === 'gemini_app_download_images') {
            const res = await client.downloadImages(args);
            text = JSON.stringify(res, null, 2);
          } else if (toolName === 'gemini_app_inspect_dom') {
            const diag = await client.inspectDom(args);
            text = JSON.stringify(diag, null, 2);
          } else {
            sendResult(id, {
              content: [{ type: 'text', text: `未知工具: ${toolName}` }],
              isError: true,
            });
            return;
          }
          sendResult(id, {
            content: [{ type: 'text', text }],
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
      console.error('[gemini-app-mcp] unhandled request error:', err);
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
