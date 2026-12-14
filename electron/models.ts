import { query, resolveSettings, type Query } from '@anthropic-ai/claude-agent-sdk';
import type { ModelCatalog, ModelOption } from '../shared/types.js';
import { effortLevels, validModelId } from '../shared/models.js';

// Uses only the currently configured endpoint. Never forward credentials on redirects
// and never expose endpoint URLs, headers or response diagnostics to the renderer.
export async function loadProviderModels(
  env: Record<string, string | undefined>,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<ModelOption[]> {
  const base = new URL(env.ANTHROPIC_BASE_URL!);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password)
    throw new Error('Invalid provider URL');
  base.search = '';
  base.hash = '';
  const prefix = base.pathname.replace(/\/+$/, '');
  const paths = /\/v1$/.test(prefix)
    ? [`${prefix}/models`]
    : [`${prefix}/v1/models`, `${prefix}/models`];
  const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' };
  const credential = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
  if (credential) headers.Authorization = `Bearer ${credential}`;
  if (!env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_API_KEY)
    headers['x-api-key'] = env.ANTHROPIC_API_KEY;
  for (const path of paths) {
    const url = new URL(base);
    url.pathname = path;
    const response = await request(url, { headers, signal, redirect: 'error' });
    if ([404, 405].includes(response.status)) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Model listing unavailable');
    }
    const body = await response.text();
    if (body.length > 2_000_000) throw new Error('Model listing too large');
    const parsed = JSON.parse(body);
    const data = Array.isArray(parsed) ? parsed : parsed.data;
    if (!Array.isArray(data)) throw new Error('Invalid model listing');
    const models: ModelOption[] = [];
    for (const item of data.slice(0, 1000)) {
      if (!item || !validModelId(item.id) || models.some((model) => model.value === item.id))
        continue;
      const effort = item.capabilities?.effort;
      models.push({
        value: item.id,
        displayName:
          typeof item.display_name === 'string' ? item.display_name.slice(0, 200) : item.id,
        description: '',
        effortLevels:
          effort?.supported === true
            ? effortLevels.filter((level) => effort[level]?.supported === true)
            : [],
      });
    }
    if (!models.length) continue;
    return models;
  }
  throw new Error('Model listing unavailable');
}

// An empty streaming input initializes CLI metadata without sending a user prompt.
// Only the model allowlist crosses IPC; account/configuration objects stay here.
export async function loadModelCatalog(
  cwd: string,
  executable: string,
  services = { query, resolveSettings },
  timeoutMs = 15_000,
): Promise<ModelCatalog> {
  const abortController = new AbortController();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let connection: Query | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const metadata = async (): Promise<ModelCatalog> => {
      const settings = await services.resolveSettings({
        cwd,
        settingSources: ['user', 'project', 'local'],
      });
      abortController.signal.throwIfAborted();
      const env = { ...process.env, ...settings.effective.env };
      const configured = env.ANTHROPIC_MODEL ?? settings.effective.model;
      const configuredModel = validModelId(configured) ? configured : undefined;
      const summary = { configuredModel, checkedAt: new Date().toISOString() };
      if (env.ANTHROPIC_BASE_URL) {
        const configuredModels: ModelOption[] = [];
        for (const name of ['', 'OPUS', 'SONNET', 'HAIKU']) {
          const value = name ? env[`ANTHROPIC_DEFAULT_${name}_MODEL`] : configuredModel;
          if (!validModelId(value) || configuredModels.some((item) => item.value === value))
            continue;
          const label = env[`ANTHROPIC_DEFAULT_${name}_MODEL_NAME`];
          configuredModels.push({
            value,
            displayName: validModelId(label) ? label : value,
            description: name ? `本机 ${name.toLowerCase()} 别名配置` : '本机配置中的模型',
            effortLevels: [],
          });
        }
        // A project may override the CLI endpoint. Do not send the user's
        // credentials to an address supplied by a repository.
        const user = await services.resolveSettings({ cwd, settingSources: ['user'] });
        const trusted = user.effective.env || {};
        const address = trusted.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL;
        if (address !== env.ANTHROPIC_BASE_URL) {
          return {
            ...summary,
            models: configuredModels,
            source: 'configured',
            warning: '项目的 API 地址与本机配置不同。仅显示已配置的模型，也可填写模型 ID。',
          };
        }
        try {
          const provider = trusted.ANTHROPIC_BASE_URL ? trusted : process.env;
          const models = await loadProviderModels(
            provider,
            AbortSignal.any([
              abortController.signal,
              AbortSignal.timeout(Math.min(8000, timeoutMs)),
            ]),
          );
          for (const model of configuredModels)
            if (!models.some((item) => item.value === model.value)) models.push(model);
          return { ...summary, models, source: 'provider' };
        } catch {
          return {
            ...summary,
            models: configuredModels,
            source: 'configured',
            warning:
              '第三方服务未返回可用的模型列表。当前仅显示本机已配置模型，也可填写服务支持的模型 ID。',
          };
        }
      }
      connection = services.query({
        prompt: (async function* () {
          await hold;
        })(),
        options: {
          cwd,
          pathToClaudeCodeExecutable: executable,
          settingSources: ['user', 'project', 'local'],
          persistSession: false,
          abortController,
        },
      });
      const raw = await connection!.supportedModels();
      const models: ModelOption[] = [];
      for (const item of raw) {
        if (!validModelId(item.value) || models.some((model) => model.value === item.value))
          continue;
        models.push({
          value: item.value,
          resolvedModel: validModelId(item.resolvedModel) ? item.resolvedModel : undefined,
          displayName: String(item.displayName || item.value).slice(0, 200),
          description: String(item.description || '').slice(0, 1000),
          effortLevels:
            item.supportsEffort === true && Array.isArray(item.supportedEffortLevels)
              ? effortLevels.filter((level) => item.supportedEffortLevels!.includes(level))
              : [],
        });
      }
      return {
        ...summary,
        models,
        source: 'cli',
      };
    };
    return await Promise.race([
      metadata(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('读取模型列表超时')), timeoutMs);
      }),
    ]);
  } catch {
    throw new Error(
      '无法读取 Claude Code 模型列表，请检查连接后重试；也可以使用本机配置或填写模型 ID。',
    );
  } finally {
    if (timer) clearTimeout(timer);
    release();
    connection?.close();
    abortController.abort();
  }
}
