import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { RightInspector } from '../src/components/RightInspector';
import { StreamView } from '../src/components/StreamView';
import {
  BUILTIN_LOCALES,
  BUILTIN_MESSAGES,
  useI18nStore,
  type BuiltinLocaleId,
} from '../src/i18n';
import { useReviewStore } from '../src/review/reviewStore';
import {
  getDaemonClient,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';
import type { DecisionItem, Turn, TuiPromptDialog } from '../src/types/protocol';
import {
  extractChatChoices,
  extractDecisionCardChoices,
  formatQuickChoiceReply,
} from '../src/utils/choiceExtractor';

const REAL_CHAT_122_MARKDOWN = `关于 \`#122\` 桌面端终端集成方案，目前有三个方向：

- **A（推荐，类比 VS Code 集成真 Shell 面板）**：底部可拖拽抽屉直接复用 xterm.js + node-pty，支持多 Tab 与 cwd 跟随
- **B（独立终端标签页）**：把终端放进顶部视图 Tab，和对话流互斥切换
- **C（保留现有只读输出）**：不新增交互式 Shell，仅保留跳转外部终端

回 122 A / 122 B / 122 C 就行。`;

const REAL_CHAT_BULLET_DOT_MARKDOWN = `#122 桌面端终端怎么接？

• A（推荐）：类比 VS Code 集成真 Shell 面板 —— 底部抽屉直接开真 Shell
• B（独立页面）：单独开终端标签页
• C（只保留快捷键）：继续用外部终端

回 122 A / 122 B / 122 C 就行`;

const REAL_DECISION_121_QUESTION =
  '桌面端默认终端面板形态？A（推荐）类比 VS Code 底部集成真 Shell 面板，支持浅色/深色双主题 / B 独立标签页 / C 悬浮弹窗';

function makeTurn(
  turnId: string,
  role: 'user' | 'assistant' | 'system',
  markdown: string,
): Turn {
  return {
    turn_id: turnId,
    role,
    timestamp: '14:05:00',
    blocks: [
      {
        block_index: 0,
        type: 'markdown',
        raw_markdown: markdown,
      },
    ],
  };
}

describe('choiceExtractor deterministic parser & anti-false-positive guardrails', () => {
  it('parses real #122 secretary Markdown list with recommended badge, concise titles, and decision number', () => {
    const parsed = extractChatChoices(REAL_CHAT_122_MARKDOWN);
    expect(parsed).not.toBeNull();
    expect(parsed!.decisionNumber).toBe(122);
    expect(parsed!.keyKind).toBe('letter');
    expect(parsed!.choices).toHaveLength(3);

    expect(parsed!.choices[0]).toMatchObject({
      key: 'A',
      label: '类比 VS Code 集成真 Shell 面板',
      recommended: true,
    });
    expect(parsed!.choices[0].fullText).toContain('xterm.js + node-pty');

    expect(parsed!.choices[1]).toMatchObject({
      key: 'B',
      label: '独立终端标签页',
      recommended: false,
    });

    expect(parsed!.choices[2]).toMatchObject({
      key: 'C',
      label: '保留现有只读输出',
      recommended: false,
    });
    expect(formatQuickChoiceReply(parsed!.decisionNumber, 'A')).toBe('122 A');
  });

  it('supports bullet dot (•), asterisk (*), full-width paren (A）), colon (A:), and English (Recommended)', () => {
    const dotParsed = extractChatChoices(REAL_CHAT_BULLET_DOT_MARKDOWN);
    expect(dotParsed).not.toBeNull();
    expect(dotParsed!.decisionNumber).toBe(122);
    expect(dotParsed!.choices.map((c) => c.key)).toEqual(['A', 'B', 'C']);
    expect(dotParsed!.choices[0].recommended).toBe(true);
    expect(dotParsed!.choices[0].label).toBe('类比 VS Code 集成真 Shell 面板');

    const enParsed = extractChatChoices(
      `Which deployment strategy do you prefer?\n* A. Blue-green rollout (Recommended): instant rollback with zero downtime\n* B. Rolling update: lower resource footprint\n* C. Canary release: gradual 5% ramp`,
    );
    expect(enParsed).not.toBeNull();
    expect(enParsed!.decisionNumber).toBeUndefined();
    expect(enParsed!.choices).toHaveLength(3);
    expect(enParsed!.choices[0]).toMatchObject({
      key: 'A',
      label: 'Blue-green rollout',
      recommended: true,
    });
    expect(enParsed!.choices[1]).toMatchObject({
      key: 'B',
      label: 'Rolling update',
      recommended: false,
    });

    const parenParsed = extractChatChoices(
      `你倾向哪种策略？\nA）优先保证稳定性（推荐）\nB）激进重构`,
    );
    expect(parenParsed).not.toBeNull();
    expect(parenParsed!.choices.map((c) => c.key)).toEqual(['A', 'B']);
    expect(parenParsed!.choices[0].recommended).toBe(true);
    expect(parenParsed!.choices[0].label).toBe('优先保证稳定性');
  });

  it('truncates overly long option labels cleanly with ellipsis while preserving fullText tooltip', () => {
    const longDesc =
      '这是一个非常非常非常长并且包含很多背景细节与技术实现步骤的方案说明文本用于验证自动截断逻辑是否正常';
    const parsed = extractChatChoices(
      `请选择一个方案？\n- A（推荐）：${longDesc}\n- B：简单方案`,
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.choices[0].label.endsWith('…')).toBe(true);
    expect(parsed!.choices[0].label.length).toBeLessThan(longDesc.length);
    expect(parsed!.choices[0].fullText).toContain(longDesc);
  });

  it('parses decision queue #121 slash-separated A/B/C format without breaking internal slashes (浅色/深色)', () => {
    const parsed = extractDecisionCardChoices(REAL_DECISION_121_QUESTION);
    expect(parsed).not.toBeNull();
    expect(parsed!.keyKind).toBe('letter');
    expect(parsed!.choices).toHaveLength(3);

    expect(parsed!.choices[0]).toMatchObject({
      key: 'A',
      recommended: true,
    });
    expect(parsed!.choices[0].fullText).toContain('浅色/深色双主题');
    expect(parsed!.choices[1]).toMatchObject({
      key: 'B',
      label: '独立标签页',
      recommended: false,
    });
    expect(parsed!.choices[2]).toMatchObject({
      key: 'C',
      label: '悬浮弹窗',
      recommended: false,
    });
  });

  it('parses numbered decision queue choices (1. ... / 2. ... / 3. ...) without needing a question mark', () => {
    const parsed = extractDecisionCardChoices(
      '缓存过期策略：1. 14 天自动归档（推荐） / 2. 30 天归档 / 3. 永不过期',
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.keyKind).toBe('number');
    expect(parsed!.choices.map((c) => c.key)).toEqual(['1', '2', '3']);
    expect(parsed!.choices[0].recommended).toBe(true);
    expect(parsed!.choices[0].label).toBe('14 天自动归档');
  });

  it('ignores PR #N numbers, URL #N fragments, and preserves negated recommended markers without corrupting labels', () => {
    const parsed = extractChatChoices(
      `PR #71 已合入（见 https://example.com/#999 ），接下来有两个方向，你选哪个？\n- A：直接重写（不推荐，风险高）\n- B（不太推荐）：暂停迭代\n- C（推荐）：渐进式重构`,
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.decisionNumber).toBeUndefined();
    expect(parsed!.choices[0].recommended).toBe(false);
    expect(parsed!.choices[0].label).toContain('不推荐');
    expect(parsed!.choices[1].recommended).toBe(false);
    expect(parsed!.choices[2].recommended).toBe(true);

    // CRLF fenced code block should not swallow subsequent choices or trigger false positives
    expect(
      extractChatChoices(
        `为什么这段报错？\r\n\`\`\`ts\r\nA: 'foo',\r\nB: 'bar',\r\n\`\`\`\r\n请帮看下`,
      ),
    ).toBeNull();
  });

  it('prefers inline A/B/C decision choices over numbered background details on decision cards', () => {
    const parsed = extractDecisionCardChoices(REAL_DECISION_121_QUESTION, [
      '1. 当前无内置终端面板',
      '2. 需要兼容深浅双主题',
    ]);
    expect(parsed).not.toBeNull();
    expect(parsed!.keyKind).toBe('letter');
    expect(parsed!.choices.map((c) => c.key)).toEqual(['A', 'B', 'C']);
    expect(parsed!.choices[0].recommended).toBe(true);
  });

  it('strictly rejects non-question enumerations, code blocks, non-consecutive letters, URL ?, and English article "A "', () => {
    // 1. Plain technical enumeration (no asking/choice semantics)
    expect(
      extractChatChoices(
        `本次架构重构涵盖三个模块：\n- A. 认证鉴权层\n- B. 缓存与存储层\n- C. 日志指标收集`,
      ),
    ).toBeNull();

    // 2. Options only inside a fenced code block (even with a question mark outside)
    expect(
      extractChatChoices(
        `为什么这段配置报错？\n\`\`\`ts\nconst cfg = {\n  A: 'foo',\n  B: 'bar',\n};\n\`\`\``,
      ),
    ).toBeNull();

    // 3. Non-consecutive letters (A, B, D)
    expect(
      extractChatChoices(
        `你选哪个方案？\n- A. 方案一\n- B. 方案二\n- D. 方案四`,
      ),
    ).toBeNull();

    // 4. Not starting from A (B, C)
    expect(
      extractChatChoices(
        `Which one should we pick?\n- B. Second\n- C. Third`,
      ),
    ).toBeNull();

    // 5. URL query string `?` must NOT create false question intent
    expect(
      extractChatChoices(
        `详情见 https://example.com/report?id=42 ：\n- A. 已完成前端构建\n- B. 已完成单测验证`,
      ),
    ).toBeNull();

    // 6. English article "- A user..." must NOT match as option A
    expect(
      extractChatChoices(
        `Did you see these edge cases?\n- A user can login twice\n- B token expires early`,
      ),
    ).toBeNull();

    // 7. Numbered list in chat bubble with a closing question must NOT falsely show A/B buttons
    expect(
      extractChatChoices(
        `我做了三件事：\n1. 修复了路由\n2. 补了测试\n3. 跑通构建\n\n还有什么需要补充的吗？`,
      ),
    ).toBeNull();

    // 8. Bare reply instruction without option bodies must NOT produce bogus options
    expect(extractChatChoices(`请确认，回 122 A / 122 B / 122 C 就行。`)).toBeNull();
  });
});

describe('Chat Bubble & RightInspector Quick Choice Buttons UX', () => {
  beforeEach(() => {
    localStorage.clear();
    useI18nStore.getState().setLocale('zh-CN');
    useReviewStore.getState().resetAll();
    useWorkbenchStore.setState({
      focusOnly: false,
      memoryInsightsOpen: false,
      simModalOpen: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders quick choice buttons on the latest unanswered assistant bubble, highlights recommended, sends "122 A" with double-click lock, and hides after user replies', async () => {
    const serverId = 'srv-quick';
    const sessionName = 'secretary';
    let resolveSend!: () => void;
    const sendSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );

    useWorkbenchStore.setState({
      selectedServerId: serverId,
      activeSessionName: sessionName,
      sendMessage: sendSpy as unknown as typeof useWorkbenchStore.getState extends () => infer S
        ? S extends { sendMessage: infer F }
          ? F
          : never
        : never,
      turnsCache: {
        [sessionCacheKey(serverId, sessionName)]: {
          session: sessionName,
          engine: 'claude',
          turns: [],
          tui_state: { status: 'idle', prompt_dialog: null },
        },
      },
    });

    const initialTurns: Turn[] = [
      makeTurn('u-1', 'user', '桌面端终端怎么设计？'),
      makeTurn('a-1', 'assistant', REAL_CHAT_122_MARKDOWN),
    ];

    const { rerender } = render(
      <StreamView
        serverId={serverId}
        sessionName={sessionName}
        turns={initialTurns}
      />,
    );

    const group = screen.getByTestId('chat-quick-choices');
    expect(group).toHaveAttribute('data-decision-number', '122');

    const buttons = within(group).getAllByRole('button');
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveClass('recommended');
    expect(buttons[0]).toHaveAttribute('data-recommended', 'true');
    expect(buttons[0]).toHaveTextContent('A');
    expect(buttons[0]).toHaveTextContent('类比 VS Code 集成真 Shell 面板');
    expect(buttons[0]).toHaveTextContent('推荐');
    expect(buttons[0].getAttribute('title')).toContain('xterm.js + node-pty');

    expect(buttons[1]).not.toHaveClass('recommended');
    expect(buttons[1]).toHaveTextContent('B');
    expect(buttons[1]).toHaveTextContent('独立终端标签页');

    // Click A twice rapidly -> anti-double-click lock sends only once
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[0]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('122 A');
    expect(buttons[0]).toBeDisabled();
    expect(buttons[1]).toBeDisabled();
    expect(screen.getByTestId('chat-quick-choice-status')).toHaveTextContent(
      '正在发送 122 A...',
    );

    // Resolve send -> submitted state shown
    resolveSend();
    await waitFor(() => {
      expect(screen.getByTestId('chat-quick-choice-status')).toHaveTextContent(
        '已发送 122 A',
      );
    });
    expect(buttons[0]).toHaveClass('submitted');

    // Once user turn arrives (replied), quick choices disappear cleanly
    rerender(
      <StreamView
        serverId={serverId}
        sessionName={sessionName}
        turns={[...initialTurns, makeTurn('u-2', 'user', '122 A')]}
      />,
    );
    expect(screen.queryByTestId('chat-quick-choices')).not.toBeInTheDocument();
  });

  it('sends bare "B" when chat message has no decision number, and hides when native AskQuestionDialog is active', async () => {
    const serverId = 'srv-no-num';
    const sessionName = 'secretary';
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    const key = sessionCacheKey(serverId, sessionName);

    useWorkbenchStore.setState({
      selectedServerId: serverId,
      activeSessionName: sessionName,
      sendMessage: sendSpy as never,
      turnsCache: {
        [key]: {
          session: sessionName,
          engine: 'claude',
          turns: [],
          tui_state: { status: 'idle', prompt_dialog: null },
        },
      },
    });

    const turns = [
      makeTurn(
        'a-plain',
        'assistant',
        `你更倾向哪种主题默认设置？\n- **A（推荐）**：跟随系统自动切换\n- **B**：固定深色模式`,
      ),
    ];

    const { rerender } = render(
      <StreamView serverId={serverId} sessionName={sessionName} turns={turns} />,
    );

    const group = screen.getByTestId('chat-quick-choices');
    const btnB = within(group).getByRole('button', { name: /选择 B/ });
    fireEvent.click(btnB);
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith('B');
    });

    // When native AskQuestionDialog is active, bubble quick choices must NOT conflict
    const activeQuestionDialog: TuiPromptDialog = {
      kind: 'question',
      title: '你更倾向哪种主题默认设置？',
      command_or_detail: '',
      options: [
        { label: '跟随系统', keys: ['Enter'], index: 0 },
        { label: '固定深色', keys: ['Down', 'Enter'], index: 1 },
      ],
    };
    act(() => {
      useWorkbenchStore.setState((s) => ({
        turnsCache: {
          ...s.turnsCache,
          [key]: {
            ...s.turnsCache[key]!,
            tui_state: {
              status: 'waiting_permission',
              prompt_dialog: activeQuestionDialog,
            },
          },
        },
      }));
    });

    rerender(
      <StreamView serverId={serverId} sessionName={sessionName} turns={turns} />,
    );
    expect(screen.queryByTestId('chat-quick-choices')).not.toBeInTheDocument();
  });

  it('does NOT render quick choices on earlier historical assistant messages or non-question lists', () => {
    const serverId = 'srv-hist';
    const sessionName = 'secretary';

    useWorkbenchStore.setState({
      selectedServerId: serverId,
      activeSessionName: sessionName,
      turnsCache: {
        [sessionCacheKey(serverId, sessionName)]: {
          session: sessionName,
          engine: 'claude',
          turns: [],
          tui_state: { status: 'idle', prompt_dialog: null },
        },
      },
    });

    const turns: Turn[] = [
      makeTurn('a-old', 'assistant', REAL_CHAT_122_MARKDOWN),
      makeTurn('u-ans', 'user', '122 A'),
      makeTurn(
        'a-summary',
        'assistant',
        `好的，已完成三项任务：\n- A. 建好分支\n- B. 写完代码\n- C. 跑通测试`,
      ),
    ];

    render(
      <StreamView serverId={serverId} sessionName={sessionName} turns={turns} />,
    );
    expect(screen.queryByTestId('chat-quick-choices')).not.toBeInTheDocument();
  });

  it('renders compact A/B/C quick decision buttons inside RightInspector #121 card above custom input and calls decideQueueItem(serverId, 121, "A")', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('决策队列')).toBeInTheDocument();
    });

    const client = getDaemonClient('demo-syd')!;
    const decideSpy = vi
      .spyOn(client, 'decideQueueItem')
      .mockResolvedValue({ ok: true });

    const decision121: DecisionItem = {
      id: 'q-121',
      number: 121,
      status: 'pending',
      section: '待答',
      worker: 'as-vscode-shell-drawer',
      question: REAL_DECISION_121_QUESTION,
      details: [],
      options: [],
    };

    // Inject #121 (unstructured single-line slash options) into demo-syd state
    useWorkbenchStore.setState((s) => {
      const entry = s.servers['demo-syd']!;
      return {
        servers: {
          ...s.servers,
          'demo-syd': {
            ...entry,
            state: {
              ...entry.state!,
              decisions: [decision121, ...(entry.state?.decisions ?? [])],
            },
          },
        },
      };
    });

    const quickGroup = await screen.findByTestId('decision-quick-choices-121');
    const btns = within(quickGroup).getAllByRole('button');
    expect(btns).toHaveLength(3);

    expect(btns[0]).toHaveClass('recommended');
    expect(btns[0]).toHaveAttribute('data-choice-key', 'A');
    expect(btns[0]).toHaveTextContent('A');
    expect(btns[0]).toHaveTextContent('推荐');
    expect(btns[0].getAttribute('title')).toContain('浅色/深色双主题');

    expect(btns[1]).toHaveAttribute('data-choice-key', 'B');
    expect(btns[1].getAttribute('title')).toContain('独立标签页');
    expect(btns[2]).toHaveAttribute('data-choice-key', 'C');

    // Verify quick choice group is rendered BEFORE the custom decision input row in the same card
    const card = quickGroup.closest('.decision-card') as HTMLElement;
    expect(card).toBeTruthy();
    const customInput = within(card).getByPlaceholderText('自定义决策意见...');
    expect(
      Boolean(
        quickGroup.compareDocumentPosition(customInput) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // Clicking [ A 推荐 ] calls client.decideQueueItem(121, 'A') directly
    fireEvent.click(btns[0]);
    await waitFor(() => {
      expect(decideSpy).toHaveBeenCalledTimes(1);
      expect(decideSpy).toHaveBeenCalledWith(121, 'A');
    });
  });

  it('preserves existing structured item.options without rendering duplicate quick choices, and keeps custom input functional', async () => {
    const serverId = 'srv-struct';
    const decideSpy = vi.fn().mockResolvedValue(undefined);
    useWorkbenchStore.setState({
      activeServerId: serverId,
      selectedServerId: serverId,
      serverOrder: [serverId],
      activeSessionName: 'secretary',
      rightInspectorOpen: true,
      decideQueueItem: decideSpy as never,
      servers: {
        [serverId]: {
          profile: {
            id: serverId,
            name: 'local',
            kind: 'local',
            url: 'http://127.0.0.1:17830',
            token: 't',
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: serverId,
              hostname: 'localhost',
              platform: 'linux',
              version: '1.0.0',
              home: '/tmp',
            },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'claude',
                status: 'idle',
                dir: '/tmp',
              },
            ],
            decisions: [
              {
                id: 'q-125',
                number: 125,
                status: 'pending',
                question: '选哪个方案？A（推荐）方案一 / B 方案二',
                details: [],
                options: [
                  { label: 'A', description: '结构化方案一', recommended: true },
                  { label: 'B', description: '结构化方案二', recommended: false },
                ],
              },
            ],
            todos: [],
            reminders: [],
            updated_at: new Date().toISOString(),
          },
        },
      },
    });

    render(<RightInspector />);
    expect(screen.queryByTestId('decision-quick-choices-125')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /结构化方案一/ })).toBeInTheDocument();

    const customInput = screen.getByPlaceholderText('自定义决策意见...');
    fireEvent.change(customInput, { target: { value: '自定义折中方案' } });
    fireEvent.keyDown(customInput, { key: 'Enter' });
    await waitFor(() => {
      expect(decideSpy).toHaveBeenCalledWith(serverId, 125, '自定义折中方案');
    });
  });

  it('aligns all quickChoice.* i18n keys across zh-CN, en, fr, and ru and renders localized labels', () => {
    const localeIds: BuiltinLocaleId[] = ['zh-CN', 'en', 'fr', 'ru'];
    const quickKeys = Object.keys(BUILTIN_MESSAGES['zh-CN'])
      .filter((k) => k.startsWith('quickChoice.'))
      .sort();

    expect(quickKeys.length).toBeGreaterThanOrEqual(9);
    expect(BUILTIN_LOCALES.map((l) => l.id)).toEqual(localeIds);

    for (const loc of localeIds) {
      for (const k of quickKeys) {
        expect(
          BUILTIN_MESSAGES[loc][k],
          `missing ${loc}:${k}`,
        ).toBeTruthy();
      }
    }

    // Verify English rendering in RightInspector decision quick choices
    useI18nStore.getState().setLocale('en');
    const serverId = 'srv-i18n';
    useWorkbenchStore.setState({
      activeServerId: serverId,
      selectedServerId: serverId,
      serverOrder: [serverId],
      activeSessionName: 'secretary',
      rightInspectorOpen: true,
      servers: {
        [serverId]: {
          profile: {
            id: serverId,
            name: 'local',
            kind: 'local',
            url: 'http://127.0.0.1:17830',
            token: 't',
          },
          connectionStatus: 'connected',
          state: {
            server: {
              server_id: serverId,
              hostname: 'localhost',
              platform: 'linux',
              version: '1.0.0',
              home: '/tmp',
            },
            sessions: [
              {
                name: 'secretary',
                role: 'secretary',
                engine: 'claude',
                status: 'idle',
                dir: '/tmp',
              },
            ],
            decisions: [
              {
                id: 'q-99',
                number: 99,
                status: 'pending',
                question:
                  'Choose theme mode: A (Recommended) Auto system / B Dark only',
                details: [],
                options: [],
              },
            ],
            todos: [],
            reminders: [],
            updated_at: new Date().toISOString(),
          },
        },
      },
    });

    render(<RightInspector />);
    const group = screen.getByTestId('decision-quick-choices-99');
    expect(group).toHaveAttribute('aria-label', 'Quick decision choices');
    expect(within(group).getByText('Recommended')).toBeInTheDocument();
  });
});
