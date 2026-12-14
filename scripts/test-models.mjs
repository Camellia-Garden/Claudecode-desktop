import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../dist-electron/electron/store.js';

// Real local CLI, isolated settings and a local API fixture: no paid model calls.
const dataDir = resolve('.test-data', `models-${Date.now()}`);
const executablePath = process.env.CW_TEST_EXE || electronPath;
const launchArgs = process.env.CW_TEST_EXE ? [] : [resolve('.')];
const configDir = join(dataDir, 'claude');
const projectDir = join(dataDir, 'project');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectDir);
mkdirSync('test-results', { recursive: true });
const requests = [];
let listingAvailable = true;
const server = createServer(async (req, res) => {
  if (req.url?.includes('/models')) {
    assert.equal(req.headers.authorization, 'Bearer private-model-fixture');
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        data: listingAvailable
          ? [
              { id: 'fixture-fast', display_name: '快速模型' },
              {
                id: 'claude-sonnet-4-6',
                display_name: '推理模型',
                capabilities: {
                  effort: {
                    supported: true,
                    low: { supported: true },
                    high: { supported: true },
                  },
                },
              },
            ]
          : [],
      }),
    );
    return;
  }
  if (req.url?.includes('/messages/count_tokens')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ input_tokens: 10 }));
    return;
  }
  if (req.url?.includes('/messages') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push({ model: input.model, effort: input.output_config?.effort });
    const id = `msg_fixture_${requests.length}`;
    const text = `fixture reply ${requests.length}`;
    const message = {
      id,
      type: 'message',
      role: 'assistant',
      model: input.model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    if (input.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      const emit = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      emit({ type: 'message_start', message: { ...message, content: [], stop_reason: null } });
      emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
      emit({ type: 'content_block_stop', index: 0 });
      emit({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      });
      emit({ type: 'message_stop' });
      res.end();
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(message));
    }
    return;
  }
  res.writeHead(404).end();
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const settingsPath = join(configDir, 'settings.json');
const settings = {
  env: {
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_AUTH_TOKEN: 'private-model-fixture',
    ANTHROPIC_MODEL: 'fixture-inherited',
  },
};
writeFileSync(settingsPath, JSON.stringify(settings));
const store = new Store(join(dataDir, 'workspace'));
const project = store.addProject(projectDir);
const session = store.newSession(project.id);
session.title = '模型切换测试';
store.save(session);
const env = {
  ...process.env,
  CW_DATA_DIR: dataDir,
  CLAUDE_CONFIG_DIR: configDir,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.ANTHROPIC_API_KEY;
delete env.ANTHROPIC_AUTH_TOKEN;
delete env.ANTHROPIC_BASE_URL;
let app;
try {
  app = await electron.launch({ executablePath, args: launchArgs, env });
  let page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: '查看与切换模型' }).waitFor();
  await page.getByText('模型切换测试', { exact: true }).click();
  await page.getByRole('button', { name: '查看与切换模型' }).click();
  await page.getByRole('option', { name: /快速模型/ }).waitFor({ state: 'attached' });
  await page.getByLabel('选择模型', { exact: true }).selectOption('claude-sonnet-4-6');
  await page.getByLabel('推理档位', { exact: true }).selectOption('high');
  await page.getByRole('button', { name: '应用到此会话' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  let saved = await page.evaluate((id) => window.desktop.getSession(id), session.id);
  assert.deepEqual(saved.modelSelection, { model: 'claude-sonnet-4-6', effort: 'high' });
  await page
    .getByRole('textbox', { name: '发送给 Claude 的消息' })
    .fill('Reply with a short greeting.');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('fixture reply 1', { exact: true }).waitFor({ timeout: 60000 });
  await page.getByRole('button', { name: '发送消息', exact: true }).waitFor();
  assert.equal(requests.at(-1).model, 'claude-sonnet-4-6');
  assert.equal(requests.at(-1).effort, 'high');
  await page.getByRole('textbox', { name: '发送给 Claude 的消息' }).fill('/model');
  await page.getByRole('textbox', { name: '发送给 Claude 的消息' }).press('Enter');
  await page.getByRole('option', { name: /快速模型/ }).waitFor({ state: 'attached' });
  await page.getByLabel('选择模型', { exact: true }).selectOption('fixture-fast');
  assert.equal(await page.getByLabel('推理档位', { exact: true }).count(), 0);
  await page.getByRole('button', { name: '应用到此会话' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  saved = await page.evaluate((id) => window.desktop.getSession(id), session.id);
  const cliSessionId = saved.cliSessionId;
  assert.deepEqual(saved.modelSelection, { model: 'fixture-fast' });
  await page.getByRole('textbox', { name: '发送给 Claude 的消息' }).fill('Reply again.');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('fixture reply 2', { exact: true }).waitFor({ timeout: 60000 });
  await page.getByRole('button', { name: '发送消息', exact: true }).waitFor();
  assert.equal(requests.at(-1).model, 'fixture-fast');
  saved = await page.evaluate((id) => window.desktop.getSession(id), session.id);
  assert.equal(saved.cliSessionId, cliSessionId);
  await app.close();
  app = await electron.launch({ executablePath, args: launchArgs, env });
  page = await app.firstWindow();
  await page
    .getByRole('button', { name: '查看与切换模型' })
    .filter({ hasText: 'fixture-fast' })
    .waitFor();
  await page.getByRole('button', { name: '查看与切换模型' }).click();
  await page.getByRole('option', { name: /快速模型/ }).waitFor({ state: 'attached' });
  await page.getByLabel('选择模型', { exact: true }).selectOption('');
  await page.getByRole('button', { name: '应用到此会话' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page
    .getByRole('textbox', { name: '发送给 Claude 的消息' })
    .fill('Use the inherited model.');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('fixture reply 3', { exact: true }).waitFor({ timeout: 60000 });
  await page.getByRole('button', { name: '发送消息', exact: true }).waitFor();
  assert.equal(requests.at(-1).model, 'fixture-inherited');
  listingAvailable = false;
  await page.getByRole('button', { name: '查看与切换模型' }).click();
  await page.getByText(/第三方服务未返回可用的模型列表/).waitFor();
  assert.equal(await page.getByLabel('推理档位', { exact: true }).count(), 0);
  await page.getByLabel('选择模型', { exact: true }).selectOption('__custom');
  await page.getByLabel('自定义模型 ID', { exact: true }).fill('manual-fixture');
  await page.screenshot({ path: 'test-results/models-fallback.png', animations: 'disabled' });
  await page.getByRole('button', { name: '应用到此会话' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(
    (await page.evaluate((id) => window.desktop.getSession(id), session.id)).modelSelection,
    { model: 'manual-fixture' },
  );
  assert.equal((await page.evaluate(() => window.desktop.bootstrap())).sessions[0].messageCount, 6);
  assert.equal(
    JSON.stringify(settings),
    (await import('node:fs')).readFileSync(settingsPath, 'utf8'),
  );
  assert.equal(errors.length, 0, errors.join('\n'));
  console.log(
    'Model UI and real CLI passed: provider list, effort, model switch, resume, restart, inherit and empty-list fallback.',
  );
} finally {
  await app?.close().catch(() => {});
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
