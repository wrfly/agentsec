import React, { useState } from 'react';
import { FlaskConical, PlusCircle, X } from 'lucide-react';
import { useWorkbenchStore } from '../store/workbenchStore';

export const SpawnWorkerModal: React.FC = () => {
  const {
    spawnModalOpen,
    setSpawnModalOpen,
    setSimModalOpen,
    spawnSession,
    activeSessionName,
  } = useWorkbenchStore();

  const [name, setName] = useState('');
  const [dir, setDir] = useState('');
  const [engine, setEngine] = useState('claude');
  const [host, setHost] = useState('');
  const [discuss, setDiscuss] = useState(false);
  const [task, setTask] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!spawnModalOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !task.trim()) return;
    setSubmitting(true);
    try {
      await spawnSession({
        name: name.trim(),
        dir: dir.trim() || undefined,
        engine,
        host: host.trim() || undefined,
        discuss,
        delegated_by: activeSessionName,
        task: task.trim(),
      });
      setName('');
      setTask('');
      setSpawnModalOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="派发新 Worker"
      onClick={() => setSpawnModalOpen(false)}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="sidebar-title-row">
          <div className="sidebar-title" style={{ fontSize: 15 }}>
            <PlusCircle size={16} />
            <span>派发新 Worker</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setSpawnModalOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <label className="field-label">
              <span>Worker 名称</span>
              <input
                className="input mono"
                placeholder="fix-auth-race"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>
            <label className="field-label">
              <span>Agent 引擎</span>
              <select
                className="input"
                value={engine}
                onChange={(e) => setEngine(e.target.value)}
              >
                <option value="claude">claude</option>
                <option value="agy">agy</option>
                <option value="codex">codex</option>
                <option value="cursor">cursor</option>
              </select>
            </label>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
            <label className="field-label">
              <span>工作目录（留空自动分配）</span>
              <input
                className="input mono"
                placeholder="/home/dev/github/claudesec-wt-..."
                value={dir}
                onChange={(e) => setDir(e.target.value)}
              />
            </label>
            <label className="field-label">
              <span>--host 远端节点（可选）</span>
              <input
                className="input mono"
                placeholder="tokyo-build-02"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            </label>
          </div>

          <label className="field-label">
            <span>任务书</span>
            <textarea
              className="composer-textarea"
              style={{ minHeight: 88 }}
              placeholder="描述目标、约束与验收标准..."
              value={task}
              onChange={(e) => setTask(e.target.value)}
              required
            />
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={discuss}
              onChange={(e) => setDiscuss(e.target.checked)}
            />
            <span>以讨论模式（--discuss）启动</span>
          </label>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setSpawnModalOpen(false);
                setSimModalOpen(true);
              }}
            >
              <FlaskConical size={13} style={{ color: 'var(--green)' }} />
              <span>🧪 零订阅模拟演练</span>
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn" onClick={() => setSpawnModalOpen(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? '派发中...' : '创建并下钻'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
