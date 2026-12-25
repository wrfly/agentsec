import { beforeEach, describe, expect, it } from 'vitest';
import {
  getAllVisibleSessions,
  sessionCacheKey,
  useWorkbenchStore,
} from '../src/store/workbenchStore';

describe('workbenchStore', () => {
  beforeEach(async () => {
    localStorage.clear();
    await useWorkbenchStore.getState().enterDemoMode();
  });

  it('boots single-secretary demo workbench including --host remote worker nodes', () => {
    const s = useWorkbenchStore.getState();
    expect(s.mode).toBe('demo');
    expect(s.serverOrder).toEqual(['demo-syd']);
    expect(s.activeServerId).toBe('demo-syd');
    expect(s.selectedServerId).toBe('demo-syd');

    const allSessions = getAllVisibleSessions(s.servers, s.serverOrder, s.activeServerId);
    expect(allSessions.length).toBeGreaterThanOrEqual(5);
    expect(allSessions.some((x) => x.session.host === 'tokyo-build-02')).toBe(true);
  });

  it('supports Dive into Workers breadcrumb stack and Esc popBreadcrumb', async () => {
    const store = useWorkbenchStore.getState();
    expect(store.navStack).toEqual([{ serverId: 'demo-syd', sessionName: 'secretary' }]);

    await store.diveIntoWorker('demo-syd', 'as-tmux-core');
    await useWorkbenchStore.getState().diveIntoWorker('demo-syd', 'as-tmux-cc-parser');

    expect(useWorkbenchStore.getState().navStack).toEqual([
      { serverId: 'demo-syd', sessionName: 'secretary' },
      { serverId: 'demo-syd', sessionName: 'as-tmux-core' },
      { serverId: 'demo-syd', sessionName: 'as-tmux-cc-parser' },
    ]);
    expect(useWorkbenchStore.getState().activeSessionName).toBe('as-tmux-cc-parser');

    const popped = await useWorkbenchStore.getState().popBreadcrumb();
    expect(popped).toBe(true);
    expect(useWorkbenchStore.getState().activeSessionName).toBe('as-tmux-core');

    await useWorkbenchStore.getState().jumpBreadcrumb(0);
    expect(useWorkbenchStore.getState().activeSessionName).toBe('secretary');
    expect(useWorkbenchStore.getState().navStack).toHaveLength(1);
  });

  it('handles permission dialog tui-action and decision queue resolution', async () => {
    await useWorkbenchStore.getState().diveIntoWorker('demo-syd', 'as-tmux-core');
    const key = sessionCacheKey('demo-syd', 'as-tmux-core');
    expect(useWorkbenchStore.getState().turnsCache[key]?.tui_state.prompt_dialog).toBeTruthy();

    await useWorkbenchStore.getState().sendTuiAction(['1']);
    expect(useWorkbenchStore.getState().turnsCache[key]?.tui_state.prompt_dialog).toBeNull();

    const beforeDecisions = useWorkbenchStore.getState().servers['demo-syd'].state!.decisions.length;
    await useWorkbenchStore.getState().decideQueueItem('demo-syd', 14, 'A. 14 天后自动归档');
    const afterDecisions = useWorkbenchStore.getState().servers['demo-syd'].state!.decisions.length;
    expect(afterDecisions).toBe(beforeDecisions - 1);
  });

  it('ingests live WebSocket events for turn.appended and tui.dialog', () => {
    const key = sessionCacheKey('demo-syd', 'secretary');
    const beforeCount = useWorkbenchStore.getState().turnsCache[key].turns.length;

    useWorkbenchStore.getState().handleWsEvent('demo-syd', {
      id: 901,
      type: 'turn.appended',
      session: 'secretary',
      payload: {
        turn: {
          turn_id: 'ws-live-1',
          role: 'assistant',
          timestamp: '14:15:00',
          blocks: [{ block_index: 0, type: 'markdown', raw_markdown: 'Live WS update!' }],
        },
      },
    });

    expect(useWorkbenchStore.getState().turnsCache[key].turns.length).toBe(beforeCount + 1);

    useWorkbenchStore.getState().handleWsEvent('demo-syd', {
      id: 902,
      type: 'tui.dialog',
      session: 'secretary',
      payload: {
        dialog: {
          kind: 'confirm',
          title: '确认部署？',
          command_or_detail: 'deploy --env staging',
          options: [{ label: '继续', keys: ['y'] }],
        },
      },
    });

    expect(useWorkbenchStore.getState().turnsCache[key].tui_state.prompt_dialog?.title).toBe(
      '确认部署？',
    );
  });

  it('creates and cancels reminders via workbenchStore actions', async () => {
    const before = useWorkbenchStore.getState().servers['demo-syd'].state!.reminders;
    expect(before.map((r) => r.id)).toEqual(['r147', 'r148']);

    await useWorkbenchStore.getState().createReminder('demo-syd', {
      when: '+1h',
      target: 'secretary',
      text: '检查 CI 状态',
      every: '1d',
    });

    const afterCreate = useWorkbenchStore.getState().servers['demo-syd'].state!.reminders;
    expect(afterCreate).toHaveLength(3);
    const created = afterCreate[afterCreate.length - 1];
    expect(created.id).toBe('r149');
    expect(created.every).toBe('1d');
    expect(created.text).toBe('检查 CI 状态');

    await useWorkbenchStore.getState().cancelReminder('demo-syd', 'r147');
    const afterCancel = useWorkbenchStore.getState().servers['demo-syd'].state!.reminders;
    expect(afterCancel.map((r) => r.id)).toEqual(['r148', 'r149']);
  });
});
