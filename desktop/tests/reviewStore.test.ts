import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockServerAdapter } from '../src/api/mockAdapter';
import { buildCommentAnchor } from '../src/review/anchoring';
import {
  buildReviewSubmitPayload,
  formatCircledNumber,
  useReviewStore,
} from '../src/review/reviewStore';

describe('Review Draft Store & batch submission', () => {
  beforeEach(() => {
    localStorage.clear();
    useReviewStore.getState().resetAll();
  });

  it('adds, edits, removes, and persists multi-point annotations across sessions', () => {
    const anchor1 = buildCommentAnchor({
      sourceType: 'turn',
      fullText: 'First paragraph about SSH tunnel pooling.',
      startOffset: 22,
      endOffset: 40,
      turnId: 't1',
      blockIndex: 0,
      sectionHeading: 'SSH 隧道池',
    });
    const anchor2 = buildCommentAnchor({
      sourceType: 'git_diff',
      fullText: '+ self._send_control("refresh-client -f pause-after=1")',
      startOffset: 2,
      endOffset: 55,
      filePath: 'core/tmux_cc.py',
      lineStart: 118,
      lineEnd: 118,
    });

    expect(anchor1.source_type).toBe('turn');
    expect(anchor1.quote.exact).toBe('SSH tunnel pooling');
    expect(anchor2.line_start).toBe(118);
    expect(anchor2.line_end).toBe(118);

    const store = useReviewStore.getState();
    const item1 = store.addItem('demo-syd', 'as-tmux-core', anchor1, '加一个重连退避上限');
    const item2 = store.addItem('demo-syd', 'as-tmux-core', anchor2, '确认 tmux 3.2 兼容');

    expect(item1.index).toBe(1);
    expect(item2.index).toBe(2);
    expect(formatCircledNumber(1)).toBe('①');
    expect(formatCircledNumber(2)).toBe('②');

    // Add a separate draft on another session to verify isolation
    store.addItem('demo-local', 'secretary', anchor1, '本地会话独立草稿');

    // Verify localStorage persistence
    const persistedRaw = localStorage.getItem('agentsec.review.drafts.v1');
    expect(persistedRaw).toBeTruthy();
    const persisted = JSON.parse(persistedRaw!);
    expect(persisted['demo-syd::as-tmux-core'].items).toHaveLength(2);
    expect(persisted['demo-local::secretary'].items).toHaveLength(1);

    // Update & remove first item, verify renumbering
    store.updateItem('demo-syd', 'as-tmux-core', item2.id, '确认 tmux 3.2+ 均支持 pause-after');
    store.removeItem('demo-syd', 'as-tmux-core', item1.id);

    const draft = useReviewStore.getState().getDraft('demo-syd', 'as-tmux-core');
    expect(draft.items).toHaveLength(1);
    expect(draft.items[0].index).toBe(1);
    expect(draft.items[0].comment).toBe('确认 tmux 3.2+ 均支持 pause-after');
  });

  it('assembles direct and via_secretary payloads accurately and submits to DaemonClient', async () => {
    const adapter = new MockServerAdapter('demo-syd');
    const submitSpy = vi.spyOn(adapter, 'submitReview');

    const anchor = buildCommentAnchor({
      sourceType: 'report_file',
      fullText: 'Bind strictly to 127.0.0.1:0 for loopback forwarding.',
      startOffset: 0,
      endOffset: 28,
      filePath: '/docs/audit.md',
    });

    const store = useReviewStore.getState();
    store.addItem(
      'demo-syd',
      'as-stream-review',
      anchor,
      '补充 IPv6 [::1] 说明',
      [
        {
          id: 'att-42',
          filename: 'diagram.png',
          mime_type: 'image/png',
          remote_path: '/tmp/att-42.png',
        },
      ],
    );
    store.setSummaryNote('demo-syd', 'as-stream-review', '请同步更新安全文档');

    // Direct mode payload check (PR #37 wire contract)
    const directPayload = buildReviewSubmitPayload(
      useReviewStore.getState().getDraft('demo-syd', 'as-stream-review'),
      'as-stream-review',
    );
    expect(directPayload).toMatchObject({
      target_session: 'as-stream-review',
      route_mode: 'direct',
      summary_note: '请同步更新安全文档',
    });
    expect(directPayload.origin_session).toBeUndefined();
    expect(directPayload.items).toHaveLength(1);
    expect(directPayload.items[0].attachment_ids).toEqual(['att-42']);
    expect('attachments' in directPayload.items[0]).toBe(false);
    expect(directPayload.items[0].anchor.quote.exact).toContain('Bind strictly');
    expect('selector' in directPayload.items[0].anchor).toBe(false);

    // Switch to via_secretary and submit
    store.setRouteMode('demo-syd', 'as-stream-review', 'via_secretary');
    const res = await useReviewStore
      .getState()
      .submitDraft(adapter, 'demo-syd', 'as-stream-review');

    expect(res.ok).toBe(true);
    expect(res.routed_to).toBe('secretary');
    expect(submitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        target_session: 'as-stream-review',
        route_mode: 'via_secretary',
        origin_session: 'as-stream-review',
        summary_note: '请同步更新安全文档',
      }),
    );

    // Draft cleared after successful submission
    expect(useReviewStore.getState().getDraft('demo-syd', 'as-stream-review').items).toHaveLength(0);

    // Secretary turn stream received the routed review bundle
    const secTurns = await adapter.getSessionTurns('secretary');
    const lastTurn = secTurns.turns[secTurns.turns.length - 1];
    expect(lastTurn.blocks[0].raw_markdown).toContain('as-stream-review');
    expect(lastTurn.blocks[0].raw_markdown).toContain('补充 IPv6 [::1] 说明');
    expect(lastTurn.blocks[0].raw_markdown).toContain('att-42');
  });

  it('normalizes legacy turn_block / selector / line_range / attachments into PR #37 schema', () => {
    const legacyAnchor = {
      source_type: 'turn_block',
      turn_id: 'legacy-1',
      block_index: 2,
      line_range: [10, 14],
      selector: { exact: 'old quote', prefix: 'pre ', suffix: ' suf' },
    };
    const draft = {
      target_session: 'worker-a',
      route_mode: 'direct' as const,
      summary_note: '',
      updated_at: new Date().toISOString(),
      items: [
        {
          id: 'rev-legacy',
          index: 1,
          anchor: legacyAnchor as unknown as ReturnType<typeof buildCommentAnchor>,
          comment: 'migrate me',
          attachments: [
            { id: 'att-99', filename: 'a.png', mime_type: 'image/png' },
          ],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    };

    const payload = buildReviewSubmitPayload(draft);
    expect(payload.items[0].anchor).toMatchObject({
      source_type: 'turn',
      turn_id: 'legacy-1',
      block_index: 2,
      line_start: 10,
      line_end: 14,
      quote: { exact: 'old quote', prefix: 'pre ', suffix: ' suf' },
    });
    expect(payload.items[0].attachment_ids).toEqual(['att-99']);
  });
});
