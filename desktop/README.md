# AgentSec Desktop Workbench (`desktop/`)

跨平台 **Electron + React + TypeScript** 桌面工作台，统一管理本地与多台远端 `agentsec-daemon`、重组高信噪比 Markdown 对话流、支持 **多处划词批注 + 持久化草稿箱打包发回**、**Dive into Workers 深度下钻**，以及按需滑出的 **WebGL2 `xterm.js` 原生终端抽屉**。

---

## 核心特性

- **Electron 跨平台外壳 + Wayland 零白屏**：主进程自动注入 `--ozone-platform-hint=auto` 与 Wayland 装饰开关，macOS / Windows / Linux 三端 100% 渲染一致。
- **纯 JS `ssh2` 多服务器隧道池（`desktop/electron/sshTunnelManager.ts`）**：
  - 无需依赖系统 OpenSSH `ControlMaster`（原生兼容 Windows）。
  - 自动解析 `~/.ssh/config`（支持 `HostName`、`User`、`Port`、`IdentityFile`、多跳 `ProxyJump`、`Include` 与通配符继承）。
  - 自动探测远端 `~/.agentsec/daemon.json` 与 `daemon.token`（可选自动拉起 `agentsec daemon`），安全转发至本地随机回环端口 `127.0.0.1:<port>`。
  - 双拓扑并行：既可同时连接多台独立远端 Daemon，也清晰展示单主秘书通过 `ssh tmux -CC` 挂载的 `--host` 节点。
- **重组对话主视图 + 原生权限审批**：
  - 高可读 GFM Markdown 渲染、语法高亮代码块一键复制、可折叠 `tool_group` 工具步骤胶囊、可收起章节目录大纲。
  - `tui_state.prompt_dialog` 出现时在底部弹出原生 GUI 审批横幅（点击按钮即调 `POST /api/sessions/<name>/tui-action`）。
  - 按 `Cmd/Ctrl+J` 按需滑出或切换并排分屏 WebGL2 `xterm.js` 终端，关闭即立刻断开 `/ws/pty/<name>` 触发后端 `%output:off` 节能。
- **多处划词批注 + 持久化草稿箱（`desktop/src/review/`）**：
  - 在 **重组对话块、关联 `.md` 报告、实时 Git Diff 代码行** 上划词即浮出 `[+ 批注 (C)]` `[立即单问]` `[复制引用]`。
  - 三层抗漂移锚点 `CommentAnchor` + W3C `TextQuoteSelector`（支持上下文消歧、空白归一化与局部编辑模糊重锚定）。
  - 基于 Chromium 原生 **CSS Custom Highlights API（`CSS.highlights`）** 实现零 DOM 破坏高亮。
  - 草稿实时同步 `localStorage` 与 `/api/reviews/drafts/<target>`，支持一键切换 **`发回当前 Agent (direct)`** 或 **`带批注转交秘书统筹 (via_secretary)`**。
- **离线演示工作台（`MockServerAdapter`）**：无本地 Daemon 时开箱即用，完整演示多服聚合、权限审批、下钻与 Diff 划词批注全流程。

---

## 快速开始

### 1. 安装依赖

```bash
cd desktop
npm install
```

### 2. 开发启动

- **纯浏览器开发预览（内置离线 Demo 工作台）**：
  ```bash
  npm run dev
  ```
  浏览器访问 `http://localhost:5173`。

- **Electron 桌面端联调开发**：
  ```bash
  # 终端 1：启动 Vite Renderer
  npm run dev

  # 终端 2：编译主进程/Preload 并启动 Electron
  npm run dev:electron
  ```

### 3. 联调本地或远端 `agentsec-daemon`

1. 启动本地守护进程（默认监听 `127.0.0.1:17830`，令牌写入 `~/.agentsec/daemon.token`）：
   ```bash
   agentsec daemon start
   ```
2. 在桌面端最左侧 Server Rail 点击 **`+`**，选择：
   - **本机 Daemon**：自动探测 `~/.agentsec/daemon.json` 与 `daemon.token`。
   - **SSH 隧道（ssh2）**：点击顶部一键导入 `~/.ssh/config` 主机（含多跳 `ProxyJump`），保存后自动建立本地回环隧道并连接。
   - **Tailscale / HTTPS**：直接填写 URL 与 Bearer Token。
3. 随时可点击左下角 ✨ 按钮切回 **离线演示工作台**。

---

## 构建、校验与三端打包

```bash
# TypeScript 严格模式检查（Renderer + Electron 主进程/Preload）
npm run typecheck

# Vitest 自动化测试（SSH Config 解析、抗漂移重锚定、草稿箱、Store 与 UI 交互）
npm test

# 构建 Renderer (dist/) 与 Electron 主进程/Preload (out/electron/)
npm run build

# 打包三端安装包（输出至 desktop/release/）
npm run package:mac     # macOS (.dmg / .zip)
npm run package:win     # Windows (NSIS / Portable)
npm run package:linux   # Linux (AppImage / .deb)
```

---

## 快捷键速查

| 快捷键 | 功能 |
| --- | --- |
| `Cmd / Ctrl + K` | 打开全局模糊快速跳转面板（服务器 / 项目 / Worker / 命令） |
| `Cmd / Ctrl + J` | 打开 / 关闭按需 WebGL2 `xterm.js` 终端抽屉 |
| `Esc` | 在 Dive into Workers 下钻视图中逐级返回面包屑上一级（或关闭弹窗） |
| `j` / `k` + `Enter` | 左栏会话列表键盘上下导航与切换 |
| 划词后按 `C` | 快速打开当前选区的批注输入框 |
| `Cmd / Ctrl + Enter` | 在主输入框发送消息 / 在批注草稿箱一次性打包提交全部批注 |
| `Ctrl / Cmd + V` | 在主输入框或批注框中直接粘贴剪贴板截图上传 |

---

## 目录结构

```text
desktop/
├── electron/
│   ├── main.ts               # Electron 主进程（Wayland 开关、Origin 改写、IPC、系统通知）
│   ├── preload.ts            # 极薄 contextBridge DesktopBridge
│   ├── sshConfigParser.ts    # ~/.ssh/config 解析器（含通配符、Include、多跳 ProxyJump）
│   ├── sshTunnelManager.ts   # 纯 JS ssh2 隧道池与远端 daemon 自动探测
│   ├── serverStore.ts        # 服务器连接配置持久化与本机 Daemon 探测
│   └── types.ts              # 主进程 / 渲染进程共享 IPC 契约
├── src/
│   ├── api/                  # 统一 Daemon v1 HTTP/WS 客户端 + MockServerAdapter
│   ├── review/               # W3C TextQuoteSelector 抗漂移锚点 + CSS.highlights + 草稿箱 Store
│   ├── store/                # 全局工作台状态管理（多服、下钻栈、实时 WS 事件）
│   ├── components/           # BottomStatusBar、SessionSidebar、MainWorkspace、Diff/Report/Terminal、RightInspector
│   ├── styles/theme.css      # 深/浅双主题 Design Tokens 与 ::highlight(agentsec-review) 样式
│   └── types/protocol.ts     # Daemon v1 完整协议类型定义
├── scripts/build-electron.mjs# esbuild 主进程/Preload 构建脚本
└── tests/                    # Vitest 单元与集成测试套件
```
