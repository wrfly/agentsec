import type {
  AttachmentUploadRequest,
  CreateReminderRequest,
  CreateShellRequest,
  DaemonState,
  FileContentResponse,
  InsightsResponse,
  InteractiveShellSession,
  MemoryBriefRequest,
  MemoryBriefResponse,
  MemoryItem,
  MemoryItemContentResponse,
  MemoryListResponse,
  MemoryQueryParams,
  EngineModelCatalog,
  ModelsCatalogResponse,
  ParseReminderRequest,
  ParseReminderResponse,
  ReminderItem,
  ReviewDraft,
  ReviewSubmitPayload,
  ServerInfo,
  ServerProfile,
  SessionCommandsResponse,
  SessionDialogAnswerRequest,
  SessionDialogAnswerResponse,
  SessionInspector,
  SessionTurnsResponse,
  SessionVoiceResponse,
  ShellCreateResponse,
  ShellDeleteResponse,
  ShellListResponse,
  SimRunRequest,
  SimRunResponse,
  SpawnSessionRequest,
  TuiPromptDialog,
  TuiState,
  Turn,
  UploadedAttachment,
  WorkerControlAction,
  WsEventMessage,
} from '../types/protocol';
import {
  DaemonHttpError,
  type DaemonClient,
  type PtyStreamHandle,
  type ShellStreamHandle,
} from './client';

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
  memories: MemoryItem[];
  insights: InsightsResponse;
}

function buildDefaultMemories(): {
  memories: MemoryItem[];
  files: Record<string, string>;
} {
  const memItems: MemoryItem[] = [
    {
      name: 'feedback-attention-first',
      file: '/home/dev/.agentsec/memory/feedback-attention-first.md',
      title: '注意力优先：只升级真正阻塞的决策',
      description: '常规实现细节自主决策并记入 DECISIONS，仅架构分叉与权限审批才中断用户。',
      type: 'feedback',
      tags: ['attention', 'autonomy', 'communication'],
      related: ['preference-concise-zh-en', 'architecture-desktop-triage'],
      updated_at: '2026-12-21T10:20:00Z',
      excerpt: '用户明确反感频繁追问「要不要做」「请确认」；能自己判断的小事直接拍板写入 DECISIONS。',
    },
    {
      name: 'preference-concise-zh-en',
      file: '/home/dev/.agentsec/memory/preference-concise-zh-en.md',
      title: '极简结论先行 + 中英混排专业术语',
      description: '汇报与回复先给结论再给最少理由，保留 git worktree / PR / API / tmux 等英文术语。',
      type: 'preference',
      tags: ['style', 'brevity', 'code-switching'],
      related: ['feedback-attention-first'],
      updated_at: '2026-12-20T16:40:00Z',
      excerpt: '平均指令仅 38 字，偏好高信息密度结构化卡片与直接可执行选项，不铺排查流水账。',
    },
    {
      name: 'architecture-desktop-triage',
      file: '/home/dev/.agentsec/memory/architecture-desktop-triage.md',
      title: 'Desktop 工作台高信噪比三栏与注意力焦点栏',
      description: 'Electron 工作台顶部聚合阻塞审批、待拍板决策、待办三类信号，零阻塞时进入静默巡航胶囊。',
      type: 'architecture',
      tags: ['desktop', 'electron', 'ux', 'agentsec'],
      related: ['feedback-attention-first', 'project-agentsec-worktrees'],
      updated_at: '2026-12-22T09:15:00Z',
      excerpt: '跨服务器聚合三类需要用户介入的信号；Focus 过滤与一键 Close DONE 保持侧栏清爽。',
    },
    {
      name: 'project-agentsec-worktrees',
      file: '/home/dev/.agentsec/memory/project-agentsec-worktrees.md',
      title: 'AgentSec 并行战线 Worktree 与文件边界约定',
      description: '多条并行战线严禁使用 git stash，每条战线独占独立 worktree 与严格目录边界。',
      type: 'project',
      tags: ['agentsec', 'git', 'worktree', 'parallel'],
      related: ['architecture-desktop-triage', 'reference-sim-scenarios'],
      updated_at: '2026-12-22T08:00:00Z',
      excerpt: '桌面端战线仅改 desktop/，后端战线仅改 core/；完结 Worker 合并后及时 close 清理。',
    },
    {
      name: 'reference-sim-scenarios',
      file: '/home/dev/.agentsec/memory/reference-sim-scenarios.md',
      title: '零订阅全保真模拟沙箱 5 大标准剧本速查',
      description: '涵盖 normal_lifecycle、agy_trust_dialog、claude_permission_gui_approve、inline_batch_review_roundtrip、api_retry_recovery。',
      type: 'reference',
      tags: ['simulation', 'testing', 'zero-sub', 'agentsec'],
      related: ['project-agentsec-worktrees'],
      updated_at: '2026-12-22T11:30:00Z',
      excerpt: 'POST /api/sim/run 可零成本在本地复现权限弹窗、信任框与多处划词批注闭环。',
    },
  ];

  const files: Record<string, string> = {
    '/home/dev/.agentsec/memory/feedback-attention-first.md': `# 注意力优先：只升级真正阻塞的决策

- **核心原则**：保护用户的深度工作流，减少上下文切换。
- 小范围实现取舍由 Worker 自行拍板并写入 \`DECISIONS\`；
- 只有真正阻塞的权限弹窗（\`WAITING_PERMISSION\`）、架构分叉决策（\`NEED_DECISION\`）才进入注意力焦点栏。

关联记忆：[[preference-concise-zh-en]] · [[architecture-desktop-triage]]
`,
    '/home/dev/.agentsec/memory/preference-concise-zh-en.md': `# 极简结论先行 + 中英混排专业术语

- 回复先给**结论与关键数字**，排查过程和冗长日志全部重定向到 \`/tmp/\`。
- 保留技术原词：\`worktree\`、\`PR\`、\`tmux -CC\`、\`Vitest\`、\`API\`。
- 给出决策选项时务必标注推荐项与取舍代价，不估工时。

关联记忆：[[feedback-attention-first]]
`,
    '/home/dev/.agentsec/memory/architecture-desktop-triage.md': `# Desktop 工作台高信噪比三栏与注意力焦点栏

1. 顶部 **Attention Triage Bar** 聚合所有已连接节点的三类介入信号；
2. 零介入时自动切换为 \`✓ 零打扰巡航中 · N 个任务后台推进\`；
3. 左栏提供 \`仅看需我介入 (Focus)\` 与 \`一键收起已完结 (Close DONE)\`。

关联记忆：[[feedback-attention-first]] · [[project-agentsec-worktrees]]
`,
    '/home/dev/.agentsec/memory/project-agentsec-worktrees.md': `# AgentSec 并行战线 Worktree 与文件边界约定

- 仓库目录：\`/home/dev/github/claudesec\`
- 每条并行战线通过 \`git worktree add\` 隔离分支；
- **严禁 \`git stash\`**（所有 worktree 共享 stash 容易误删他人改动）；
- 前端 UI 战线只改 \`desktop/\`，后端战线只改 \`core/\` 与 \`bin/\`。

关联记忆：[[architecture-desktop-triage]] · [[reference-sim-scenarios]]
`,
    '/home/dev/.agentsec/memory/reference-sim-scenarios.md': `# 零订阅全保真模拟沙箱 5 大标准剧本速查

| 剧本 ID | 演练目标 |
| --- | --- |
| \`normal_lifecycle\` | 标准派单 → 执行 → DONE 全闭环 |
| \`agy_trust_dialog\` | AGY 工作区信任确认弹窗一键放行 |
| \`claude_permission_gui_approve\` | Claude Bash 权限弹窗一键批准 |
| \`inline_batch_review_roundtrip\` | 多处划词批注 + 打包回传闭环 |
| \`api_retry_recovery\` | 429 限流退避重试与自愈 |

关联记忆：[[project-agentsec-worktrees]]
`,
  };

  return { memories: memItems, files };
}

function buildDefaultInsights(): InsightsResponse {
  return {
    generated_at: new Date().toISOString(),
    profile: {
      avg_prompt_chars: 42,
      brevity_level: '极简高密 (Concise)',
      code_switching_terms: ['worktree', 'PR', 'tmux -CC', 'daemon', 'Vitest', 'TypeScript'],
      preferred_style: [
        '结论先行，先说改了什么与验证结果，再给最少理由',
        '涉及取舍时附 ≤4 个带推荐项的明确选项，写清做法与代价',
        '大日志与全量测试输出落盘到 /tmp/，汇报仅保留通过数与摘要',
        '并行拆分任务时保持严格目录边界，完成后主动收起 DONE 窗口',
      ],
      anti_patterns: [
        '不要在回复末尾追问「要不要我继续做？」或反复征求琐碎确认',
        '严禁使用 git stash 搬运改动，避免污染共享 worktree 栈',
        '不要在报告中铺陈冗长的排查过程或内部实现细节',
        '禁止为绕过 hook 发送虚假的 BLOCKED 状态打扰用户',
      ],
      auto_decide_rate: 0.74,
      recommend_adopt_rate: 0.86,
      top_correction_categories: [
        { category: '汇报过长 / 缺结论先行', count: 7, pct: 35 },
        { category: '琐碎确认打断注意力', count: 5, pct: 25 },
        { category: '文件边界 / worktree 规范', count: 4, pct: 20 },
        { category: '异步错误与边界兜底', count: 4, pct: 20 },
      ],
    },
    activity: {
      total_tasks: 64,
      autonomous_ratio: 0.78,
      discuss_ratio: 0.16,
      attention_leverage: 4.8,
      top_projects: [
        { project: 'agentsec', count: 38, pct: 59 },
        { project: 'inference-engine', count: 16, pct: 25 },
        { project: 'web-portal', count: 10, pct: 16 },
      ],
      peak_hours: [
        { hour: 9, count: 5 },
        { hour: 10, count: 11 },
        { hour: 11, count: 9 },
        { hour: 14, count: 14 },
        { hour: 15, count: 13 },
        { hour: 16, count: 8 },
        { hour: 21, count: 7 },
        { hour: 22, count: 6 },
      ],
    },
    recommendations: [
      '开启左栏「仅看需我介入 (Focus)」模式，可在 10+ 并行 Worker 场景下将注意力焦点缩减 75%。',
      '权限弹窗类阻塞平均耗时 18s，建议直接在顶部注意力焦点栏点「批准」零切换放行。',
      '定期使用「一键收起已完结 (Close DONE)」清理完结窗口，保持项目树高信噪比。',
    ],
    communication_guide_markdown: `## 最适沟通规范\n\n- 每次派单约 **42 字**，偏好多战线并行与高自治执行。\n- 推荐方案采纳率 **86%**，常规小事请自主拍板并记录 \`DECISIONS\`。`,
    report_path: '/home/dev/.agentsec/insights/latest.md',
  };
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
        context_pct: 28.4,
        context_tokens: 284000,
        context_window: 1000000,
        cache_hit_rate: 91.5,
        tokens_total: 4120000,
        token_breakdown: {
          input_tokens: 320000,
          cache_creation_tokens: 0,
          cache_read_tokens: 3440000,
          output_tokens: 360000,
        },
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
        subtask_count: 2,
        active_subtask_count: 1,
        has_pty: true,
        pending_dialog: true,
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
        last_activity_at: now,
        summary: '等待授权执行 pytest 验证 tmux -CC 控制模式重连测试',
        ssh_attach_cmd: 'ssh -t syd "tmux attach -t agentsec:as-tmux-core"',
        context_pct: 78.5,
        context_tokens: 157000,
        context_window: 200000,
        cache_hit_rate: 86.2,
        tokens_total: 1850000,
        token_breakdown: {
          input_tokens: 180000,
          cache_creation_tokens: 62000,
          cache_read_tokens: 1510000,
          output_tokens: 98000,
        },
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
        context_pct: 42.0,
        context_tokens: 108500,
        context_window: 258400,
        cache_hit_rate: 84.0,
        tokens_total: 920000,
        token_breakdown: {
          input_tokens: 136000,
          cache_creation_tokens: 0,
          cache_read_tokens: 714000,
          output_tokens: 70000,
        },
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
      {
        name: 'as-lint-sweep',
        role: 'worker',
        engine: 'codex',
        model: 'o3-mini',
        status: 'done',
        raw_state: 'DONE',
        dir: '/home/dev/github/claudesec-wt-lint',
        repo_root: '/home/dev/github/claudesec',
        repo_name: 'agentsec',
        branch: 'chore/lint-cleanup',
        worktree_name: 'wt-lint',
        delegated_by: 'secretary',
        children: [],
        has_pty: false,
        last_activity_at: now,
        summary: '已完成：修复全部 TypeScript 告警，PR #41 已合入，可直接收起',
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
      tokens_today: 8450000,
      cache_hit_rate: 89.4,
      token_breakdown_today: {
        input_tokens: 720000,
        cache_creation_tokens: 120000,
        cache_read_tokens: 7090000,
        output_tokens: 520000,
      },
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
      subtasks: [
        {
          id: 'sub-tmux-audit',
          title: '审计 tmux -CC 重连状态机边界',
          kind: 'subagent',
          status: 'done',
          engine: 'claude',
          agent_type: 'Explore',
          detail: '已定位 3 处断线重连重放缓冲边界并确认无竞态',
        },
        {
          id: 'sub-tmux-bench',
          title: '压测 %output:off 带宽占用',
          kind: 'background_task',
          status: 'running',
          engine: 'claude',
          detail: 'python3 scripts/bench_tmux_cc_throttle.py --duration 30',
        },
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

  const { memories, files: memFiles } = buildDefaultMemories();
  return {
    state,
    turnsBySession,
    inspectorsBySession,
    filesByPath: { ...filesByPath, ...memFiles },
    memories,
    insights: buildDefaultInsights(),
  };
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
        context_pct: 19.5,
        context_tokens: 39000,
        context_window: 200000,
        cache_hit_rate: 93.0,
        tokens_total: 640000,
        token_breakdown: {
          input_tokens: 32000,
          cache_creation_tokens: 10000,
          cache_read_tokens: 558000,
          output_tokens: 40000,
        },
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
      tokens_today: 2150000,
      cache_hit_rate: 92.1,
      token_breakdown_today: {
        input_tokens: 120000,
        cache_creation_tokens: 40000,
        cache_read_tokens: 1860000,
        output_tokens: 130000,
      },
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

  const { memories, files: memFiles } = buildDefaultMemories();
  return {
    state,
    turnsBySession,
    inspectorsBySession,
    filesByPath: { ...memFiles },
    memories,
    insights: buildDefaultInsights(),
  };
}

export class MockServerAdapter implements DaemonClient {
  readonly serverId: string;
  private data: MockDataset;
  private drafts = new Map<string, ReviewDraft>();
  private listeners = new Set<(event: WsEventMessage) => void>();
  private eventSeq = 100;
  private nextReminderNum = 149;
  private shells = new Map<string, InteractiveShellSession>();
  private shellCounter = 0;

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

  async getModels(opts?: {
    engine?: string;
    refresh?: boolean;
  }): Promise<ModelsCatalogResponse> {
    const allEngines: Record<string, EngineModelCatalog> = {
      agy: {
        engine: 'agy',
        installed: true,
        source: 'cli',
        default_model: 'gemini-4-neon-high',
        models: [
          { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', is_default: true },
          { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)', is_default: false },
          { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)', is_default: false },
          { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)', is_default: false },
          { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)', is_default: false },
          { id: 'gemini-helium-high', label: 'Gemini Helium (High)', is_default: false },
          { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)', is_default: false },
          {
            id: 'gemini-pro-orchestrator-neon',
            label: 'Orchestrator (Neon)',
            is_default: false,
          },
          { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', is_default: false },
          { id: 'default', label: '默认 (default)', is_default: false },
        ],
      },
      claude: {
        engine: 'claude',
        installed: true,
        source: 'cli_catalog',
        default_model: 'claude-sonnet-5-5',
        models: [
          { id: 'opus', label: 'Claude Opus (Opus 5.5)', is_default: false },
          { id: 'sonnet', label: 'Claude Sonnet (Sonnet 5.5)', is_default: false },
          { id: 'haiku', label: 'Claude Haiku (Haiku 5.5)', is_default: false },
          { id: 'fable', label: 'Claude Fable (Fable 5.2)', is_default: false },
          { id: 'opusplan', label: 'Opus Plan Mode', is_default: false },
          { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', is_default: false },
          { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', is_default: true },
          { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', is_default: false },
          { id: 'default', label: '默认 (default)', is_default: false },
        ],
      },
      codex: {
        engine: 'codex',
        installed: true,
        source: 'cache',
        default_model: 'gpt-5.3-codex',
        models: [
          { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', is_default: true },
          { id: 'gpt-5.3-codex-high', label: 'GPT-5.3 Codex (High)', is_default: false },
          { id: 'gpt-5.4', label: 'GPT-5.4', is_default: false },
          { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', is_default: false },
          { id: 'o3', label: 'o3', is_default: false },
          { id: 'default', label: '默认 (default)', is_default: false },
        ],
      },
      cursor: {
        engine: 'cursor',
        installed: true,
        source: 'cli',
        default_model: 'gemini-4-neon[context=1m,reasoning_effort=high]',
        models: [
          { id: 'auto', label: 'Auto (default)', is_default: false },
          {
            id: 'gemini-4-neon[context=1m,reasoning_effort=high]',
            label: 'Gemini 4 Neon (1M High)',
            is_default: true,
          },
          { id: 'gemini-4-neon-high', label: 'Gemini Neon High', is_default: false },
          { id: 'gemini-4-carbon-high', label: 'Gemini Carbon High', is_default: false },
          { id: 'gpt-5.6-sol-high', label: 'GPT-5.6 Sol 1M High', is_default: false },
          { id: 'gpt-6.2-sol-high', label: 'GPT-6.2 Sol High', is_default: false },
          { id: 'composer-2.5', label: 'Composer 2.5', is_default: false },
          { id: 'default', label: '默认 (default)', is_default: false },
        ],
      },
    };
    const eng = opts?.engine?.trim().toLowerCase();
    if (eng) {
      const hit = allEngines[eng];
      if (!hit) {
        throw new DaemonHttpError(400, '/api/models', `unsupported engine: ${eng}`);
      }
      return structuredClone({
        ok: true,
        engines: { [eng]: hit },
        ...hit,
      });
    }
    return structuredClone({ ok: true, engines: allEngines });
  }

  async getSessionTurns(
    sessionName: string,
    opts?: { after?: string; limit?: number },
  ): Promise<SessionTurnsResponse> {
    const found = this.data.turnsBySession[sessionName];
    if (found) {
      const cloned = structuredClone(found);
      let selected = cloned.turns;
      let isIncremental = false;
      if (opts?.after) {
        const idx = selected.findIndex((t) => t.turn_id === opts.after);
        if (idx >= 0) {
          selected = selected.slice(idx + 1);
          isIncremental = true;
        }
      }
      if (opts?.limit && opts.limit > 0 && selected.length > opts.limit) {
        selected = isIncremental
          ? selected.slice(0, opts.limit)
          : selected.slice(-opts.limit);
      }
      return { ...cloned, turns: selected };
    }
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

  getImagePreviewUrl(filePath: string): string {
    const clean = String(filePath || '').trim();
    if (!clean) return '';
    if (/^(?:data:image\/|blob:)/i.test(clean)) return clean;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" rx="12" fill="#e0f2fe"/><text x="160" y="96" font-family="sans-serif" font-size="13" fill="#0369a1" text-anchor="middle">${clean.split('/').pop() || 'preview'}</text></svg>`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  }

  async sendMessage(
    sessionName: string,
    payload: { text: string; attachments?: UploadedAttachment[]; force?: boolean },
  ): Promise<{
    ok: boolean;
    via?: string;
    delivery?: string;
    slash_command?: string;
    command?: string;
  }> {
    const clean = String(payload.text || '').trim();
    if (!payload.attachments?.length && /^\/[a-z][a-z0-9_-]*(?:\s|$)/i.test(clean)) {
      const baseCmd = clean.split(/\s+/, 1)[0].toLowerCase();
      if (baseCmd === '/model' && clean.length > baseCmd.length) {
        const targetModel = clean.slice(baseCmd.length).trim();
        await this.controlSession(sessionName, 'model', { model: targetModel });
        return {
          ok: true,
          via: 'mock',
          delivery: 'model_control',
          slash_command: '/model',
          command: clean,
        };
      }
      return {
        ok: true,
        via: 'mock_tmux',
        delivery: 'tmux_slash',
        slash_command: baseCmd,
        command: clean,
      };
    }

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

  private voiceActiveBySession = new Map<string, boolean>();

  async getSessionCommands(sessionName: string): Promise<SessionCommandsResponse> {
    const sess = this.data.state.sessions.find((s) => s.name === sessionName);
    const engine = String(sess?.engine || 'claude').toLowerCase();
    const isRemote = Boolean(sess?.host);
    const voiceSupported = (engine === 'agy' || engine === 'claude') && !isRemote;
    const baseCommands =
      engine === 'agy'
        ? [
            { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: false },
            { command: '/clear', usage: '/clear', description: 'Clear conversation and start fresh', category: 'context', supports_args: false },
            { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
            { command: '/voice', usage: '/voice', description: 'Start native voice input', category: 'voice', supports_args: true },
            { command: '/voice dictate', usage: '/voice dictate', description: 'Start microphone dictation', category: 'voice', supports_args: false },
            { command: '/voice live', usage: '/voice live', description: 'Start live voice call', category: 'voice', supports_args: false },
            { command: '/voice stop', usage: '/voice stop', description: 'Stop active voice input', category: 'voice', supports_args: false },
            { command: '/status', usage: '/status', description: 'Show session status', category: 'info', supports_args: false },
            { command: '/help', usage: '/help', description: 'Show CLI help', category: 'info', supports_args: false },
          ]
        : engine === 'codex'
          ? [
              { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: false },
              { command: '/clear', usage: '/clear', description: 'Clear conversation', category: 'context', supports_args: false },
              { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
              { command: '/status', usage: '/status', description: 'Show session status', category: 'info', supports_args: false },
              { command: '/review', usage: '/review', description: 'Review workspace changes', category: 'workflow', supports_args: true },
              { command: '/diff', usage: '/diff', description: 'Show git diff', category: 'workflow', supports_args: false },
              { command: '/help', usage: '/help', description: 'Show CLI help', category: 'info', supports_args: false },
            ]
          : [
              { command: '/compact', usage: '/compact', description: 'Compact conversation context', category: 'context', supports_args: true },
              { command: '/clear', usage: '/clear', description: 'Clear conversation history', category: 'context', supports_args: false },
              { command: '/model', usage: '/model <name>', description: 'Switch active session model', category: 'model', supports_args: true },
              { command: '/voice', usage: '/voice', description: 'Toggle native voice dictation', category: 'voice', supports_args: false },
              { command: '/status', usage: '/status', description: 'Show session status', category: 'info', supports_args: false },
              { command: '/cost', usage: '/cost', description: 'Show token usage and cost', category: 'info', supports_args: false },
              { command: '/review', usage: '/review', description: 'Review current changes', category: 'workflow', supports_args: true },
              { command: '/help', usage: '/help', description: 'Show CLI help', category: 'info', supports_args: false },
            ];
    return {
      session: sessionName,
      engine,
      voice_supported: voiceSupported,
      voice_active: Boolean(this.voiceActiveBySession.get(sessionName)),
      voice_mode: engine === 'agy' ? 'default' : 'dictate',
      commands: isRemote ? baseCommands.filter((c) => c.category !== 'voice') : baseCommands,
    };
  }

  async triggerSessionVoice(
    sessionName: string,
    payload?: {
      action?: 'start' | 'stop' | 'toggle' | 'mute';
      mode?: 'default' | 'dictate' | 'live';
      force?: boolean;
    },
  ): Promise<SessionVoiceResponse> {
    const sess = this.data.state.sessions.find((s) => s.name === sessionName);
    const engine = String(sess?.engine || 'claude').toLowerCase();
    const prev = Boolean(this.voiceActiveBySession.get(sessionName));
    const act = payload?.action ?? 'toggle';
    const nextActive = act === 'start' ? true : act === 'stop' ? false : !prev;
    this.voiceActiveBySession.set(sessionName, nextActive);
    const cmd = nextActive ? '/voice' : engine === 'agy' ? '/voice stop' : '/voice';
    this.emit({
      type: 'voice.state',
      session: sessionName,
      payload: { session: sessionName, active: nextActive, mode: payload?.mode || 'default', engine },
    });
    return {
      ok: true,
      session: sessionName,
      engine,
      active: nextActive,
      mode: payload?.mode || 'default',
      command: cmd,
      delivery: 'tmux_slash',
      via: 'mock_tmux',
    };
  }

  async sendTuiAction(
    sessionName: string,
    keys: string[],
  ): Promise<{ ok: boolean; tui_state?: TuiState; prompt_dialog?: TuiPromptDialog | null }> {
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
        sess.prompt_dialog = null;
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
    return {
      ok: true,
      tui_state: target?.tui_state,
      prompt_dialog: target?.tui_state?.prompt_dialog ?? null,
    };
  }

  async answerSessionDialog(
    sessionName: string,
    payload: SessionDialogAnswerRequest,
  ): Promise<SessionDialogAnswerResponse> {
    const target = this.data.turnsBySession[sessionName];
    if (target) {
      const dialog = target.tui_state.prompt_dialog;
      const dialogTitle = dialog?.title ?? '交互选择';
      let summary: string = payload.action;
      if (payload.action === 'select' && payload.option_index !== undefined) {
        const picked =
          dialog?.options?.[payload.option_index]?.label ?? `#${payload.option_index + 1}`;
        summary = picked;
      } else if (payload.action === 'write_in') {
        summary = payload.text || payload.write_in_text || 'Write-in';
      } else if (payload.action === 'multi_select') {
        const labels = (payload.selected_indices ?? [])
          .map((i) => dialog?.options?.[i]?.label ?? `#${i + 1}`)
          .filter(Boolean);
        if (payload.write_in_text) labels.push(payload.write_in_text);
        summary = labels.join(', ') || '已提交';
      } else if (payload.action === 'skip' || payload.action === 'cancel') {
        summary = '已跳过';
      }
      target.tui_state = {
        status: 'thinking',
        spinner_text: `已提交选择：${summary}`,
        active_tool: '',
        stream_tokens: (target.tui_state.stream_tokens ?? 0) + 60,
        prompt_dialog: null,
      };
      const sess = this.data.state.sessions.find((s) => s.name === sessionName);
      if (sess) {
        sess.pending_dialog = false;
        sess.prompt_dialog = null;
        sess.status = 'running';
      }
      const ackTurn: Turn = {
        turn_id: `dialog-${Date.now()}`,
        role: 'system',
        timestamp: new Date().toTimeString().slice(0, 8),
        blocks: [
          {
            block_index: 0,
            type: 'markdown',
            raw_markdown: `已回答「${dialogTitle}」：${summary}`,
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
    return {
      ok: true,
      session: sessionName,
      action: payload.action,
      via: 'mock',
      tui_state: target?.tui_state,
      prompt_dialog: target?.tui_state?.prompt_dialog ?? null,
    };
  }

  async controlSession(
    sessionName: string,
    action: WorkerControlAction,
    extra?: { model?: string; force?: boolean; note?: string },
  ): Promise<{ ok: boolean; model?: string; raw_model?: string; via?: string }> {
    if (action === 'close') {
      this.data.state.sessions = this.data.state.sessions.filter(
        (s) => s.name !== sessionName,
      );
      delete this.data.turnsBySession[sessionName];
      delete this.data.inspectorsBySession[sessionName];
      this.emit({ type: 'state.updated', payload: { state: structuredClone(this.data.state) } });
      return { ok: true };
    }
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
      } else if (action === 'model' && extra?.model) {
        const nextModel = extra.model.trim();
        sess.model = nextModel;
        const turns = this.data.turnsBySession[sessionName];
        if (turns) {
          turns.live_model = nextModel;
        }
        this.emit({ type: 'state.updated', payload: { state: structuredClone(this.data.state) } });
        return { ok: true, model: nextModel, raw_model: nextModel, via: 'mock' };
      }
      this.emit({ type: 'state.updated', payload: { state: structuredClone(this.data.state) } });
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
    const cron = req.cron?.trim() || undefined;
    if ((!rawWhen && !cron) || !text) {
      throw new Error('触发时间和提醒内容不能为空');
    }
    let resolvedWhen = rawWhen || new Date(Date.now() + 3_600_000).toISOString();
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
      ...(cron ? { cron } : {}),
    };
    this.data.state.reminders = [...this.data.state.reminders, reminder];
    this.emit({
      type: 'state.updated',
      payload: { state: structuredClone(this.data.state) },
    });
    return { ok: true, id, reminder: structuredClone(reminder) };
  }

  async parseReminder(
    req: ParseReminderRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<ParseReminderResponse> {
    if (opts?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const raw = (req.text || '').trim();
    const now = req.now_iso ? new Date(req.now_iso) : new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

    if (!raw) {
      return { ok: false, reason: '请输入提醒内容', error_code: 'empty_input' };
    }

    // Weekday cron: 每个工作日...
    const wdMatch = /每(?:个)?工作日(?:早上|上午|下午|晚上)?(\d{1,2})点(?:(\d{1,2})分|半)?\s*(.+)/.exec(raw);
    if (wdMatch) {
      let h = Number(wdMatch[1]);
      const m = wdMatch[2] ? Number(wdMatch[2]) : raw.includes('半') ? 30 : 0;
      if ((raw.includes('下午') || raw.includes('晚上')) && h < 12) h += 12;
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, h, m, 0, 0);
      while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
      return {
        ok: true,
        when: fmt(d),
        every: '',
        cron: `${m} ${h} * * 1-5`,
        target: 'secretary',
        text: wdMatch[3].replace(/^提醒(?:我)?/, '').trim() || raw,
        source: 'llm',
        model: 'demo-light',
      };
    }

    // Month-end cron: 每月底...
    const monthEndMatch = /每月底(?:早上|上午|下午|晚上)?(?:(\d{1,2})点)?\s*(.+)/.exec(raw);
    if (monthEndMatch) {
      const h = monthEndMatch[1] ? Number(monthEndMatch[1]) : 9;
      const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0, h, 0, 0, 0);
      if (lastDay.getTime() <= now.getTime()) {
        lastDay.setMonth(lastDay.getMonth() + 2, 0);
      }
      return {
        ok: true,
        when: fmt(lastDay),
        every: '',
        cron: `0 ${h} L * *`,
        target: 'secretary',
        text: monthEndMatch[2].replace(/^提醒(?:我)?/, '').trim() || raw,
        source: 'llm',
        model: 'demo-light',
      };
    }

    // Multi-weekday cron: 每周一三五...
    const mwfMatch = /每周一[、, ]*三[、, ]*五(?:早上|上午|下午|晚上)?(\d{1,2})点\s*(.+)/.exec(raw);
    if (mwfMatch) {
      let h = Number(mwfMatch[1]);
      if ((raw.includes('下午') || raw.includes('晚上')) && h < 12) h += 12;
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, h, 0, 0, 0);
      while (![1, 3, 5].includes(d.getDay())) d.setDate(d.getDate() + 1);
      return {
        ok: true,
        when: fmt(d),
        every: '',
        cron: `0 ${h} * * 1,3,5`,
        target: 'secretary',
        text: mwfMatch[2].replace(/^提醒(?:我)?/, '').trim() || raw,
        source: 'llm',
        model: 'demo-light',
      };
    }

    // Inverted Chinese relative: 提醒我30分钟后喝水
    const invRel = /^提醒我(\d+)分钟后(.+)$/.exec(raw);
    if (invRel) {
      const d = new Date(now.getTime() + Number(invRel[1]) * 60_000);
      return {
        ok: true,
        when: fmt(d),
        every: '',
        cron: '',
        target: 'secretary',
        text: invRel[2].trim(),
        source: 'llm',
        model: 'demo-light',
      };
    }

    // Next month Nth: 下个月5号...
    const nextMonthMatch = /^下个?月(\d{1,2})[号日]\s*(.+)$/.exec(raw);
    if (nextMonthMatch) {
      const d = new Date(now.getFullYear(), now.getMonth() + 1, Number(nextMonthMatch[1]), 9, 0, 0, 0);
      return {
        ok: true,
        when: fmt(d),
        every: '',
        cron: '',
        target: 'secretary',
        text: nextMonthMatch[2].trim(),
        source: 'llm',
        model: 'demo-light',
      };
    }

    // English next Wednesday 3pm ...
    const enNextWed = /^next\s+wednesday\s+(\d{1,2})(am|pm)?\s+(.+)$/i.exec(raw);
    if (enNextWed) {
      let h = Number(enNextWed[1]);
      if (enNextWed[2]?.toLowerCase() === 'pm' && h < 12) h += 12;
      const nowMon = (now.getDay() + 6) % 7;
      const offset = 7 - nowMon + 2; // next week's Wednesday
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, h, 0, 0, 0);
      return {
        ok: true,
        when: fmt(d),
        every: '',
        cron: '',
        target: 'secretary',
        text: enNextWed[3].trim(),
        source: 'llm',
        model: 'demo-light',
      };
    }

    return {
      ok: false,
      reason: '未能识别触发时间，可展开「微调」手动指定时间或 Cron',
      error_code: 'unparseable',
    };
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
  ): Promise<{ ok: boolean; routed_to?: string; review_id?: string }> {
    const routedTo =
      payload.route_mode === 'via_secretary' ? 'secretary' : payload.target_session;
    const target = this.data.turnsBySession[routedTo] ?? {
      session: routedTo,
      engine: 'claude',
      turns: [],
      tui_state: { status: 'idle' },
    };
    this.data.turnsBySession[routedTo] = target;

    const reviewId = `rev-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${Math.random().toString(16).slice(2, 10)}`;
    const origin = payload.origin_session || payload.target_session;
    const lines: string[] = [];
    if (payload.route_mode === 'via_secretary') {
      lines.push(`[BatchReview ${reviewId}] 用户批注转交秘书统筹（共 ${payload.items.length} 条）`);
      lines.push(`- 原会话：\`${origin}\``);
      const files = Array.from(
        new Set(payload.items.map((it) => it.anchor.file_path).filter(Boolean)),
      ) as string[];
      if (files.length > 0) {
        lines.push('- 涉及文件：');
        for (const fp of files) {
          lines.push(`  - \`${fp}\``);
        }
      } else {
        lines.push('- 涉及文件：（仅会话输出，无独立文件路径）');
      }
      lines.push('- 处理要求：请根据下方批注统筹处理，可直接回复、转交原会话或派新 Worker 落地。');
    } else {
      lines.push(
        `[BatchReview ${reviewId}] 划词批注反馈（目标：\`${payload.target_session}\`，共 ${payload.items.length} 条）`,
      );
    }

    payload.items.forEach((item, idx) => {
      const parts: string[] = [`\`${item.anchor.source_type}\``];
      if (item.anchor.file_path) {
        let loc = `\`${item.anchor.file_path}\``;
        if (item.anchor.line_start !== undefined) {
          loc +=
            item.anchor.line_end && item.anchor.line_end !== item.anchor.line_start
              ? ` L${item.anchor.line_start}-L${item.anchor.line_end}`
              : ` L${item.anchor.line_start}`;
        }
        parts.push(loc);
      } else if (item.anchor.turn_id) {
        let loc = `turn \`${item.anchor.turn_id}\``;
        if (item.anchor.block_index !== undefined) {
          loc += ` block #${item.anchor.block_index}`;
        }
        parts.push(loc);
      }
      if (item.anchor.section_heading) {
        parts.push(`节「${item.anchor.section_heading}」`);
      }

      const exact = item.anchor.quote.exact.trim();
      const comment = item.comment.trim();
      const attIds = item.attachment_ids ?? [];

      lines.push('');
      lines.push(`### #${idx + 1} ${parts.join(' · ')}`);
      if (exact) {
        lines.push(
          exact
            .split('\n')
            .map((l) => (l ? `> ${l}` : '>'))
            .join('\n'),
        );
        if (comment || attIds.length > 0) {
          lines.push('');
        }
      }
      if (comment) {
        lines.push(`**批注/指令**：${comment}`);
      }
      if (attIds.length > 0) {
        if (comment) {
          lines.push('');
        }
        lines.push('**附图/附件**：');
        for (const id of attIds) {
          lines.push(`- \`${id}\``);
        }
      }
    });

    if (payload.summary_note?.trim()) {
      lines.push('');
      lines.push('### 总体补充');
      lines.push(payload.summary_note.trim());
    }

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
      payload: { routed_to: routedTo, review_id: reviewId, count: payload.items.length },
    });
    return { ok: true, routed_to: routedTo, review_id: reviewId };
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

  async getMemory(params?: MemoryQueryParams): Promise<MemoryListResponse> {
    const q = (params?.q || '').trim().toLowerCase();
    const typeFilter = (params?.type || '').trim().toLowerCase();
    const projectFilter = (params?.project || '').trim().toLowerCase();

    const categories: Record<string, number> = {};
    for (const m of this.data.memories) {
      categories[m.type] = (categories[m.type] || 0) + 1;
    }

    const filtered = this.data.memories
      .filter((m) => {
        if (typeFilter && typeFilter !== 'all' && m.type.toLowerCase() !== typeFilter) {
          return false;
        }
        if (projectFilter) {
          const hay = `${m.name} ${m.title} ${m.description} ${m.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(projectFilter)) return false;
        }
        if (q) {
          const hay = `${m.name} ${m.title} ${m.description} ${m.excerpt || ''} ${m.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((m) => ({
        ...structuredClone(m),
        score: q ? 0.94 : undefined,
      }));

    return {
      items: filtered,
      health: {
        total: this.data.memories.length,
        indexed: this.data.memories.length,
        orphans: 1,
        broken_links: 0,
        duplicates: 1,
      },
      categories,
    };
  }

  async getMemoryItem(file: string): Promise<MemoryItemContentResponse> {
    const direct = this.data.filesByPath[file];
    if (direct !== undefined) {
      return { file, content: direct };
    }
    const base = file.split('/').pop() || file;
    const stem = base.replace(/\.md$/i, '').toLowerCase();
    const matched = this.data.memories.find((m) => {
      const mBase = m.file.split('/').pop() || m.file;
      const mStem = mBase.replace(/\.md$/i, '').toLowerCase();
      return m.file === file || mBase === base || mStem === stem || m.name.toLowerCase() === stem;
    });
    if (matched) {
      const content =
        matched.content ??
        matched.body ??
        this.data.filesByPath[matched.file] ??
        matched.excerpt ??
        matched.description;
      return { file: matched.file, content };
    }
    throw new DaemonHttpError(404, `/api/memory/item?file=${encodeURIComponent(file)}`, 'Not Found');
  }

  async getMemoryBrief(req: MemoryBriefRequest): Promise<MemoryBriefResponse> {
    const dir = (req.project_dir || '').trim();
    const prompt = (req.prompt || '').trim().toLowerCase();
    const topK = req.top_k ?? 3;
    const leaf = dir.replace(/\/+$/, '').split('/').pop()?.toLowerCase() || '';

    const scored = this.data.memories.map((m) => {
      let score = 0.55;
      const hay = `${m.name} ${m.title} ${m.description} ${m.tags.join(' ')}`.toLowerCase();
      if (leaf && (hay.includes(leaf) || (leaf.includes('claudesec') && hay.includes('agentsec')))) {
        score += 0.3;
      }
      if (prompt) {
        const words = prompt.split(/\s+/).filter(Boolean);
        for (const w of words) {
          if (hay.includes(w)) score += 0.1;
        }
      }
      if (m.type === 'feedback' || m.type === 'preference') score += 0.08;
      return { item: { ...structuredClone(m), score: Number(Math.min(0.99, score).toFixed(2)) }, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const items = scored.slice(0, topK).map((x) => x.item);

    const briefLines = [
      `## ProjectMemoryBrief · \`${dir || 'workspace'}\``,
      '',
      `自动召回 **${items.length}** 条高相关记忆（派单时自动注入 Worker 上下文）：`,
      '',
      ...items.map(
        (m, i) =>
          `${i + 1}. **[${m.type}] ${m.title}** (\`score ${m.score}\`) — ${m.description}`,
      ),
    ];

    return {
      project_dir: dir,
      items,
      markdown_brief: briefLines.join('\n'),
    };
  }

  async getInsights(): Promise<InsightsResponse> {
    return structuredClone(this.data.insights);
  }

  async runSimulation(req: SimRunRequest): Promise<SimRunResponse> {
    const baseName =
      req.name?.trim() ||
      `sim-${req.engine}-${req.scenario.replace(/_/g, '-').slice(0, 14)}-${String(Date.now()).slice(-3)}`;

    let dialog: TuiPromptDialog | null = null;
    let status: DaemonState['sessions'][number]['status'] = 'running';
    let summary = `[零订阅模拟] ${req.engine} · ${req.scenario}`;
    let markdownBody = `## 零订阅模拟沙箱已启动\n\n- 引擎：\`${req.engine}\`\n- 剧本：\`${req.scenario}\`\n- 成本：**$0.00（零真实 API 消耗）**`;
    let diffFiles: SessionInspector['git_diff']['files'] = [];

    if (req.scenario === 'agy_trust_dialog') {
      status = 'waiting_permission';
      dialog = {
        kind: 'confirm',
        title: 'AGY 工作区信任确认（模拟演练）',
        command_or_detail: 'Trust workspace /tmp/sim-workspace and enable tool hooks?',
        options: [
          { label: '信任并继续 (Enter)', keys: ['Enter'], style: 'primary' },
          { label: '仅只读打开 (2)', keys: ['2'], style: 'secondary' },
          { label: '拒绝 (Esc)', keys: ['Escape'], style: 'danger' },
        ],
      };
      summary = '等待确认 AGY 工作区信任弹窗（模拟）';
      markdownBody += '\n\n请在顶部 **注意力焦点栏** 或下方 **权限横幅** 点击一键批准体验放行闭环。';
    } else if (req.scenario === 'claude_permission_gui_approve') {
      status = 'waiting_permission';
      dialog = {
        kind: 'permission',
        title: '允许执行模拟 Bash 权限命令？',
        command_or_detail: 'npm run test -- --run tests/attentionUx.test.tsx',
        options: [
          { label: '批准 (1)', keys: ['1'], style: 'primary' },
          { label: '始终允许 npm test (2)', keys: ['2'], style: 'secondary' },
          { label: '拒绝 (Esc)', keys: ['Escape'], style: 'danger' },
        ],
      };
      summary = '等待授权模拟 Bash 测试命令（零订阅演练）';
      markdownBody += '\n\n支持在注意力焦点栏或当前会话横幅一键点击批准。';
    } else if (req.scenario === 'inline_batch_review_roundtrip') {
      status = 'discussing';
      summary = '多处划词批注演练：请切换到 Git Diff 或直接划词批注回传';
      markdownBody +=
        '\n\n### 演练指引\n\n1. 在此段文字或 **实时 Git Diff** 中划选 2 处片段并加入草稿箱。\n2. 点击「打包发送」即可零成本验证批量批注回传闭环。';
      diffFiles = [
        {
          path: 'src/sim/triage_demo.ts',
          status: 'modified',
          additions: 6,
          deletions: 2,
          patch: `@@ -1,5 +1,9 @@
-export function triageCount(items: unknown[]) {
-  return items.length;
+export function triageCount(items: Array<{ urgent?: boolean }>) {
+  // Zero-subscription simulation demo diff for inline batch review
+  const urgent = items.filter((i) => i.urgent);
+  return { total: items.length, urgent: urgent.length };
 }`,
        },
      ];
    } else if (req.scenario === 'api_retry_recovery') {
      status = 'running';
      summary = '模拟 429 限流退避重试并自动恢复完成';
      markdownBody +=
        '\n\n- `00:01` 模拟上游返回 `HTTP 429 Too Many Requests`（指数退避 2s）\n- `00:03` 自动重试成功，会话无缝恢复，未打扰用户。';
    } else {
      status = 'done';
      summary = '模拟全生命周期演练完成（DONE），可体验一键收起已完结';
      markdownBody += '\n\n任务已自动走完 `PROGRESS → DONE` 闭环，可在左栏点击「收起已完结」清理。';
    }

    const newSess: DaemonState['sessions'][number] = {
      name: baseName,
      role: 'worker',
      engine: req.engine,
      model: `${req.engine}-sim-v1`,
      status,
      raw_state: status === 'done' ? 'DONE' : status === 'waiting_permission' ? 'WAITING_PERMISSION' : 'RUNNING',
      dir: '/tmp/agentsec-sim-sandbox',
      repo_root: '/tmp/agentsec-sim-sandbox',
      repo_name: 'sim-sandbox',
      branch: `sim/${req.scenario}`,
      delegated_by: 'secretary',
      has_pty: true,
      pending_dialog: Boolean(dialog),
      prompt_dialog: dialog,
      last_activity_at: new Date().toISOString(),
      summary,
    };

    this.data.state.sessions = [
      ...this.data.state.sessions.filter((s) => s.name !== baseName),
      newSess,
    ];

    this.data.turnsBySession[baseName] = {
      session: baseName,
      engine: req.engine,
      tui_state: dialog
        ? {
            status: 'waiting_permission',
            spinner_text: '等待模拟弹窗操作',
            active_tool: 'SimHarness',
            stream_tokens: 320,
            prompt_dialog: dialog,
          }
        : {
            status: 'idle',
            stream_tokens: 480,
            prompt_dialog: null,
          },
      turns: [
        {
          turn_id: `sim-t-${Date.now()}`,
          role: 'assistant',
          timestamp: new Date().toTimeString().slice(0, 8),
          author: baseName,
          blocks: [
            {
              block_index: 0,
              type: 'markdown',
              section_heading: `零订阅模拟：${req.scenario}`,
              raw_markdown: markdownBody,
            },
          ],
        },
      ],
    };

    this.data.inspectorsBySession[baseName] = {
      session: baseName,
      worker_meta: {
        name: baseName,
        role: 'worker',
        engine: req.engine,
        model: `${req.engine}-sim-v1`,
        dir: '/tmp/agentsec-sim-sandbox',
        branch: `sim/${req.scenario}`,
        delegated_by: 'secretary',
        status,
      },
      steps: [
        { index: 1, title: `初始化模拟引擎 (${req.engine})`, status: 'done' },
        {
          index: 2,
          title: `执行剧本 ${req.scenario}`,
          status: status === 'done' ? 'done' : 'in_progress',
        },
      ],
      children: [],
      git_diff: {
        repo_dir: '/tmp/agentsec-sim-sandbox',
        branch: `sim/${req.scenario}`,
        files: diffFiles,
      },
      reports: [],
      leftovers: [],
    };

    this.emit({ type: 'state.updated', payload: { state: structuredClone(this.data.state) } });
    return {
      ok: true,
      session: baseName,
      engine: req.engine,
      scenario: req.scenario,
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
      onOpen(listener) {
        if (!closed) {
          setTimeout(() => {
            if (!closed) listener();
          }, 0);
        }
        return () => {};
      },
    };
  }

  async listShells(): Promise<ShellListResponse> {
    return {
      ok: true,
      shells: Array.from(this.shells.values()).map((s) => ({ ...s })),
    };
  }

  async createShell(req: CreateShellRequest = {}): Promise<ShellCreateResponse> {
    this.shellCounter += 1;
    const id = `sh-demo-${this.shellCounter}`;
    const host = String(req.host || '').trim();
    const hostAlias = String(req.host_alias || '').trim();
    const cwd = String(req.cwd || this.data.state.server.home || '~').trim();
    const shellName = host ? 'ssh' : 'zsh';
    const leaf = cwd.replace(/\/+$/, '').split('/').pop() || '~';
    const computedTitle = req.title?.trim()
      ? req.title.trim()
      : host
        ? `${shellName} · ${hostAlias || host}:${leaf}`
        : `${shellName} · ${leaf}`;

    const shell: InteractiveShellSession = {
      id,
      title: computedTitle,
      shell_name: shellName,
      cwd,
      host,
      host_alias: hostAlias,
      remote: Boolean(host),
      pid: 40000 + this.shellCounter,
      cols: req.cols || 120,
      rows: req.rows || 36,
      alive: true,
      exit_code: null,
      created_at: Date.now() / 1000,
    };
    this.shells.set(id, shell);
    return { ok: true, shell: { ...shell } };
  }

  async deleteShell(shellId: string): Promise<ShellDeleteResponse> {
    if (!this.shells.has(shellId)) {
      throw new DaemonHttpError(404, `/api/shells/${shellId}`, 'unknown interactive shell');
    }
    this.shells.delete(shellId);
    return { ok: true, id: shellId };
  }

  openShellStream(
    shellId: string,
    _cols: number,
    _rows: number,
  ): ShellStreamHandle {
    const outListeners = new Set<(chunk: string | Uint8Array) => void>();
    const closeListeners = new Set<() => void>();
    const openListeners = new Set<() => void>();
    const exitListeners = new Set<(code: number | null) => void>();
    const readyListeners = new Set<(shell: InteractiveShellSession) => void>();
    const decoder = new TextDecoder();
    let closed = false;
    const shell = this.shells.get(shellId);
    const promptHost = shell?.host_alias || shell?.host || this.data.state.server.hostname;
    const promptCwd = shell?.cwd || '~';

    const emit = (s: string) => {
      if (closed) return;
      for (const l of outListeners) l(s);
    };

    setTimeout(() => {
      if (closed) return;
      for (const l of openListeners) l();
      if (shell) {
        for (const l of readyListeners) l({ ...shell });
      }
      emit(
        `\x1b[1;32m[Integrated Shell · ${shell?.title || shellId}]\x1b[0m\r\n` +
          `\x1b[2m${promptCwd}\x1b[0m\r\n` +
          `dev@${promptHost}:${promptCwd}$ `,
      );
    }, 10);

    return {
      sendInput(data: string | Uint8Array) {
        if (closed) return;
        const text = data instanceof Uint8Array ? decoder.decode(data) : data;
        if (text === '\r' || text === '\n') {
          emit(`\r\ndev@${promptHost}:${promptCwd}$ `);
        } else {
          emit(text);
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
      onOpen(listener) {
        openListeners.add(listener);
        return () => openListeners.delete(listener);
      },
      onExit(listener) {
        exitListeners.add(listener);
        return () => exitListeners.delete(listener);
      },
      onReady(listener) {
        readyListeners.add(listener);
        return () => readyListeners.delete(listener);
      },
    };
  }
}
