import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import type { EffortLevel, ModelCatalog, ModelSelection, Session } from '../shared/types';
import { effortLabels, findModel } from '../shared/models';
import { Modal } from './components';

export function ModelPicker({
  projectId,
  session,
  onClose,
  onSave,
}: {
  projectId: string;
  session: Session | null;
  onClose: () => void;
  onSave: (selection: ModelSelection) => Promise<void>;
}) {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [model, setModel] = useState(session?.modelSelection?.model || '');
  const [effort, setEffort] = useState<EffortLevel | ''>(session?.modelSelection?.effort || '');
  const [custom, setCustom] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const load = async () => {
    const request = ++sequence.current;
    setLoading(true);
    setError('');
    try {
      const result = await window.desktop.listModels(projectId);
      if (request === sequence.current) setCatalog(result);
    } catch (cause) {
      if (request === sequence.current) {
        setCatalog(null);
        setError(cleanError(cause));
      }
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    return () => {
      ++sequence.current;
    };
  }, [projectId]);
  const selected = findModel(catalog?.models || [], model || catalog?.configuredModel || 'default');
  const levels = selected?.effortLevels || [];
  const customValue = custom || (!!model && !catalog?.models.some((item) => item.value === model));
  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await onSave({
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(effort && levels.includes(effort) ? { effort } : {}),
      });
      onClose();
    } catch (cause) {
      setError(cleanError(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      title="模型与推理档位"
      subtitle="选择按会话保存，从下一条消息生效。"
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <div className="model-picker">
        <div className="model-current">
          <span>
            {session?.status === 'running' || session?.status === 'waiting'
              ? '本轮实际模型'
              : '上轮实际模型'}
          </span>
          <strong>{session?.model || '尚未收到模型回复'}</strong>
          {session?.effort && (
            <span>
              实际档位：{effortLabels[session.effort]}（{session.effort}）
            </span>
          )}
          {session?.effort === null && <span>未使用推理档位</span>}
          {session?.model && session.effort === undefined && session.runModelSelection?.effort && (
            <span>
              所选档位为{effortLabels[session.runModelSelection.effort]}，CLI 未报告实际档位
            </span>
          )}
        </div>
        <div className="model-list-heading">
          <span>下一条消息</span>
          <button
            className="button secondary"
            disabled={loading || saving}
            onClick={() => void load()}
          >
            {loading ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            刷新模型列表
          </button>
        </div>
        <label>
          模型
          <select
            aria-label="选择模型"
            disabled={saving}
            value={customValue ? '__custom' : model}
            onChange={(event) => {
              const next = event.target.value;
              setCustom(next === '__custom');
              setModel(next === '__custom' ? model : next);
              setEffort('');
            }}
          >
            <option value="">
              跟随本机配置{catalog?.configuredModel ? `（${catalog.configuredModel}）` : ''}
            </option>
            {catalog?.models.map((item) => (
              <option key={item.value} value={item.value}>
                {item.displayName === item.value
                  ? item.value
                  : `${item.displayName}（${item.value}）`}
              </option>
            ))}
            <option value="__custom">自定义模型 ID…</option>
          </select>
        </label>
        {customValue && (
          <label>
            模型 ID
            <input
              aria-label="自定义模型 ID"
              value={model}
              disabled={saving}
              maxLength={160}
              placeholder="填写当前服务支持的模型 ID"
              onChange={(event) => {
                setModel(event.target.value);
                setEffort('');
              }}
            />
          </label>
        )}
        {selected?.description && <p className="model-description">{selected.description}</p>}
        {levels.length > 0 && (
          <label>
            推理档位
            <select
              aria-label="推理档位"
              value={levels.includes(effort as EffortLevel) ? effort : ''}
              disabled={saving || loading}
              onChange={(event) => setEffort(event.target.value as EffortLevel | '')}
            >
              <option value="">默认（由 Claude Code 决定）</option>
              {levels.map((level) => (
                <option key={level} value={level}>
                  {effortLabels[level]}（{level}）
                </option>
              ))}
            </select>
          </label>
        )}
        <p className="model-description">
          {catalog?.source === 'provider'
            ? '模型列表来自当前第三方 API。'
            : catalog?.source === 'configured'
              ? '沿用 CC Switch / Claude Code 的第三方 API 配置。'
              : '模型列表来自本机 Claude Code。'}
          服务是否支持该模型，以实际请求结果为准；未提供档位的模型使用默认设置。
        </p>
        {catalog?.warning && (
          <p className="model-description" role="status">
            {catalog.warning}
          </p>
        )}
        {error && (
          <p className="model-error" role="alert">
            {error}
          </p>
        )}
        <div className="model-actions">
          <button className="button secondary" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            className="button primary"
            disabled={saving || loading || (customValue && !model.trim())}
            onClick={() => void save()}
          >
            {saving ? '正在保存…' : '应用到此会话'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function cleanError(cause: unknown) {
  return (cause instanceof Error ? cause.message : String(cause)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    '',
  );
}
