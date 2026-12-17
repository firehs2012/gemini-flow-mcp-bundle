# Gemini & Google Flow 本地 MCP 套件（跨平台迁移包）

本压缩包内含 3 个零外部依赖（无需 `npm install`）的本地 `stdio` MCP Server，通过本地回环调试端口（`http://127.0.0.1:9222`）共享同一个独立调试版 Chrome（Profile 目录：`~/.gemini-app-mcp-chrome`），支持 **macOS / Windows / Linux** 跨平台运行：

1. **`gemini-app`**（`gemini-app-mcp`）：连接 Google Gemini 网页版（`https://gemini.google.com`），支持对话问答、超长本地文件直传（`context_files`）、异步分段读取长回复（`wait_for_completion: false` + `gemini_app_read_last`）、指定专属 Gem 及原图下载。
2. **`flow-video`**（`flow-video-mcp`）：连接 Google Flow 创意工作室（`https://flow.google.com`），支持查询剩余 Flow 点数、项目管理、切换视频（Veo / Omni）/图片（Nano Banana）模式、画面比例下拉切换、两步素材抽屉参考图上传与同名锁脸参考图秒级复用、生成产物原图/视频下载。
3. **`flow-music`**（`flow-music-mcp`）：连接 Google Flow Music（`https://www.flowmusic.app`），支持附加参考音频/图片生成音乐并下载音轨。

---

## 一、新电脑前置要求

1. **Node.js >= 22.0.0**（套件使用 Node 22+ 内置原生 `WebSocket` 与 `fetch`，无需安装任何第三方 npm 包）：
   - 在终端执行 `node -v` 检查版本；若低于 `v22`，请前往 https://nodejs.org 下载最新 LTS 安装。
2. **Google Chrome 浏览器**（安装在系统默认位置即可自动识别）。
3. **Antigravity（反重力）客户端**。

---

## 二、30 秒安装步骤

### 第 1 步：解压到固定目录
将 `gemini-flow-mcp-bundle.zip` 解压到新电脑上一个**长期固定、不会随手删除的目录**，例如：
- **macOS**：`~/Applications/gemini-flow-mcp-bundle` 或 `~/Documents/gemini-flow-mcp-bundle`
- **Windows**：`D:\Tools\gemini-flow-mcp-bundle` 或 `C:\Users\<你的用户名>\gemini-flow-mcp-bundle`

> **注意**：MCP 注册后会直接引用该目录下的 `src/server.mjs`，解压安装后请不要随意移动文件夹位置（若移动了位置，重新运行一次安装脚本即可自动更新路径）。

### 第 2 步：一键写入 Antigravity 配置

任选以下一种方式执行安装脚本（脚本会自动备份原有的 `~/.gemini/config/mcp_config.json`，并无损合并 `gemini-app`、`flow-video`、`flow-music`，**不会覆盖**你新电脑上已有的其他 MCP）：

- **方式 A（命令行通用，推荐）**：
  打开终端（macOS Terminal 或 Windows PowerShell / CMD），进入解压目录执行：
  ```bash
  node install.mjs
  ```
- **方式 B（双击脚本）**：
  - **macOS**：双击 `双击安装到Antigravity(Mac).command`
    > 若 macOS 提示“无法打开，因为无法验证开发者”，可在终端执行一次：
    > `xattr -dr com.apple.quarantine "/你的解压路径/gemini-flow-mcp-bundle"`，或直接用方式 A 运行 `node install.mjs`。
  - **Windows**：双击 `双击安装到Antigravity(Win).bat`

- **方式 C（纯手动配置）**：
  如果你希望手动编辑配置文件，打开新电脑上的 `~/.gemini/config/mcp_config.json`（Windows 路径为 `C:\Users\<用户名>\.gemini\config\mcp_config.json`），合并以下结构（将路径替换为你实际解压的绝对路径，Windows 路径注意用正斜杠 `/` 或双反斜杠 `\\`）：
  ```json
  {
    "mcpServers": {
      "gemini-app": {
        "command": "node",
        "args": ["/你的实际路径/gemini-flow-mcp-bundle/gemini-app-mcp/src/server.mjs"],
        "env": {
          "GEMINI_CDP_URL": "http://127.0.0.1:9222",
          "GEMINI_AUTO_LAUNCH_CHROME": "true"
        }
      },
      "flow-video": {
        "command": "node",
        "args": ["/你的实际路径/gemini-flow-mcp-bundle/flow-video-mcp/src/server.mjs"],
        "env": {
          "FLOW_CDP_URL": "http://127.0.0.1:9222",
          "FLOW_AUTO_LAUNCH_CHROME": "true"
        }
      },
      "flow-music": {
        "command": "node",
        "args": ["/你的实际路径/gemini-flow-mcp-bundle/flow-music-mcp/src/server.mjs"],
        "env": {
          "FLOW_CDP_URL": "http://127.0.0.1:9222",
          "FLOW_AUTO_LAUNCH_CHROME": "true"
        }
      }
    }
  }
  ```

### 第 3 步：在 Antigravity 中加载并完成首次 Google 登录

1. **重启 Antigravity**（或在 Antigravity 界面右上角 `...` / Customizations → **MCP Servers** 中点击刷新），确认 `gemini-app`、`flow-video`、`flow-music` 三个服务状态为已启用。
2. **触发首次自动拉起 Chrome 与登录**：
   在 Antigravity 对话框中直接输入：
   > `调用 gemini_app_status 和 flow_video_status（auto_launch=true）检查状态`
3. 此时会自动弹出一个**独立 Profile 的专用 Chrome 窗口**（数据保存在 `~/.gemini-app-mcp-chrome`，与你日常使用的主 Chrome 互不干扰）：
   - 在这个弹出的专用 Chrome 里手动登录一次你的 Google 账号（拥有 Google One AI Pro / Ultra 权益的账号）；
   - 如果需要使用 `flow-music`，顺便在该窗口打开 `https://www.flowmusic.app/` 点一次 `Log in`；
   - **仅需首次登录一次**，后续关闭或重启电脑都会在 `~/.gemini-app-mcp-chrome` 中持久保留登录态。

---

## 三、常用指令速查

在 Antigravity 对话中可以直接自然语言驱动：

- **Gemini 网页版（`gemini-app`）**：
  - `用 gemini-app 把 ./docs/spec.md 作为 context_files 发给 Gemini 做深度审查，结果存到 ./review.md`
  - `用 gemini-app 生成一张赛博朋克风格海报并下载到 ./images`
- **Google Flow 视频/生图（`flow-video`）**：
  - `查询当前 Google Flow 剩余点数（include_credits=true）`
  - `在 Flow 中新建项目，用 Nano Banana 2.1（media_type="image", aspect_ratio="9:16"）生成角色定妆照并下载`
  - `在 Flow 项目中挂载 ./assets/character_master.png 作为 reference_files，生成一段 9:16 视频`
- **Google Flow Music（`flow-music`）**：
  - `用 flow-music 生成一段 30 秒温暖治愈系钢琴轻音乐并下载到 ./music`

---

## 四、常见问题与卸载

1. **Chrome 安装在非默认路径怎么办？**
   在 `~/.gemini/config/mcp_config.json` 对应服务的 `"env"` 中添加自定义 Chrome 可执行文件路径即可：
   - `"GEMINI_CHROME_BIN": "D:/CustomChrome/Application/chrome.exe"`
   - `"FLOW_CHROME_BIN": "D:/CustomChrome/Application/chrome.exe"`
2. **网络代理提示**：
   新电脑同样需要具备正常访问 `gemini.google.com` / `flow.google.com` 的网络环境（系统全局代理或 TUN 模式均可被专用 Chrome 自动继承）。
3. **如何卸载？**
   进入解压目录执行 `node uninstall.mjs`，即可自动从 `mcp_config.json` 中移除这 3 个 MCP 服务（保留其他配置）。
