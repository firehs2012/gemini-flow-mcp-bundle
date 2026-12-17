# gemini-app-mcp

零外部依赖的本地 `stdio` MCP Server，通过本机回环调试端口（`http://127.0.0.1:9222`）连接你本地已登录 Google 账号的 Chrome Gemini 网页版（`https://gemini.google.com`），让 Antigravity 用单次纯文本工具调用直接驱使 Gemini App 干活，**不截屏、不传整页 DOM、完全保留 Gemini App 独立订阅额度（Google AI Pro/Ultra、Gems 等）**。

---

## 一、快速上手

### 1. 注册到 Antigravity 全局配置

将下面配置合并写入 `~/.gemini/config/mcp_config.json`（完整示例见 [mcp_config.example.json](./mcp_config.example.json)）：

```json
{
  "mcpServers": {
    "gemini-app": {
      "command": "node",
      "args": [
        "/Users/firehs/Desktop/黄盛/google one/审查项目/gemini-app-mcp/src/server.mjs"
      ],
      "env": {
        "GEMINI_CDP_URL": "http://127.0.0.1:9222",
        "GEMINI_AUTO_LAUNCH_CHROME": "true"
      }
    }
  }
}
```

### 2. 按需自动启动专用 Chrome（无需提前手动挂着）

- 默认开启 `GEMINI_AUTO_LAUNCH_CHROME="true"`：只要调用 `gemini_app_ask`、`gemini_app_read_last`、`gemini_app_inspect_dom`（或带 `auto_launch: true` 的 `gemini_app_status`），如果检测到 `127.0.0.1:9222` 未启动，MCP 会**自动拉起独立 Profile（`~/.gemini-app-mcp-chrome`）的专用 Chrome** 并等待就绪。
- **首次使用**需要手动在弹出的专用 Chrome 窗口登录一次你的 Google 账号，之后重启会自动保留登录态。
- 如果你想禁用自动启动（改为仅手动启动），在 `env` 里把 `"GEMINI_AUTO_LAUNCH_CHROME"` 设为 `"false"`，需要时手动运行：
  ```bash
  bash "/Users/firehs/Desktop/黄盛/google one/审查项目/gemini-app-mcp/scripts/start-gemini-chrome.sh"
  ```

### 3. 在 Antigravity 中重新加载 MCP

打开 Antigravity 左侧边栏 **Skills & Customizations > MCP Servers**，刷新或启用 `gemini-app`，确认能看到以下 5 个工具：

- `gemini_app_status`：检查 CDP 连接、已打开的 Gemini 标签页及登录态（可传 `auto_launch: true` 触发启动）
- `gemini_app_ask`：发送任务并取回文本/Markdown 或生成图片（传 `download_images_dir` 可自动保存原图）
- `gemini_app_read_last`：读取当前或指定 Gemini 标签页的最后一条回复（支持纯文本、纯图片或图文混合；支持 `wait_seconds` 分段续等与 `download_images_dir` 落盘）
- `gemini_app_download_images`：直接从当前或指定 Gemini 对话页提取最新回复中的所有生成图片并落盘（支持传目录或单个 `.png/.jpg/.webp` 文件路径）
- `gemini_app_inspect_dom`：诊断当前页面状态与命中的 DOM 选择器

---

## 二、最省 Token 与长任务防超时用法

1. **大文件输入用 `context_files`**：把本地文件路径数组传给 `gemini_app_ask` 的 `context_files`，MCP 会在本机直接读取文件并拼接给 Gemini，**主模型不需要先把大文件读进自己的上下文**（单次内联上限 100 万字符，超出建议拆分或改用 `attach_files`）。
2. **长回复输出用 `save_to_file`**：传一个本地输出路径给 `save_to_file`，MCP 会把完整 Markdown 写入磁盘，只返回文件路径、字数和前 500 字摘要给主模型。
3. **超大文件 / Deep Research / 超过 2 分钟的长任务（推荐两段式异步用法）**：
   - 第 1 步：调用 `gemini_app_ask({ prompt, context_files, wait_for_completion: false })`，提交后立即返回 `conversation_url`，不占用等待时间；
   - 第 2 步：调用 `gemini_app_read_last({ conversation_url, wait_seconds: 120, save_to_file })` 分段等待生成完成（若仍返回 `still_generating`，再次调用 `gemini_app_read_last` 接续等待即可，彻底避免撞上宿主 3 分钟硬超时）。
4. **指定专属 Gem**：传入 `gem_url: "https://gemini.google.com/gem/..."` 可直接复用你在网页端配置好的 Gem。
5. **连续追问与定向续写**：
   - 传 `new_chat: false` 可复用当前打开的 Gemini 标签页继续追问；
   - 传 `conversation_url: "https://gemini.google.com/app/xxx"` 可**精准回到指定既有对话继续追问**（即使同时开着多个 Antigravity 会话也不会串页）。

---

## 三、常见问题排查

- **提示无法连接 CDP**：确认未被系统权限弹窗拦截；若设置了 `GEMINI_AUTO_LAUNCH_CHROME="false"`，请手动运行 `scripts/start-gemini-chrome.sh`。
- **提示未登录或出现人机验证**：脚本检测到登录页或验证码时会立即安全中止；请切到该 Chrome 窗口手动完成登录或验证后重试。
- **Gemini 网页改版导致找不到输入框或发送按钮**：调用 `gemini_app_inspect_dom` 查看各选择器的命中情况，然后集中更新 `src/gemini-dom.mjs` 中的 `SELECTORS` 即可。
