import type {
  AttachmentUploadRequest,
  CreateReminderRequest,
  DaemonState,
  FileContentResponse,
  ReminderItem,
  ReviewDraft,
  ReviewSubmitPayload,
  ServerInfo,
  ServerProfile,
  SessionInspector,
  SessionTurnsResponse,
  SpawnSessionRequest,
  Turn,
  UploadedAttachment,
  WorkerControlAction,
  WsEventMessage,
} from '../types/protocol';
import type { DaemonClient, PtyStreamHandle } from './client';

export const DEMO_SERVER_PROFILES: ServerProfile[] = [
  {
    id: 'demo-syd',
    name: 'syd (主秘书 · GPU)',
    kind: 'demo',
    color: '#3b82f6',
    autoConnect: true,
  },
  {
    id: 'demo-local',
    name: 'macbook-pro (Local)',
    kind: 'demo',
    color: '#22c55e',
    autoConnect: true,
  },
];

interface MockDataset {
  state: DaemonState;
  turnsBySession: Record<string, SessionTurnsResponse>;
  inspectorsBySession: Record<string, SessionInspector>;
  filesByPath: Record<string, string>;
}

function buildSydDataset(): MockDataset {
  const now = new Date().toISOString();
  const reportArchPath = '/home/dev/github/claudesec/docs/desktop-architecture-review.md';
  const reportAuditPath = '/home/dev/github/claudesec/docs/ssh-tunnel-security-audit.md';

  const state: DaemonState = {
    server: {
      server_id: 'demo-syd',
      hostname: 'syd-gpu-01.internal',
      platform: 'linux',
      version: '2.0.0-v1',
      home: '/home/dev/.agentsec',
      ssh_host_label: 'syd',
      uptime_sec: 182400,
      remote_hosts: [
        {
          host: 'tokyo-build-02',
          label: 'tokyo-build-02 (--host)',
          connected: true,
          via: 'tmux-cc',
          worker_count: 1,
        },
      ],
    },
    remote_hosts: [
      {
        host: 'tokyo-build-02',
        label: 'tokyo-build-02 (--host)',
        connected: true,
        via: 'tmux-cc',
        worker_count: 1,
      },
    ],
    sessions: [
      {
        name: 'secretary',
        role: 'secretary',
        engine: 'agy',
        model: 'Gemini 2.5 Pro',
        status: 'needs_attention',
        dir: '/home/dev/github/claudesec',
        repo_root: '/home/dev/github/claudesec',
        repo_name: 'agentsec',
        branch: 'main',
        has_pty: true,
        pending_dialog: false,
        unread_count: 2,
        last_activity_at: now,
        summary: '3 条并行战线开发中，2 项架构拍板待确认',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec"',
      },
      {
        name: 'as-tmux-core',
        role: 'worker',
        engine: 'claude',
        model: 'claude-sonnet-4-5',
        status: 'needs_attention',
        dir: '/home/dev/github/claudesec-wt-tmux-core',
        repo_root: '/home/dev/github/claudesec',
        repo_name: 'agentsec',
        branch: 'feat/desktop-tmux-core',
        worktree_name: 'wt-tmux-core',
        delegated_by: 'secretary',
        children: ['as-tmux-cc-parser'],
        has_pty: true,
        pending_dialog: true,
        last_activity_at: now,
        summary: '等待授权执行 pytest 验证 tmux -CC 控制模式重连测试',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec:as-tmux-core"',
      },
      {
        name: 'as-tmux-cc-parser',
        role: 'worker',
        engine: 'codex',
        model: 'o3-mini',
        status: 'running',
        dir: '/home/dev/github/claudesec-wt-tmux-core',
        repo_root: '/home/dev/github/claudesec',
        repo_name: 'agentsec',
        branch: 'feat/desktop-tmux-core',
        worktree_name: 'wt-tmux-core',
        delegated_by: 'as-tmux-core',
        has_pty: true,
        last_activity_at: now,
        summary: '解析 %output / %layout-change 增量事件帧',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec:as-tmux-cc-parser"',
      },
      {
        name: 'as-stream-review',
        role: 'worker',
        engine: 'claude',
        model: 'claude-opus-4-1',
        status: 'discussing',
        dir: '/home/dev/github/claudesec-wt-stream-review',
        repo_root: '/home/dev/github/claudesec',
        repo_name: 'agentsec',
        branch: 'feat/desktop-stream-review',
        worktree_name: 'wt-stream-review',
        discuss: true,
        delegated_by: 'secretary',
        has_pty: true,
        last_activity_at: now,
        summary: '已完成 /api/reviews/submit 持久化接口与锚点序列化',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec:as-stream-review"',
      },
      {
        name: 'gpu-bench-runner',
        role: 'worker',
        engine: 'claude',
        model: 'claude-sonnet-4-5',
        status: 'running',
        dir: '/srv/work/inference-engine',
        repo_root: '/srv/work/inference-engine',
        repo_name: 'inference-engine',
        branch: 'perf/fp8-kv-cache',
        host: 'tokyo-build-02',
        delegated_by: 'secretary',
        has_pty: true,
        last_activity_at: now,
        summary: '远程 --host 节点运行 FP8 KV-Cache 吞吐压测',
        ssh_attach_cmd: 'ssh -t tokyo-build-02 "tmux attach -t agentsec:gpu-bench-runner"',
      },
      {
        name: 'docs-cleanup',
        role: 'worker',
        engine: 'claude',
        model: 'claude-haiku-3-5',
        status: 'shelved',
        dir: '/home/dev/github/claudesec',
        repo_root: '/home/dev/github/claudesec',
        repo_name: 'agentsec',
        branch: 'chore/docs-toc',
        delegated_by: 'secretary',
        has_pty: false,
        last_activity_at: now,
        summary: '已搁置：等桌面端 PR 合并后统一更新 README 截图',
      },
    ],
    decisions: [
      {
        id: 'q-14',
        number: 14,
        status: 'pending',
        section: '待答',
        worker: 'as-stream-review',
        question: '批注草稿在 Daemon 重启后的保留周期是否设为 14 天自动归档？',
        details: [
          '当前草稿保存在 ~/.agentsec/review_drafts/<target>.json，占用空间极小（<50KB/会话）。',
          'A. 14 天后自动归档到 archive/（推荐）',
          'B. 永久保留，仅手动清空或提交后移除',
        ],
        options: [
          {
            label: 'A',
            description: '14 天后自动归档到 archive/（推荐）',
            recommended: true,
          },
          {
            label: 'B',
            description: '永久保留，仅手动清空或提交后移除',
          },
        ],
      },
      {
        id: 'q-15',
        number: 15,
        status: 'pending',
        section: '待答',
        worker: 'as-tmux-core',
        question: '远端 --host 节点断线重连失败超过 3 次时，是否自动降级为只读快照？',
        details: [
          'A. 保留只读快照并弹出顶部重连横幅（推荐）',
          'B. 直接标记 offline 并隐藏历史输出',
        ],
        options: [
          {
            label: 'A',
            description: '保留只读快照并弹出顶部重连横幅（推荐）',
            recommended: true,
          },
          {
            label: 'B',
            description: '直接标记 offline 并隐藏历史输出',
          },
        ],
      },
    ],
    todos: [
      {
        id: 't-8',
        number: 8,
        text: '复核 Electron 桌面端 PR #37 并合并前测试 Wayland 渲染',
        url: 'https://github.com/wrfly/agentsec/pulls',
        status: 'open',
        from_worker: 'secretary',
      },
      {
        id: 't-9',
        number: 9,
        text: '在 macOS 上测试 ~/.ssh/config 多跳 ProxyJump 隧道连通性',
        status: 'open',
        from_worker: 'as-tmux-core',
      },
    ],
    reminders: [
      {
        id: 'r147',
        when: new Date(Date.now() + 45 * 60_000).toISOString(),
        target: 'secretary',
        text: '汇总三条战线 PR 状态并生成今日进展简报',
        every: '1d',
      },
      {
        id: 'r148',
        when: new Date(Date.now() + 3 * 3600_000).toISOString(),
        target: 'as-tmux-core',
        text: '检查 tmux -CC 断线重连压测结果并确认是否合入',
      },
    ],
    cost: {
      today_usd: 4.82,
      daily_budget_usd: 15.0,
      agy_5h_used_pct: 38,
      agy_5h_reset_at: '2h 14m',
      agy_7d_used_pct: 24,
      agy_7d_reset_at: '4d 11h',
    },
    updated_at: now,
  };

  const turnsBySession: Record<string, SessionTurnsResponse> = {
    secretary: {
      session: 'secretary',
      engine: 'agy',
      tui_state: {
        status: 'idle',
        stream_tokens: 1420,
        has_user_draft: false,
      },
      turns: [
        {
          turn_id: 'sec-t1',
          role: 'user',
          timestamp: '14:02:11',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              raw_markdown:
                '同步一下 AgentSec 桌面端三条并行战线的进度，特别是 SSH 隧道池与多处划词批注的联调状态。',
            },
          ],
        },
        {
          turn_id: 'sec-t2',
          role: 'assistant',
          timestamp: '14:02:38',
          author: 'secretary',
          blocks: [
            {
              block_index: 0,
              type: 'tool_group',
              raw_markdown: '',
              tool_calls: [
                {
                  name: 'agentsec status',
                  summary: 'Inspect 5 workers across syd & tokyo-build-02',
                  status: 'done',
                  duration_ms: 142,
                },
                {
                  name: 'read_file',
                  summary: 'docs/desktop-architecture-review.md (184 lines)',
                  status: 'done',
                  duration_ms: 28,
                },
              ],
            },
            {
              block_index: 1,
              type: 'markdown',
              section_heading: '并行战线总览',
              raw_markdown: `## 并行战线总览

三条正交战线均在独立 git worktree 推进，文件边界零冲突：

| 战线 | 分支 | 当前状态 | 关键阻塞 / 需确认 |
| --- | --- | --- | --- |
| 战线 A（tmux-CC） | \`feat/desktop-tmux-core\` | 等待权限审批 | \`pytest\` 运行 \`tmux -CC\` 断线测试需点批准 |
| 战线 B（流式与批注后端） | \`feat/desktop-stream-review\` | 讨论中 | 批注草稿 14 天归档策略（见右侧决策 #14） |
| 战线 C（Electron 工作台） | \`feat/desktop-electron-app\` | 运行中 | 已就绪离线演练工作台与 CSS Highlights 引擎 |`,
            },
            {
              block_index: 2,
              type: 'markdown',
              section_heading: '核心架构建议',
              raw_markdown: `## 核心架构建议

你可以直接在下方任意文字上 **鼠标划词** 体验多处批注草稿箱：

1. **零 DOM 破坏高亮**：基于 Chromium 原生 \`CSS.highlights\` API，批注跨行代码块时不会打断语法高亮或复制体验。
2. **双路由发送**：攒齐多条批注后，默认直接发回原 Agent 执行修改；也可以一键切为「**带批注转交秘书统筹**」，由我拆解并派发给最合适的 Worker。
3. **SSH 隧道池**：主进程内置纯 JS \`ssh2\`，自动读取 \`~/.ssh/config\` 的 \`ProxyJump\` 跳板链路，Windows / macOS / Linux 行为完全一致。`,
            },
            {
              block_index: 3,
              type: 'code',
              section_heading: 'API 契约样例',
              language: 'typescript',
              raw_markdown: `// 批量提交多处划词批注的标准 v1 Payload
const payload: ReviewSubmitPayload = {
  target_session: 'as-stream-review',
  route_mode: 'direct', // 或 'via_secretary'
  summary_note: '优先修第 1、3 条并发边界，第 2 条可顺手补单测',
  items: drafts.map(({ id, anchor, comment }) => ({ id, anchor, comment })),
};`,
            },
          ],
        },
      ],
    },
    'as-tmux-core': {
      session: 'as-tmux-core',
      engine: 'claude',
      tui_state: {
        status: 'waiting_permission',
        spinner_text: '等待工具执行权限确认',
        active_tool: 'Bash',
        stream_tokens: 3890,
        prompt_dialog: {
          kind: 'permission',
          title: '允许执行测试命令？',
          command_or_detail:
            'pytest tests/test_tmux_cc_bridge.py -k "reconnect or output_toggle" -v',
          options: [
            { label: '批准 (1)', keys: ['1'], style: 'primary' },
            { label: '始终允许 pytest (2)', keys: ['2'], style: 'secondary' },
            { label: '拒绝 (Esc)', keys: ['Escape'], style: 'danger' },
          ],
        },
      },
      turns: [
        {
          turn_id: 'tmux-t1',
          role: 'assistant',
          timestamp: '14:06:04',
          author: 'as-tmux-core',
          blocks: [
            {
              block_index: 0,
              type: 'tool_group',
              raw_markdown: '',
              tool_calls: [
                {
                  name: 'edit_file',
                  summary: 'core/tmux_cc.py (+94/-18) — add %output:off throttling',
                  status: 'done',
                  duration_ms: 86,
                },
                {
                  name: 'delegate',
                  summary: 'Spawned sub-worker as-tmux-cc-parser for incremental frame tests',
                  status: 'done',
                  duration_ms: 410,
                },
              ],
            },
            {
              block_index: 1,
              type: 'markdown',
              section_heading: '按需 PTY 输出开关已就绪',
              raw_markdown: `## 按需 PTY 输出开关已就绪

已在控制模式桥接层实现 \`pause-after\` 与 \`%output:off\` 自动切换：

- 当桌面端关闭 \`xterm.js\` 终端抽屉并断开 \`/ws/pty/<name>\` 时，后端在 **150ms 内** 自动下发 \`refresh-client -f pause-after=1\`，将远端空闲带宽降至接近 0 KB/s。
- 当再次按下 \`Cmd/Ctrl+J\` 打开抽屉时，立即回放最近 200 行环形缓冲快照并恢复实时流。

下一步需要运行 \`pytest\` 回归套件验证断线重连场景，请在下方权限横幅点击 **批准**。`,
            },
          ],
        },
      ],
    },
    'as-tmux-cc-parser': {
      session: 'as-tmux-cc-parser',
      engine: 'codex',
      tui_state: {
        status: 'thinking',
        spinner_text: 'Analyzing octal escape sequences in %output frames...',
        active_tool: 'pytest',
        stream_tokens: 920,
      },
      turns: [
        {
          turn_id: 'sub-t1',
          role: 'assistant',
          timestamp: '14:08:20',
          author: 'as-tmux-cc-parser',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: 'Octal 解码器边界修复',
              raw_markdown: `## Octal 解码器边界修复

已修复多字节 UTF-8 字符被 \`tmux -CC\` 拆分为连续八进制转义（例如 \`\\344\\270\\255\`）跨帧到达时的乱码问题，使用增量 \`codecs.getincrementaldecoder("utf-8")\` 缓冲不完整字节序列。`,
            },
          ],
        },
      ],
    },
    'as-stream-review': {
      session: 'as-stream-review',
      engine: 'claude',
      tui_state: {
        status: 'idle',
        stream_tokens: 2150,
      },
      turns: [
        {
          turn_id: 'rev-t1',
          role: 'assistant',
          timestamp: '13:55:10',
          author: 'as-stream-review',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: 'Review Drafts & Submit API 实现完成',
              raw_markdown: `## Review Drafts & Submit API 实现完成

已完成批注草稿箱的读写与打包提交后端接口：

- \`GET /api/reviews/drafts?target=<session>\`：返回当前草稿箱完整列表与总体备注。
- \`PUT /api/reviews/drafts/<target>\`：采用临时文件 + \`os.replace\` 原子写入，防止多端覆盖损坏。
- \`POST /api/reviews/submit\`：支持 \`route_mode: "direct"\`（直发原 Agent）与 \`route_mode: "via_secretary"\`（附带来源会话、锚点引用上下文转交秘书统筹）。

你可以切换到顶部 **「实时 Git Diff」** 或 **「报告阅读 (.md)」** 标签页，直接对代码行和设计文档划词批注测试！`,
            },
          ],
        },
      ],
    },
    'gpu-bench-runner': {
      session: 'gpu-bench-runner',
      engine: 'claude',
      tui_state: {
        status: 'tool',
        active_tool: 'nvidia-smi / bench_fp8.py',
        spinner_text: 'Running batch_size=64 latency sweep on tokyo-build-02',
        stream_tokens: 610,
      },
      turns: [
        {
          turn_id: 'gpu-t1',
          role: 'assistant',
          timestamp: '14:04:00',
          author: 'gpu-bench-runner',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: 'FP8 KV-Cache 吞吐初测（tokyo-build-02）',
              raw_markdown: `## FP8 KV-Cache 吞吐初测（tokyo-build-02）

经由主秘书 \`--host tokyo-build-02\` 挂载节点实时回传：

- \`bf16\` baseline: **1,840 tok/s** (p99 TTFT 118ms)
- \`fp8_e4m3\` kv-cache: **2,715 tok/s** (+47.5%, p99 TTFT 94ms)`,
            },
          ],
        },
      ],
    },
  };

  const inspectorsBySession: Record<string, SessionInspector> = {
    secretary: {
      session: 'secretary',
      worker_meta: {
        name: 'secretary',
        role: 'secretary',
        engine: 'agy',
        model: 'Gemini 2.5 Pro',
        dir: '/home/dev/github/claudesec',
        branch: 'main',
        status: 'needs_attention',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec"',
      },
      steps: [
        { index: 1, title: '拆分 3 条零冲突并行战线', status: 'done' },
        { index: 2, title: '跟踪各战线测试与 PR 状态', status: 'in_progress' },
        { index: 3, title: '触发独立复审 Worker 联调验收', status: 'pending' },
      ],
      children: [
        { name: 'as-tmux-core', status: 'needs_attention', engine: 'claude', summary: '等待批准 pytest 命令' },
        { name: 'as-stream-review', status: 'discussing', engine: 'claude', summary: '批注后端 API 就绪' },
        { name: 'gpu-bench-runner', status: 'running', engine: 'claude', host: 'tokyo-build-02', summary: 'FP8 压测进行中' },
      ],
      git_diff: {
        repo_dir: '/home/dev/github/claudesec',
        branch: 'main',
        files: [
          {
            path: 'core/review_api.py',
            status: 'added',
            additions: 24,
            deletions: 3,
            patch: `@@ -1,6 +1,27 @@
-def format_review_bundle(items):
-    return "\\n".join(i["comment"] for i in items)
+def format_review_bundle(payload: dict) -> str:
+    """Render anchored multi-point review comments into a structured prompt."""
+    target = payload["target_session"]
+    mode = payload.get("route_mode", "direct")
+    lines = [f"## 批注汇总（目标：{target}，路由：{mode}）"]
+    if payload.get("summary_note"):
+        lines.append(f"总体说明：{payload['summary_note']}")
+    for idx, item in enumerate(payload.get("items", []), start=1):
+        anchor = item.get("anchor", {})
+        quote = anchor.get("quote", {}).get("exact", "")
+        loc = anchor.get("file_path") or anchor.get("section_heading") or anchor.get("turn_id")
+        lines.append(f"\\n{idx}. [{loc}] 引用：「{quote}」\\n   意见：{item['comment']}")
+    return "\\n".join(lines)`,
          },
          {
            path: 'core/tmux_cc.py',
            status: 'modified',
            additions: 11,
            deletions: 4,
            patch: `@@ -112,8 +112,15 @@ class TmuxControlClient:
-    def detach_viewer(self, session_name: str) -> None:
-        self._viewers.pop(session_name, None)
+    def detach_viewer(self, session_name: str) -> None:
+        remaining = self._viewers.decrement(session_name)
+        if remaining <= 0:
+            # Disable live %output stream to save remote SSH bandwidth
+            self._send_control("refresh-client -f pause-after=1")
+            self._output_paused.add(session_name)`,
          },
        ],
      },
      reports: [
        { path: reportArchPath, title: 'AgentSec 桌面端重构架构设计', mtime: '14:01' },
        { path: reportAuditPath, title: 'SSH 隧道池与安全边界审查', mtime: '13:42' },
      ],
      leftovers: [],
    },
    'as-tmux-core': {
      session: 'as-tmux-core',
      worker_meta: {
        name: 'as-tmux-core',
        role: 'worker',
        engine: 'claude',
        model: 'claude-sonnet-4-5',
        dir: '/home/dev/github/claudesec-wt-tmux-core',
        branch: 'feat/desktop-tmux-core',
        delegated_by: 'secretary',
        status: 'needs_attention',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec:as-tmux-core"',
      },
      steps: [
        { index: 1, title: '封装 tmux -CC 控制通道状态机', status: 'done' },
        { index: 2, title: '实现按需 %output:off 节能切换', status: 'done' },
        { index: 3, title: '等待审批运行 pytest 断线重连回归', status: 'in_progress' },
        { index: 4, title: '提交 PR 并交由复审 Worker 检查', status: 'pending' },
      ],
      children: [
        {
          name: 'as-tmux-cc-parser',
          status: 'running',
          engine: 'codex',
          summary: '增量八进制 UTF-8 解码器修复',
        },
      ],
      git_diff: {
        repo_dir: '/home/dev/github/claudesec-wt-tmux-core',
        branch: 'feat/desktop-tmux-core',
        files: [
          {
            path: 'core/tmux_cc.py',
            status: 'modified',
            additions: 18,
            deletions: 4,
            patch: `@@ -84,7 +84,21 @@ class TmuxControlBridge:
-    def send_keys(self, pane_id: str, keys: list[str]) -> None:
-        self.exec(f"send-keys -t {pane_id} {' '.join(keys)}")
+    def send_keys(self, pane_id: str, keys: list[str]) -> None:
+        if not keys:
+            return
+        safe_tokens = [shlex.quote(k) for k in keys]
+        self.exec(f"send-keys -t {shlex.quote(pane_id)} {' '.join(safe_tokens)}")
+
+    def set_output_stream(self, enabled: bool) -> None:
+        flag = "pause-after=0" if enabled else "pause-after=1"
+        self.exec(f"refresh-client -f {flag}")`,
          },
        ],
      },
      reports: [
        { path: reportAuditPath, title: 'SSH 隧道池与安全边界审查', mtime: '13:42' },
      ],
      leftovers: [
        {
          kind: 'uncommitted_changes',
          message: 'worktree 存在 2 个未提交改动文件（测试通过后提交）',
          severity: 'info',
        },
      ],
    },
  };

  const filesByPath: Record<string, string> = {
    [reportArchPath]: `# AgentSec 跨平台桌面端架构设计

## 1. 外壳与连接层

采用 **Electron + 纯 JS \`ssh2\` 隧道池**：

- Linux Wayland 环境下默认注入 \`--ozone-platform-hint=auto\`，规避 WebKitGTK 白屏。
- 无需依赖系统 OpenSSH \`ControlMaster\`，直接解析 \`~/.ssh/config\`（包括 \`HostName\`、\`User\`、\`Port\`、\`IdentityFile\` 与多跳 \`ProxyJump\`）建立本地回环转发端口。
- 自动发现远端 \`~/.agentsec/daemon.json\` 与 \`daemon.token\`，全程透传 Bearer Token。

## 2. 抗漂移多处划词批注引擎

用户可以在 **对话流 Markdown、.md 设计报告、以及实时 Git Diff 代码行** 上任意划选多处片段：

1. 每条批注生成三层 \`CommentAnchor\`：来源定位 + 段落/行号 + W3C \`TextQuoteSelector\`（\`exact\` / \`prefix\` / \`suffix\`）。
2. 当文档或回复发生局部编辑时，重锚定引擎依次执行精确上下文消歧、空白归一化匹配、以及局部模糊滑窗匹配，确保批注高亮稳定不漂移。
3. 渲染层使用 Chromium 原生 **CSS Custom Highlights API**，绝不向 DOM 插入破坏代码块结构的 \`<mark>\` 标签。

## 3. 按需 WebGL2 终端抽屉

主界面默认保持高信噪比的重组阅读视图；按下 \`Cmd/Ctrl+J\` 时按需挂载 \`xterm.js\` 并连接 \`/ws/pty/<name>\`，关闭抽屉即刻断开连接释放远端流量。
`,
    [reportAuditPath]: `# SSH 隧道池与安全边界审查

## 绑定与鉴权原则

- 所有本地转发端口严格绑定在 \`127.0.0.1:0\`，禁止暴露到 \`0.0.0.0\`。
- Electron Preload 仅暴露最小化 \`window.desktopBridge\`，严格开启 \`contextIsolation: true\` 与 \`sandbox: true\`。
- 主进程通过 \`webRequest.onBeforeSendHeaders\` 仅对已注册的回环 Daemon 端口改写 \`Origin\` 头，保留 Daemon 原生 CSRF / CSWSH 防护。

## 待验证项

- [ ] 多跳 \`ProxyJump\` 在第二跳需要不同 \`IdentityFile\` 时的自动密钥选择
- [ ] 网络休眠唤醒后 \`WS /ws/events?since_id=\` 的断点续传去重
`,
  };

  return { state, turnsBySession, inspectorsBySession, filesByPath };
}

function buildLocalDataset(): MockDataset {
  const now = new Date().toISOString();
  const state: DaemonState = {
    server: {
      server_id: 'demo-local',
      hostname: 'macbook-pro.local',
      platform: 'darwin',
      version: '2.0.0-v1',
      home: '/Users/dev/.agentsec',
      ssh_host_label: 'local',
      uptime_sec: 14200,
    },
    sessions: [
      {
        name: 'secretary',
        role: 'secretary',
        engine: 'claude',
        model: 'claude-sonnet-4-5',
        status: 'idle',
        dir: '/Users/dev/code/web-portal',
        repo_name: 'web-portal',
        branch: 'main',
        has_pty: true,
        last_activity_at: now,
        summary: '本地待命，无待拍板事项',
      },
      {
        name: 'ui-polish',
        role: 'worker',
        engine: 'claude',
        model: 'claude-sonnet-4-5',
        status: 'running',
        dir: '/Users/dev/code/web-portal-wt-theme',
        repo_name: 'web-portal',
        branch: 'feat/high-contrast-theme',
        worktree_name: 'wt-theme',
        delegated_by: 'secretary',
        has_pty: true,
        last_activity_at: now,
        summary: '调整暗色/浅色主题代码高亮对比度',
      },
    ],
    decisions: [],
    todos: [
      {
        id: 't-local-1',
        number: 1,
        text: '检查本地 Daemon 端口 17830 是否已加入开机自启',
        status: 'open',
      },
    ],
    reminders: [],
    cost: {
      today_usd: 1.15,
      daily_budget_usd: 10.0,
      agy_5h_used_pct: 12,
      agy_7d_used_pct: 9,
    },
    updated_at: now,
  };

  const turnsBySession: Record<string, SessionTurnsResponse> = {
    secretary: {
      session: 'secretary',
      engine: 'claude',
      tui_state: { status: 'idle', stream_tokens: 420 },
      turns: [
        {
          turn_id: 'loc-t1',
          role: 'assistant',
          timestamp: '13:40:00',
          author: 'secretary',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: '本地工作区就绪',
              raw_markdown:
                '## 本地工作区就绪\n\n本地 `macbook-pro` 守护进程已连接，目前有 1 个主题微调 Worker (`ui-polish`) 正在运行。',
            },
          ],
        },
      ],
    },
    'ui-polish': {
      session: 'ui-polish',
      engine: 'claude',
      tui_state: {
        status: 'streaming',
        spinner_text: 'Updating CSS design tokens...',
        active_tool: 'edit_file',
        stream_tokens: 580,
      },
      turns: [
        {
          turn_id: 'ui-t1',
          role: 'assistant',
          timestamp: '13:58:12',
          author: 'ui-polish',
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: '暗色/浅色双主题微调',
              raw_markdown:
                '## 暗色/浅色双主题微调\n\n已提升浅色模式下行内代码与表格分割线的对比度，保证 WCAG AA 4.5:1 以上可读性。',
            },
          ],
        },
      ],
    },
  };

  const inspectorsBySession: Record<string, SessionInspector> = {
    secretary: {
      session: 'secretary',
      worker_meta: {
        name: 'secretary',
        role: 'secretary',
        engine: 'claude',
        model: 'claude-sonnet-4-5',
        dir: '/Users/dev/code/web-portal',
        branch: 'main',
        status: 'idle',
      },
      steps: [{ index: 1, title: '监控本地 Worker 进度', status: 'in_progress' }],
      children: [{ name: 'ui-polish', status: 'running', engine: 'claude', summary: '双主题对比度优化' }],
      git_diff: { repo_dir: '/Users/dev/code/web-portal', branch: 'main', files: [] },
      reports: [],
      leftovers: [],
    },
  };

  return { state, turnsBySession, inspectorsBySession, filesByPath: {} };
}

export class MockServerAdapter implements DaemonClient {
  readonly serverId: string;
  private data: MockDataset;
  private drafts = new Map<string, ReviewDraft>();
  private listeners = new Set<(event: WsEventMessage) => void>();
  private eventSeq = 100;
  private nextReminderNum = 149;

  constructor(serverId: string) {
    this.serverId = serverId;
    this.data = serverId === 'demo-local' ? buildLocalDataset() : buildSydDataset();
  }

  private emit(event: Omit<WsEventMessage, 'id' | 'at'>): void {
    this.eventSeq += 1;
    const msg: WsEventMessage = {
      ...event,
      id: this.eventSeq,
      at: new Date().toISOString(),
    };
    for (const l of this.listeners) {
      l(msg);
    }
  }

  async getServerInfo(): Promise<ServerInfo> {
    return structuredClone(this.data.state.server);
  }

  async getState(): Promise<DaemonState> {
    return structuredClone(this.data.state);
  }

  async getSessionTurns(sessionName: string): Promise<SessionTurnsResponse> {
    const found = this.data.turnsBySession[sessionName];
    if (found) return structuredClone(found);
    return {
      session: sessionName,
      engine: 'claude',
      turns: [],
      tui_state: { status: 'idle' },
    };
  }

  async getSessionInspector(sessionName: string): Promise<SessionInspector> {
    const found = this.data.inspectorsBySession[sessionName];
    if (found) return structuredClone(found);
    const sess = this.data.state.sessions.find((s) => s.name === sessionName);
    return {
      session: sessionName,
      worker_meta: {
        name: sessionName,
        role: sess?.role ?? 'worker',
        engine: sess?.engine ?? 'claude',
        model: sess?.model,
        dir: sess?.dir,
        branch: sess?.branch,
        host: sess?.host,
        delegated_by: sess?.delegated_by,
        discuss: sess?.discuss,
        status: sess?.status,
        ssh_attach_cmd: sess?.ssh_attach_cmd,
      },
      steps: [{ index: 1, title: sess?.summary || '执行当前任务', status: 'in_progress' }],
      children: [],
      git_diff: { repo_dir: sess?.dir || '', branch: sess?.branch, files: [] },
      reports: [],
      leftovers: [],
    };
  }

  async getFileContent(filePath: string): Promise<FileContentResponse> {
    const content = this.data.filesByPath[filePath] ?? `# ${filePath}\n\n(Demo file content)`;
    return { path: filePath, content, mtime: new Date().toISOString(), mime_type: 'text/markdown' };
  }

  async sendMessage(
    sessionName: string,
    payload: { text: string; attachments?: UploadedAttachment[] },
  ): Promise<{ ok: boolean }> {
    const target = this.data.turnsBySession[sessionName] ?? {
      session: sessionName,
      engine: 'claude',
      turns: [],
      tui_state: { status: 'idle' },
    };
    this.data.turnsBySession[sessionName] = target;

    const attachmentMd = payload.attachments?.length
      ? `\n\n> 附件：${payload.attachments.map((a) => `\`${a.filename}\``).join(', ')}`
      : '';
    const userTurn: Turn = {
      turn_id: `u-${Date.now()}`,
      role: 'user',
      timestamp: new Date().toTimeString().slice(0, 8),
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: `${payload.text}${attachmentMd}`,
        },
      ],
    };
    target.turns.push(userTurn);
    this.emit({ type: 'turn.appended', session: sessionName, payload: { turn: userTurn } });

    const replyTurn: Turn = {
      turn_id: `a-${Date.now() + 1}`,
      role: 'assistant',
      timestamp: new Date().toTimeString().slice(0, 8),
      author: sessionName,
      blocks: [
        {
          block_index: 0,
          type: 'markdown',
          raw_markdown: `已收到指令，正在 \`${sessionName}\` 上处理：\n\n> ${payload.text.slice(0, 140)}`,
        },
      ],
    };
    target.turns.push(replyTurn);
    this.emit({ type: 'turn.appended', session: sessionName, payload: { turn: replyTurn } });
    return { ok: true };
  }

  async sendTuiAction(sessionName: string, keys: string[]): Promise<{ ok: boolean }> {
    const target = this.data.turnsBySession[sessionName];
    if (target) {
      const dialogTitle = target.tui_state.prompt_dialog?.title ?? '交互确认';
      target.tui_state = {
        status: 'running' as 'thinking',
        spinner_text: `已发送按键 [${keys.join(', ')}]，继续执行中...`,
        active_tool: 'pytest',
        stream_tokens: (target.tui_state.stream_tokens ?? 0) + 120,
        prompt_dialog: null,
      };
      const sess = this.data.state.sessions.find((s) => s.name === sessionName);
      if (sess) {
        sess.pending_dialog = false;
        sess.status = 'running';
      }
      const ackTurn: Turn = {
        turn_id: `tui-${Date.now()}`,
        role: 'system',
        timestamp: new Date().toTimeString().slice(0, 8),
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: `已响应「${dialogTitle}」：发送 \`${keys.join(' + ')}\` —— \`pytest tests/test_tmux_cc_bridge.py\` 14 passed in 0.82s。`,
          },
        ],
      };
      target.turns.push(ackTurn);
      this.emit({
        type: 'tui.state',
        session: sessionName,
        payload: { tui_state: target.tui_state },
      });
      this.emit({ type: 'turn.appended', session: sessionName, payload: { turn: ackTurn } });
      this.emit({ type: 'state.updated', payload: { state: this.data.state } });
    }
    return { ok: true };
  }

  async controlSession(
    sessionName: string,
    action: WorkerControlAction,
  ): Promise<{ ok: boolean }> {
    const sess = this.data.state.sessions.find((s) => s.name === sessionName);
    if (sess) {
      if (action === 'discuss_on') {
        sess.discuss = true;
        sess.status = 'discussing';
      } else if (action === 'discuss_off') {
        sess.discuss = false;
        sess.status = 'running';
      } else if (action === 'shelve') {
        sess.status = 'shelved';
      } else if (action === 'wake') {
        sess.status = 'running';
      } else if (action === 'interrupt') {
        sess.status = 'idle';
      }
      this.emit({ type: 'state.updated', payload: { state: this.data.state } });
    }
    return { ok: true };
  }

  async spawnSession(req: SpawnSessionRequest): Promise<{ ok: boolean; session?: string }> {
    const newSess = {
      name: req.name,
      role: 'worker' as const,
      engine: req.engine || 'claude',
      model: req.model || 'claude-sonnet-4-5',
      status: req.discuss ? ('discussing' as const) : ('running' as const),
      dir: req.dir || '/home/dev/github/claudesec',
      repo_name: 'agentsec',
      branch: `feat/${req.name}`,
      host: req.host,
      discuss: Boolean(req.discuss),
      delegated_by: req.delegated_by || 'secretary',
      has_pty: true,
      last_activity_at: new Date().toISOString(),
      summary: req.task.slice(0, 80),
    };
    this.data.state.sessions.push(newSess);
    this.data.turnsBySession[req.name] = {
      session: req.name,
      engine: newSess.engine,
      tui_state: { status: 'thinking', spinner_text: 'Initializing worker...' },
      turns: [
        {
          turn_id: `spawn-${Date.now()}`,
          role: 'user',
          timestamp: new Date().toTimeString().slice(0, 8),
          blocks: [{ block_index: 0, type: 'markdown', raw_markdown: req.task }],
        },
      ],
    };
    this.emit({ type: 'state.updated', payload: { state: this.data.state } });
    return { ok: true, session: req.name };
  }

  async decideQueueItem(num: number, answer: string): Promise<{ ok: boolean }> {
    this.data.state.decisions = this.data.state.decisions.filter((d) => d.number !== num);
    const secTurns = this.data.turnsBySession.secretary;
    if (secTurns) {
      const turn: Turn = {
        turn_id: `dec-${Date.now()}`,
        role: 'system',
        timestamp: new Date().toTimeString().slice(0, 8),
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: `已拍板决策 **#${num}**：\`${answer}\`（已自动通知相关 Worker）`,
          },
        ],
      };
      secTurns.turns.push(turn);
      this.emit({ type: 'turn.appended', session: 'secretary', payload: { turn } });
    }
    this.emit({ type: 'queue.updated', payload: { decisions: this.data.state.decisions } });
    this.emit({ type: 'state.updated', payload: { state: this.data.state } });
    return { ok: true };
  }

  async completeNotice(num: number): Promise<{ ok: boolean }> {
    this.data.state.todos = this.data.state.todos.filter((t) => t.number !== num);
    this.emit({ type: 'state.updated', payload: { state: this.data.state } });
    return { ok: true };
  }

  async createReminder(
    req: CreateReminderRequest,
  ): Promise<{ ok: boolean; id?: string; reminder?: ReminderItem }> {
    const rawWhen = req.when.trim();
    const target = (req.target || 'secretary').trim();
    const text = req.text.trim();
    const every = req.every?.trim() || undefined;
    if (!rawWhen || !text) {
      throw new Error('触发时间和提醒内容不能为空');
    }
    let resolvedWhen = rawWhen;
    const rel = rawWhen.match(/^\+(\d+)([smhd])$/);
    if (rel) {
      const mult =
        rel[2] === 's' ? 1000 : rel[2] === 'm' ? 60_000 : rel[2] === 'h' ? 3_600_000 : 86_400_000;
      resolvedWhen = new Date(Date.now() + Number(rel[1]) * mult).toISOString();
    } else {
      const hm = rawWhen.match(/^(\d{1,2}):(\d{2})$/);
      if (hm) {
        const d = new Date();
        d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
        if (d.getTime() <= Date.now()) {
          d.setDate(d.getDate() + 1);
        }
        resolvedWhen = d.toISOString();
      }
    }
    const id = `r${this.nextReminderNum++}`;
    const reminder: ReminderItem = {
      id,
      when: resolvedWhen,
      due: resolvedWhen,
      target,
      text,
      ...(every ? { every } : {}),
    };
    this.data.state.reminders = [...this.data.state.reminders, reminder];
    this.emit({
      type: 'state.updated',
      payload: { state: structuredClone(this.data.state) },
    });
    return { ok: true, id, reminder: structuredClone(reminder) };
  }

  async cancelReminder(rid: string): Promise<{ ok: boolean; id?: string }> {
    const before = this.data.state.reminders.length;
    this.data.state.reminders = this.data.state.reminders.filter((r) => r.id !== rid);
    if (this.data.state.reminders.length === before) {
      throw new Error(`reminder ${rid} not found`);
    }
    this.emit({ type: 'reminder_cancelled', payload: { id: rid } });
    this.emit({
      type: 'state.updated',
      payload: { state: structuredClone(this.data.state) },
    });
    return { ok: true, id: rid };
  }

  async getReviewDraft(target: string): Promise<ReviewDraft | null> {
    const d = this.drafts.get(target);
    return d ? structuredClone(d) : null;
  }

  async saveReviewDraft(target: string, draft: ReviewDraft): Promise<{ ok: boolean }> {
    this.drafts.set(target, structuredClone(draft));
    return { ok: true };
  }

  async submitReview(
    payload: ReviewSubmitPayload,
  ): Promise<{ ok: boolean; routed_to?: string }> {
    const routedTo =
      payload.route_mode === 'via_secretary' ? 'secretary' : payload.target_session;
    const target = this.data.turnsBySession[routedTo] ?? {
      session: routedTo,
      engine: 'claude',
      turns: [],
      tui_state: { status: 'idle' },
    };
    this.data.turnsBySession[routedTo] = target;

    const lines = [
      payload.route_mode === 'via_secretary'
        ? `### 收到转交批注包（来源：\`${payload.origin_session || payload.target_session}\` → 秘书统筹）`
        : `### 收到打包批注（共 ${payload.items.length} 处）`,
    ];
    if (payload.summary_note) {
      lines.push(`\n**总体补充意见**：${payload.summary_note}`);
    }
    payload.items.forEach((item, idx) => {
      const loc =
        item.anchor.file_path ||
        item.anchor.section_heading ||
        item.anchor.turn_id ||
        '引用片段';
      const lineSuffix =
        item.anchor.line_start !== undefined
          ? item.anchor.line_end && item.anchor.line_end !== item.anchor.line_start
            ? ` L${item.anchor.line_start}-L${item.anchor.line_end}`
            : ` L${item.anchor.line_start}`
          : '';
      const attSuffix =
        item.attachment_ids && item.attachment_ids.length > 0
          ? `\n   - 附件：${item.attachment_ids.map((id) => `\`${id}\``).join(', ')}`
          : '';
      lines.push(
        `\n${idx + 1}. **[${loc}${lineSuffix}]** \`${item.anchor.quote.exact.slice(0, 72)}\`\n   - 批注：${item.comment}${attSuffix}`,
      );
    });

    const userTurn: Turn = {
      turn_id: `rev-sub-${Date.now()}`,
      role: 'user',
      timestamp: new Date().toTimeString().slice(0, 8),
      blocks: [{ block_index: 0, type: 'markdown', raw_markdown: lines.join('\n') }],
    };
    target.turns.push(userTurn);
    this.drafts.delete(payload.target_session);
    this.emit({ type: 'turn.appended', session: routedTo, payload: { turn: userTurn } });
    this.emit({
      type: 'review.submitted',
      session: routedTo,
      payload: { routed_to: routedTo, count: payload.items.length },
    });
    return { ok: true, routed_to: routedTo };
  }

  async uploadAttachment(req: AttachmentUploadRequest): Promise<UploadedAttachment> {
    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      filename: req.filename,
      mime_type: req.mime_type,
      remote_path: `/tmp/agentsec-attachments/${req.filename}`,
      preview_data_url: req.mime_type.startsWith('image/')
        ? `data:${req.mime_type};base64,${req.data_base64}`
        : undefined,
    };
  }

  subscribeEvents(
    onEvent: (event: WsEventMessage) => void,
    onStatusChange?: (connected: boolean) => void,
  ): () => void {
    this.listeners.add(onEvent);
    onStatusChange?.(true);
    return () => {
      this.listeners.delete(onEvent);
      onStatusChange?.(false);
    };
  }

  openPtyStream(sessionName: string, _cols: number, _rows: number): PtyStreamHandle {
    const outListeners = new Set<(chunk: string) => void>();
    const closeListeners = new Set<() => void>();
    let closed = false;

    const emit = (s: string) => {
      if (closed) return;
      for (const l of outListeners) l(s);
    };

    setTimeout(() => {
      emit(
        `\x1b[1;36m[AgentSec PTY · ${this.serverId}:${sessionName}]\x1b[0m\r\n` +
          `\x1b[2mConnected via on-demand /ws/pty/${sessionName} (WebGL2 xterm.js)\x1b[0m\r\n` +
          `dev@${this.data.state.server.hostname}:~$ `,
      );
    }, 30);

    return {
      sendInput(data: string) {
        if (closed) return;
        if (data === '\r' || data === '\n') {
          emit(`\r\n\x1b[32m✓\x1b[0m (demo pty echoed)\r\ndev@${sessionName}:~$ `);
        } else {
          emit(data);
        }
      },
      sendResize() {
        // no-op in mock
      },
      close() {
        if (closed) return;
        closed = true;
        for (const l of closeListeners) l();
      },
      onOutput(listener) {
        outListeners.add(listener);
        return () => outListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    };
  }
}
