import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelInfo, Query } from '@anthropic-ai/claude-agent-sdk';
import { loadModelCatalog, loadProviderModels } from '../electron/models.js';
import { findModel, parseModelSelection } from '../shared/models.js';

function services(raw: ModelInfo[], fail = false) {
  let closed = false;
  let parameters: Parameters<NonNullable<Parameters<typeof loadModelCatalog>[2]>['query']>[0];
  const api = {
    query: ((input: typeof parameters) => {
      parameters = input;
      return {
        supportedModels: async () => {
          if (fail) throw new Error('ANTHROPIC_AUTH_TOKEN=private-fixture');
          return raw;
        },
        close: () => {
          closed = true;
        },
      } as Query;
    }) as NonNullable<Parameters<typeof loadModelCatalog>[2]>['query'],
    resolveSettings: async () => ({
      effective: { model: 'custom-model', env: { ANTHROPIC_AUTH_TOKEN: 'private-fixture' } },
      provenance: {},
      sources: [],
    }),
  };
  return {
    api,
    get parameters() {
      return parameters!;
    },
    get closed() {
      return closed;
    },
  };
}

test('model catalog initializes without a prompt, projects only model metadata and closes CLI', async () => {
  const fixture = services([
    {
      value: 'opus',
      resolvedModel: 'claude-opus-test',
      displayName: 'Opus',
      description: '',
      supportsEffort: true,
      supportedEffortLevels: ['high', 'max'],
    },
    {
      value: 'custom-model',
      displayName: 'Custom',
      description: '',
      supportedEffortLevels: ['high'],
    },
    { value: 'legacy', displayName: 'Legacy', description: '', supportsEffort: true },
  ]);
  const catalog = await loadModelCatalog('fixture-dir', 'fixture-cli', fixture.api);
  assert.equal(typeof fixture.parameters.prompt, 'object');
  assert.equal(fixture.parameters.options?.persistSession, false);
  assert.deepEqual(fixture.parameters.options?.settingSources, ['user', 'project', 'local']);
  assert.equal(fixture.closed, true);
  assert.equal(fixture.parameters.options?.abortController?.signal.aborted, true);
  assert.equal(catalog.configuredModel, 'custom-model');
  assert.deepEqual(
    catalog.models.map((model) => model.effortLevels),
    [['high', 'max'], [], []],
  );
  assert.equal(findModel(catalog.models, 'claude-opus-test')?.value, 'opus');
  assert.doesNotMatch(JSON.stringify(catalog), /private-fixture|AUTH_TOKEN/);
});

test('catalog errors and timeouts clean up the CLI and do not expose raw diagnostics', async () => {
  const failed = services([], true);
  await assert.rejects(loadModelCatalog('.', 'fixture', failed.api), (error: Error) => {
    assert.doesNotMatch(error.message, /private-fixture|AUTH_TOKEN/);
    return /无法读取/.test(error.message);
  });
  assert.equal(failed.closed, true);
  const timeout = services([]);
  let closed = false;
  timeout.api.query = (() => ({
    supportedModels: () => new Promise(() => {}),
    close: () => {
      closed = true;
    },
  })) as typeof timeout.api.query;
  await assert.rejects(loadModelCatalog('.', 'fixture', timeout.api, 10), /无法读取/);
  assert.equal(closed, true);
});

test('model selection rejects malformed IDs and levels and supports local defaults', () => {
  assert.deepEqual(parseModelSelection({}), {});
  assert.deepEqual(parseModelSelection({ model: 'claude-opus-test[1m]', effort: 'xhigh' }), {
    model: 'claude-opus-test[1m]',
    effort: 'xhigh',
  });
  for (const value of [
    null,
    [],
    { model: '--model' },
    { model: 'sk-private-fixture' },
    { effort: 'ultra' },
  ])
    assert.throws(() => parseModelSelection(value));
});

test('third-party catalogs use the configured URL and auth and never invent effort capabilities', async () => {
  const requests: string[] = [];
  const models = await loadProviderModels(
    {
      ANTHROPIC_BASE_URL: 'https://fixture.invalid/gateway/v1',
      ANTHROPIC_AUTH_TOKEN: 'private-fixture',
    },
    new AbortController().signal,
    (async (url, options) => {
      requests.push(String(url));
      assert.equal(
        (options?.headers as Record<string, string>).Authorization,
        'Bearer private-fixture',
      );
      assert.equal(options?.redirect, 'error');
      return new Response(
        JSON.stringify({
          data: [
            { id: 'third-party-model', api_key: 'private-fixture' },
            {
              id: 'reasoning-model',
              capabilities: {
                effort: { supported: true, low: { supported: true }, high: { supported: true } },
              },
            },
          ],
        }),
      );
    }) as typeof fetch,
  );
  assert.deepEqual(requests, ['https://fixture.invalid/gateway/v1/models']);
  assert.deepEqual(
    models.map((item) => item.effortLevels),
    [[], ['low', 'high']],
  );
  assert.doesNotMatch(JSON.stringify(models), /private-fixture|api_key/);
});

test('a project endpoint cannot redirect user credentials during discovery', async () => {
  const fixture = services([]);
  const catalog = await loadModelCatalog('.', 'fixture', {
    ...fixture.api,
    resolveSettings: async (options) => ({
      effective: {
        model: 'custom-model',
        env: {
          ANTHROPIC_AUTH_TOKEN: 'private-fixture',
          ANTHROPIC_BASE_URL: options?.settingSources?.includes('project')
            ? 'https://project.invalid'
            : 'https://user.invalid',
        },
      },
      provenance: {},
      sources: [],
    }),
  });
  assert.match(catalog.warning || '', /地址与本机配置不同/);
  assert.doesNotMatch(JSON.stringify(catalog), /private-fixture|\.invalid/);
  assert.equal(catalog.models[0].value, 'custom-model');
});

test('invalid third-party endpoints fall back to configured models without offering the official CLI list', async () => {
  const fixture = services([]);
  fixture.api.resolveSettings = async () => ({
    effective: {
      model: 'custom-model',
      env: {
        ANTHROPIC_AUTH_TOKEN: 'private-fixture',
        ANTHROPIC_BASE_URL: 'bad-url',
      },
    },
    provenance: {},
    sources: [],
  });
  const catalog = await loadModelCatalog('.', 'fixture', fixture.api);
  assert.equal(catalog.source, 'configured');
  assert.deepEqual(
    catalog.models.map((item) => item.value),
    ['custom-model'],
  );
  assert.deepEqual(catalog.models[0].effortLevels, []);
  assert.equal(fixture.parameters, undefined);
  assert.doesNotMatch(JSON.stringify(catalog), /private-fixture|bad-url/);
});
