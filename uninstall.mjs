#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const configPath = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const TARGET_KEYS = ['gemini-app', 'flow-video', 'flow-music'];

if (!fs.existsSync(configPath)) {
  console.log(`未找到配置文件: ${configPath}，无需卸载。`);
  process.exit(0);
}

const raw = fs.readFileSync(configPath, 'utf8');
const parsed = JSON.parse(raw);

let removed = [];
if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
  for (const key of TARGET_KEYS) {
    if (key in parsed.mcpServers) {
      delete parsed.mcpServers[key];
      removed.push(key);
    }
  }
}

if (removed.length === 0) {
  console.log('当前 mcp_config.json 中未包含 gemini-app / flow-video / flow-music。');
  process.exit(0);
}

fs.copyFileSync(configPath, `${configPath}.bak`);
fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
console.log(`已从 ${configPath} 移除: ${removed.join(', ')}（原文件已备份至 ${configPath}.bak）。`);
