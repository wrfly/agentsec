import React, { useEffect, useState } from 'react';
import { FlaskConical, Play, X } from 'lucide-react';
import { DaemonHttpError } from '../api/client';
import { useWorkbenchStore } from '../store/workbenchStore';
import type { SimEngine, SimScenario } from '../types/protocol';

const SIM_ENGINES: Array<{ id: SimEngine; label: string; desc: string }> = [
  { id: 'agy', label: 'agy', desc: 'Antigravity CLI' },
  { id: 'claude', label: 'claude', desc: 'Claude Code' },
  { id: 'codex', label: 'codex', desc: 'OpenAI Codex' },
  { id: 'cursor', label: 'cursor', desc: 'Cursor Agent' },
];

const SIM_SCENARIOS: Array<{
  id: SimScenario;
  title: string;
  desc: string;
  badge: string;
}> = [
  {
    id: 'claude_permission_gui_approve',
    title: '权限审批一键放行',
    desc: '触发 Bash 权限弹窗，测试注意力焦点栏 / 横幅零切换点击批准。',
    badge: '权限闭环',
  },
  {
    id: 'agy_trust_dialog',
    title: 'AGY 工作区信任弹窗',
    desc: '复现工作区 Trust 确认对话框，验证按键放行与状态自动恢复。',
    badge: '信任弹窗',
  },
  {
    id: 'inline_batch_review_roundtrip',
    title: '多处划词批注闭环',
    desc: '生成带 Markdown 与实时 Git Diff 的模拟会话，零成本验证批量批注回传。',
    badge: '划词批注',
  },
  {
    id: 'normal_lifecycle',
    title: '标准全生命周期 (DONE)',
    desc: '模拟完整派单 → 执行 → 完结 DONE，可直接体验一键收起已完结。',
    badge: '全闭环',
  },
  {
    id: 'api_retry_recovery',
    title: 'API 限流退避自愈',
    desc: '模拟 429 速率限制与静默退避重试恢复，验证零打扰巡航体验。',
    badge: '容错自愈',
  },
];

export const SimSandboxModal: React.FC = () => {
  const {
    simModalOpen,
    setSimModalOpen,
    selectedServerId,
    serverOrder,
    servers,
    runSimulation,
  } = useWorkbenchStore();

  const [engine, setEngine] = useState<SimEngine>('claude');
  const [scenario, setScenario] = useState<SimScenario>('claude_permission_gui_approve');
  const [customName, setCustomName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!simModalOpen) return;
    setErrorMsg('');
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setSimModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [simModalOpen, setSimModalOpen]);

  if (!simModalOpen) return null;

  const targetServerId = selectedServerId || serverOrder[0] || '';
  const serverName = servers[targetServerId]?.profile.name || targetServerId;

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetServerId) {
      setErrorMsg('当前没有可用服务器连接');
      return;
    }
    setSubmitting(true);
    setErrorMsg('');
    try {
      await runSimulation(targetServerId, {
        engine,
        scenario,
        name: customName.trim() || undefined,
      });
      setCustomName('');
      setSimModalOpen(false);
    } catch (err) {
      if (err instanceof DaemonHttpError && (err.status === 404 || err.status === 501)) {
        setErrorMsg(
          '当前节点后端尚未开启 /api/sim/run 零订阅模拟沙箱接口（HTTP 404），升级后端或切到演示模式即可立即演练。',
        );
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="零订阅模拟演练"
      onClick={() => setSimModalOpen(false)}
    >
      <div className="modal-card" style={{ width: 600 }} onClick={(e) => e.stopPropagation()}>
        <div className="sidebar-title-row">
          <div className="sidebar-title" style={{ fontSize: 15 }}>
            <FlaskConical size={16} style={{ color: 'var(--green)' }} />
            <span>🧪 零订阅全保真模拟沙箱</span>
            <span className="tag ok">$0 额度消耗</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="关闭模拟演练弹窗"
            onClick={() => setSimModalOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          在 <strong>{serverName}</strong> 上零成本发起高保真模拟会话（<code>POST /api/sim/run</code>），随时演练权限放行与多处划词批注闭环。
        </div>

        <form onSubmit={(e) => void handleRun(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field-label">
            <span>选择模拟引擎</span>
            <div className="sim-engine-grid" role="group" aria-label="模拟引擎">
              {SIM_ENGINES.map((eng) => (
                <button
                  key={eng.id}
                  type="button"
                  className={`sim-engine-btn ${engine === eng.id ? 'active' : ''}`}
                  aria-pressed={engine === eng.id}
                  onClick={() => setEngine(eng.id)}
                >
                  <strong className="mono">{eng.label}</strong>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{eng.desc}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="field-label">
            <span>选择标准演练剧本</span>
            <div className="sim-scenario-list" role="radiogroup" aria-label="标准演练剧本">
              {SIM_SCENARIOS.map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  role="radio"
                  aria-checked={scenario === sc.id}
                  className={`sim-scenario-card ${scenario === sc.id ? 'active' : ''}`}
                  onClick={() => setScenario(sc.id)}
                >
                  <div className="sidebar-title-row">
                    <span style={{ fontWeight: 600, fontSize: 12.8 }}>{sc.title}</span>
                    <div style={{ display: 'inline-flex', gap: 5 }}>
                      <span className="tag">{sc.badge}</span>
                      <span className="tag mono">{sc.id}</span>
                    </div>
                  </div>
                  <div style={{ fontSize: 11.8, color: 'var(--text-secondary)', textAlign: 'left' }}>
                    {sc.desc}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <label className="field-label">
            <span>自定义模拟会话名（可选，留空自动生成）</span>
            <input
              className="input mono"
              placeholder="sim-perm-check"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
            />
          </label>

          {errorMsg && (
            <div style={{ fontSize: 12, color: 'var(--red)' }} role="alert">
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={() => setSimModalOpen(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              <Play size={13} />
              <span>{submitting ? '启动演练中...' : '启动零订阅演练'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
