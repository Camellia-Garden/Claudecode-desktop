import type { EffortLevel, ModelOption, ModelSelection } from './types.js';

export const effortLevels: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const effortLabels: Record<EffortLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '特高',
  max: '最高',
};

export function validModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-z\d][a-z\d._:/()\[\] -]{0,159}$/i.test(value) &&
    !/sk-|key-|token|secret|bearer/i.test(value)
  );
}

export function parseModelSelection(value: unknown): ModelSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效模型选择');
  const { model, effort } = value as ModelSelection;
  if (model !== undefined && !validModelId(model)) throw new Error('无效模型 ID');
  if (effort !== undefined && !effortLevels.includes(effort)) throw new Error('无效推理档位');
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export function findModel(models: ModelOption[], model?: string) {
  return model
    ? models.find((item) => item.value === model || item.resolvedModel === model)
    : undefined;
}
