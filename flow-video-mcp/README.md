# flow-video-mcp

零外部依赖的本地 `stdio` MCP Server，复用本机共享调试版 Chrome（`http://127.0.0.1:9222`，`~/.gemini-app-mcp-chrome`）连接 **Google Flow 视频/图像创意工作室（`https://flow.google.com/`）**，支持按需自动拉起 Chrome、查询剩余点数、管理项目、切换参数、批量/异步提交生成，以及用登录态直接把生成的视频/图片下载到本地目录。

## 提供工具

- `flow_video_status`：检查 CDP、页面状态与登录态（`include_credits: true` 可读取剩余 Google Flow 点数，不消耗积分）
- `flow_video_list_projects`：列出 Flow 首页项目列表
- `flow_video_create_project`：在 Flow 首页新建项目并进入编辑器
- `flow_video_generate`：设置 `media_type`（`video` / `image`）、`aspect_ratio`、`count`、`model`、参考图并点击开始生成
- `flow_video_list_media`：查看项目中已生成的视频/图片并可下载到 `download_dir`
- `flow_video_inspect_dom`：只读诊断页面控件选择器
