# flow-music-mcp

零外部依赖的本地 `stdio` MCP Server，复用本机共享调试版 Chrome（`http://127.0.0.1:9222`，`~/.gemini-app-mcp-chrome`）连接 **Google Flow Music（`https://www.flowmusic.app/`）**，支持按需自动拉起 Chrome、附加参考音频/图片、发送歌曲创作指令，以及将生成的音轨下载到本地目录。

## 提供工具

- `flow_music_status`：检查 CDP、页面状态与登录态（只读，不消耗积分）
- `flow_music_generate`：输入提示词（可选 `audio_files` / `image_files`）生成歌曲/音效并支持自动下载
- `flow_music_list_tracks`：列出会话中已生成的音轨并支持下载到 `download_dir`
- `flow_music_inspect_dom`：只读诊断页面控件选择器
