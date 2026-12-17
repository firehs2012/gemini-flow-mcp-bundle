#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const major = Number(String(process.versions.node || '0').split('.')[0]);

console.log('====================================================');
console.log('  Gemini & Google Flow MCP 套件 · 一键安装程序');
console.log('====================================================\n');

if (major < 22) {
  console.error(`[错误] 当前 Node.js 版本为 v${process.versions.node}，本套件需要 Node.js >= 22.0.0（依赖内置全局 WebSocket）。`);
  console.error('请先前往 https://nodejs.org 下载安装最新的 Node.js LTS（v22+）后重新运行本脚本。');
  process.exit(1);
}

function detectChrome() {
  if (process.platform === 'win32') {
    const list = [
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData\\Local'), 'Google\\Chrome\\Application\\chrome.exe'),
    ];
    return list.find((p) => fs.existsSync(p)) || null;
  }
  if (process.platform === 'darwin') {
    const list = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ];
    return list.find((p) => fs.existsSync(p)) || null;
  }
  const list = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return list.find((p) => fs.existsSync(p)) || null;
}

const servers = {
  'gemini-app': {
    entry: path.resolve(__dirname, 'gemini-app-mcp', 'src', 'server.mjs'),
    env: {
      GEMINI_CDP_URL: 'http://127.0.0.1:9222',
      GEMINI_AUTO_LAUNCH_CHROME: 'true',
    },
  },
  'flow-video': {
    entry: path.resolve(__dirname, 'flow-video-mcp', 'src', 'server.mjs'),
    env: {
      FLOW_CDP_URL: 'http://127.0.0.1:9222',
      FLOW_AUTO_LAUNCH_CHROME: 'true',
    },
  },
  'flow-music': {
    entry: path.resolve(__dirname, 'flow-music-mcp', 'src', 'server.mjs'),
    env: {
      FLOW_CDP_URL: 'http://127.0.0.1:9222',
      FLOW_AUTO_LAUNCH_CHROME: 'true',
    },
  },
};

for (const [name, cfg] of Object.entries(servers)) {
  if (!fs.existsSync(cfg.entry)) {
    console.error(`[错误] 未找到 ${name} 入口文件: ${cfg.entry}`);
    console.error('请确保已将压缩包完整解压到固定目录后再运行安装脚本（不要直接在压缩包预览窗口中双击运行）。');
    process.exit(1);
  }
}

const chromeBin = detectChrome();
const nodeCommand = process.argv.includes('--portable-node') ? 'node' : process.execPath;

console.log(`[环境检查] Node.js : v${process.versions.node} (${nodeCommand})`);
if (chromeBin) {
  console.log(`[环境检查] Chrome  : ${chromeBin}`);
} else {
  console.warn('[提示] 未在默认路径检测到 Google Chrome。若 Chrome 安装在自定义位置，可在 mcp_config.json 的 env 中补充 GEMINI_CHROME_BIN / FLOW_CHROME_BIN。');
}

const newEntries = {};
for (const [name, cfg] of Object.entries(servers)) {
  newEntries[name] = {
    command: nodeCommand,
    args: [cfg.entry],
    env: { ...cfg.env },
  };
}

// 1. 生成当前目录的参考配置副本，方便手动复制
const generatedPreviewPath = path.resolve(__dirname, 'mcp_config.generated.json');
fs.writeFileSync(
  generatedPreviewPath,
  JSON.stringify({ mcpServers: newEntries }, null, 2) + '\n',
  'utf8'
);

// 2. 自动合并写入 ~/.gemini/config/mcp_config.json
const configDir = path.join(os.homedir(), '.gemini', 'config');
const configPath = path.join(configDir, 'mcp_config.json');

fs.mkdirSync(configDir, { recursive: true });

let existingConfig = { mcpServers: {} };
if (fs.existsSync(configPath)) {
  const raw = fs.readFileSync(configPath, 'utf8').trim();
  if (raw) {
    try {
      existingConfig = JSON.parse(raw);
    } catch (err) {
      console.error(`[错误] 现有的 ${configPath} 不是合法的 JSON，为防止损坏未做覆盖: ${err.message}`);
      console.log(`你可以手动参考 ${generatedPreviewPath} 中的内容合并到 mcp_config.json。`);
      process.exit(1);
    }
  }
  const backupPath = `${configPath}.bak`;
  fs.copyFileSync(configPath, backupPath);
  console.log(`[备份完成] 已备份原配置至: ${backupPath}`);
}

if (!existingConfig || typeof existingConfig !== 'object') {
  existingConfig = {};
}
if (!existingConfig.mcpServers || typeof existingConfig.mcpServers !== 'object') {
  existingConfig.mcpServers = {};
}

for (const [name, entry] of Object.entries(newEntries)) {
  existingConfig.mcpServers[name] = entry;
}

fs.writeFileSync(configPath, JSON.stringify(existingConfig, null, 2) + '\n', 'utf8');

console.log(`\n[安装成功] 已将以下 3 个 MCP 服务写入 Antigravity 全局配置:`);
console.log(`  配置文件: ${configPath}`);
console.log(`  - gemini-app (${servers['gemini-app'].entry})`);
console.log(`  - flow-video (${servers['flow-video'].entry})`);
console.log(`  - flow-music (${servers['flow-music'].entry})`);
console.log('\n下一步操作:');
console.log('  1. 请勿移动或删除当前解压目录（MCP 运行时直接引用此目录下的源码）；');
console.log('  2. 打开或重启 Antigravity，在 MCP Servers 列表中确认 gemini-app / flow-video / flow-music 已启用；');
console.log('  3. 首次调用工具时会自动拉起独立调试版 Chrome（Profile 位于 ~/.gemini-app-mcp-chrome），在弹出的 Chrome 中登录一次 Google 账号即可长期复用。');
