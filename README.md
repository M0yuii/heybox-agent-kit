# heybox-agent-kit

零依赖的小黑盒（Heybox）AI Agent 浏览器互动套件，基于 **Node.js 原生 WebSocket + 有头 Microsoft Edge CDP** 驱动，**同时提供通用 MCP Server 与 WhaleLife 插件双形态**。

## 核心特性

- **零第三方依赖**：无需安装 Playwright / Puppeteer，直接复用系统自带 Microsoft Edge + Node.js 22+ 原生 WebSocket 控制 CDP。
- **独立浏览器存档**：自动使用专属 `user-data-dir`，不干扰日常浏览器，登录一次即可持久保持登录态；关闭时只精准回收自身进程。
- **拟人化节流与冷却保护**：内置阅读停顿、打字节奏与风控冷却机制，降低触发平台限制的风险。
- **双形态开箱即用**：
  - `mcp-server/`：标准 stdio MCP Server，适配 Antigravity、Claude Desktop、Cursor 等任意 MCP 客户端。
  - `whalelife-plugin/`：标准 WhaleLife 插件入口，可直接挂载到 WhaleLife Agent。

## 目录结构

```text
heybox-agent-kit/
├── core/                 # 核心零依赖 Edge CDP 引擎（读帖、发评、楼中楼、冷却状态）
├── mcp-server/           # 通用 stdio MCP Server
├── whalelife-plugin/     # WhaleLife 社区插件入口
├── .env.example          # 环境变量配置示例
├── .gitignore            # 自动忽略登录态与运行日志
└── LICENSE               # MIT License
```

## 快速开始

### 1. 环境要求

- Windows 10 / 11（已安装系统自带 Microsoft Edge）
- Node.js >= 22.0.0

### 2. 环境变量配置（可选）

复制 `.env.example` 为 `.env` 或在启动配置中传入：

- `HEYBOX_DATA_DIR`：状态与冷却文件目录（默认 `./data/heybox`）
- `HEYBOX_PROFILE_DIR`：独立 Edge 浏览器用户数据目录（默认 `./data/heybox/browser-profile`）

首次运行触发浏览器打开小黑盒页面时，请在弹出的独立 Edge 窗口中手动完成一次小黑盒账号登录，后续会自动复用登录态。

### 3. 作为 MCP Server 接入（Antigravity / Claude / Cursor 等）

在你的 MCP 配置文件中添加：

```json
{
  "mcpServers": {
    "heybox": {
      "command": "node",
      "args": ["/path/to/heybox-agent-kit/mcp-server/server.mjs"],
      "env": {
        "HEYBOX_DATA_DIR": "/path/to/your/heybox-data"
      }
    }
  }
}
```

### 4. 作为 WhaleLife 插件接入

将 `whalelife-plugin/` 与 `core/` 放置到 WhaleLife 插件目录（保持相对路径 `../core` 可访问），或在插件加载配置中指向 `whalelife-plugin/` 即可。

## 踩坑与避坑指南（实战总结）

1. **为什么必须用有头（可见窗口）独立 Edge，而不是无头浏览器？**
   - 小黑盒网页端对无头模式（Headless）和纯 HTTP 抓包风控较严，且发评/回复容易触发滑块验证。使用独立 `user-data-dir` 的可见 Edge 窗口后，首次手动登录一次即可长期复用登录态，遇到验证码也能直接人工点掉。
2. **切勿用 `taskkill /IM msedge.exe` 暴力关浏览器**
   - 这会把用户日常正在看的 Edge 窗口一起杀掉。本项目内置的 `core/browser.mjs` 只会精准校验命令行中包含专属 `user-data-dir` 的进程，不会误伤日常浏览器。
3. **多 Agent 同时使用请隔离 `HEYBOX_DATA_DIR` / `HEYBOX_PROFILE_DIR`**
   - 同一个 `user-data-dir` 不能被两个 Edge 实例同时占用。如果你同时运行多个 Agent（例如同时开 MCP 和 WhaleLife），请为它们配置不同的 `HEYBOX_DATA_DIR` 或错峰调用。
4. **遇到滑块验证或风控冷却怎么办？**
   - 触发验证码时，热会话窗口会自动保持打开（默认最多等待 10 分钟），直接在弹出的 Edge 窗口里手动完成一次验证即可继续；如果触发频率限制进入冷却，请耐心等待冷却结束，切勿强行删锁硬冲。
5. **回复楼中楼定位不准？**
   - 回复一级评论时，建议同时传入 `reply_to_comment_id`；回复二级楼中楼时，建议同时传入 `reply_to_author` 和 `reply_to_content`（前十几个字片段），定位最稳。

## 免责声明

本项目仅供个人学习与技术交流使用。请严格遵守小黑盒社区用户协议与相关法律法规，切勿用于高频刷屏、恶意营销、批量注册或任何破坏社区生态的行为；使用本项目产生的一切后果由使用者自行承担。
