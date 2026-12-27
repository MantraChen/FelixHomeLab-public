import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import worker, { HeartbeatRelay, applyHeartbeatTransition, deliverFeishu, parseHeartbeat } from '../infra/healthchecks-feishu/worker.mjs';

const timestamp = '2026-11-26T02:05:00+00:00';
const time = Date.parse(timestamp);
const testCredentials = {
  webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-4000-8000-000000000000',
  signingSecret: 'synthetic-signature-001',
};
const token = 'A'.repeat(43);
const runbookOrigin = 'https://heartbeat-relay.example.workers.dev';

test('four static runbooks stay readable without relay credentials or any X99 dependency', async () => {
  const subjects = {
    'host-offline': 'X99 整机失联',
    'disk-space': '磁盘空间不足',
    'container-health': '关键容器异常',
    'windows-backup': 'Windows 异机备份收件逾期',
  };
  for (const [slug, title] of Object.entries(subjects)) {
    const url = runbookOrigin + '/runbooks/' + slug;
    const response = await worker.fetch(new Request(url), {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type'), /^text\/html/);
    const html = await response.text();
    assert.ok(html.includes('<h1>' + title + '</h1>'));
    for (const heading of ['先查什么', '什么时候回滚', '怎么确认恢复']) {
      assert.ok(html.includes('<h2>' + heading + '</h2>'));
    }
    assert.doesNotMatch(html, /127\.0\.0\.1|\/open-apis\/bot|<script|private\.key/);
    assert.equal(await (await worker.fetch(new Request(url, { method: 'HEAD' }), {})).text(), '');
    assert.equal((await worker.fetch(new Request(url, { method: 'POST' }), {})).status, 405);
  }
  assert.equal((await worker.fetch(new Request(runbookOrigin + '/runbooks/constructor'), {})).status, 404);
});

test('the Worker only forwards authenticated Healthchecks flips and passes only state and time', async () => {
  let seen;
  const env = {
    HEALTHCHECKS_RELAY_TOKEN: token,
    HEARTBEAT: { idFromName: name => name, get: id => ({
      fetch: async (_url, options) => {
        seen = { id, body: JSON.parse(options.body) };
        return new Response(null, { status: 204 });
      },
    }) },
  };
  const at = new Date(Date.now()).toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const request = (authorization, body, method = 'POST') => new Request('https://relay.example/heartbeat', {
    method, headers: { Authorization: authorization }, ...(body && { body: JSON.stringify(body) }),
  });
  assert.equal((await worker.fetch(request('', { state: 'down', at }), env)).status, 401);
  assert.equal((await worker.fetch(request('Bearer ' + token, {}, 'POST'), env)).status, 400);
  assert.equal((await worker.fetch(request('Bearer ' + token, { state: 'down', at, diagnostic: 'secret' }), env)).status, 400);
  assert.equal((await worker.fetch(request('Bearer ' + token, null, 'GET'), env)).status, 405);
  assert.equal(seen, undefined);
  assert.equal((await worker.fetch(request('Bearer ' + token, { state: 'down', at }), env)).status, 204);
  assert.deepEqual(seen, { id: 'x99', body: { state: 'down', time: Date.parse(at) } });
  assert.equal(parseHeartbeat(JSON.stringify({ state: 'down', at: timestamp }), time + 25 * 3600_000), null);
});

test('failed deliveries can retry and duplicate or old events stay quiet', async () => {
  let last;
  const storage = { get: async () => last, put: async (_key, item) => { last = item; } };
  const delivered = [];
  const deliver = async item => delivered.push(item);
  await applyHeartbeatTransition(storage, { state: 'up', time }, deliver);
  const outage = { state: 'down', time: time + 1000 };
  await assert.rejects(applyHeartbeatTransition(storage, outage, async () => { throw Error('timeout'); }));
  assert.equal(last.state, 'up');
  await applyHeartbeatTransition(storage, outage, deliver);
  await applyHeartbeatTransition(storage, outage, deliver);
  const recovery = { state: 'up', time: time + 5000 };
  await applyHeartbeatTransition(storage, recovery, deliver);
  await applyHeartbeatTransition(storage, { state: 'down', time: time + 4000 }, deliver);
  assert.deepEqual(delivered, [outage, recovery]);
});

test('signed red and green cards preserve absolute incident time and support text fallback', async () => {
  const sent = [];
  const now = time + 30_000;
  for (const state of ['down', 'up']) {
    await deliverFeishu({ state, time }, JSON.stringify(testCredentials), async (url, request) => {
      assert.equal(url.href, testCredentials.webhook);
      assert.equal(request.redirect, 'manual');
      sent.push(JSON.parse(request.body));
      return Response.json({ code: sent.length === 1 ? 9499 : 0 });
    }, now);
  }
  const [fault, fallback, recovery] = sent;
  const signature = createHmac('sha256', fault.timestamp + '\n' + testCredentials.signingSecret).digest('base64');
  assert.equal(fault.sign, signature);
  assert.equal(recovery.card.header.template, 'green');
  assert.equal(fault.card.header.template, 'red');
  assert.equal(fallback.msg_type, 'text');
  const runbook = runbookOrigin + '/runbooks/host-offline';
  assert.ok(fault.card.body.elements.at(-1).content.includes('[处理步骤 ↗](' + runbook + ')'));
  assert.ok(recovery.card.body.elements.at(-1).content.includes(runbook));
  assert.ok(fallback.content.text.includes('处理步骤 ' + runbook));
  const link = new URL(fallback.content.text.split('\n').at(-1));
  assert.equal(link.origin, 'https://monitor.homelab.example.com');
  assert.equal(link.searchParams.get('viewPanel'), '6');
  assert.equal(Number(link.searchParams.get('from')), time - 1_800_000);
  assert.equal(Number(link.searchParams.get('to')), time + 1_800_000);
  assert.doesNotMatch(JSON.stringify(sent), /synthetic-signature|open\.feishu\.cn/);
  await assert.rejects(deliverFeishu({ state: 'down', time }, JSON.stringify({
    ...testCredentials, webhook: testCredentials.webhook.replace('open.feishu.cn', 'other.example'),
  }), async () => assert.fail('Unexpected request'), now));
});

test('delivery diagnostics reveal only safe error categories and provider codes', async () => {
  const event = { state: 'down', time };
  const config = JSON.stringify(testCredentials);
  await assert.rejects(deliverFeishu(event, config, async () => {
    throw new TypeError(testCredentials.webhook);
  }), { message: 'feishu-transport' });
  await assert.rejects(deliverFeishu(event, config, async () => Response.json({
    code: 19022, msg: testCredentials.webhook,
  })), { message: 'feishu-http-200-code-19022' });
  let redirectRequests = 0;
  await assert.rejects(deliverFeishu(event, config, async () => {
    redirectRequests++;
    return Response.redirect('https://other.example', 307);
  }), { message: 'feishu-unexpected-redirect' });
  assert.equal(redirectRequests, 1);

  const ctx = { storage: { get: async () => undefined }, blockConcurrencyWhile: callback => callback() };
  const relay = new HeartbeatRelay(ctx, { FELIX_FEISHU_ALERT_CONFIG: 'invalid private config' });
  const response = await relay.fetch(new Request('https://relay.internal/event', { method: 'POST', body: JSON.stringify(event) }));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('X-Heartbeat-Relay-Error'), 'invalid-config');
  assert.equal(await response.text(), '');
});
