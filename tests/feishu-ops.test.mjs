import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import { test } from 'node:test';
import { createMessageHandler, readSettings } from '../infra/feishu/ops.mjs';

const settings = readSettings({
  FEISHU_APP_ID: 'cli_fixture', FEISHU_APP_SECRET: 'fixture',
  FEISHU_OPS_CHAT_ID: 'oc_ops', FEISHU_BOT_OPEN_ID: 'ou_bot', FEISHU_OPS_USER_IDS: ' ou_admin, ou_backup ',
});
const now = () => 1795425500000;

function event(command = '状态', options = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: options.user ?? 'ou_admin' } },
    message: {
      message_id: 'om_fixture', chat_type: 'group', chat_id: options.chat ?? 'oc_ops', message_type: 'text',
      content: JSON.stringify({ text: `@_user_1 ${command}` }),
      mentions: [{ key: '@_user_1', id: { open_id: options.mention ?? 'ou_bot' } }],
    },
  };
}

function fixture(overrides = {}) {
  const replies = [];
  const failures = [];
  const handler = createMessageHandler({
    settings, now,
    reply: async (id, text) => { replies.push({ id, text }); },
    fetchStatus: async () => new Response(JSON.stringify({ serviceError: false, servicesUpdatedAt: now(),
      services: [{ name: 'Blog', status: 'up', url: 'http://127.0.0.1:4321' }],
      resources: { memory: 10 }, logs: ['private-log'] })),
    onFailure: () => { failures.push('reply failed'); },
    ...overrides,
  });
  return { handler, replies, failures };
}

test('status replies keep only public service names and states and ignore duplicate deliveries', async () => {
  const { handler, replies } = fixture();
  assert.equal(handler(event()), undefined);
  handler(event());
  assert.equal(replies.length, 0);
  await drain();
  handler(event());
  await drain();
  assert.deepEqual(replies, [{ id: 'om_fixture', text: 'X99 服务状态\nBlog · 正常\nhttps://status.homelab.example.com/' }]);
});

test('unknown commands, unauthorized groups, users and mentions are ignored', async () => {
  const { handler, replies } = fixture();
  handler(event('发布 2.0'));
  handler(event('状态', { user: 'ou_other' }));
  handler(event('状态', { chat: 'oc_other' }));
  handler(event('状态', { mention: 'ou_otherbot' }));
  const malformed = event();
  malformed.message.mentions = {};
  handler(malformed);
  const privateMessage = event();
  privateMessage.message.chat_type = 'p2p';
  handler(privateMessage);
  await drain();
  assert.deepEqual(replies, []);
  assert.throws(() => readSettings({}), /Configure the Feishu app/);
});

test('authorized group members can get protected links without querying status', async () => {
  let requests = 0;
  const { handler, replies } = fixture({ fetchStatus: () => { requests += 1; } });
  handler(event('入口', { user: 'ou_backup' }));
  await drain();
  assert.equal(requests, 0);
  assert.match(replies[0].text, /https:\/\/homelab\.example\.com\//);
  assert.match(replies[0].text, /https:\/\/monitor\.homelab\.example\.com\//);
});

test('stale or unreachable status responds with a short availability message', async () => {
  for (const fetchStatus of [
    async () => new Response(JSON.stringify({ serviceError: false, servicesUpdatedAt: now() - 100000,
      services: [{ name: ' stale data ', status: 'up' }] })),
    async () => { throw new Error('private upstream error'); },
  ]) {
    const { handler, replies } = fixture({ fetchStatus });
    handler(event());
    await drain();
    assert.equal(replies[0].text, '暂时无法获取最新服务状态。https://status.homelab.example.com/');
  }
});

test('reply failure releases the message so a retry can be processed', async () => {
  let attempts = 0;
  const { handler, failures } = fixture({ reply: async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('private transport failure');
  } });
  handler(event());
  await drain();
  handler(event());
  await drain();
  assert.equal(attempts, 2);
  assert.deepEqual(failures, ['reply failed']);
});
