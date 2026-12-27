import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { notifyOps } from '../scripts/notify-ops.mjs';

const credentials = {
  webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-4000-8000-000000000000',
  signingSecret: 'fixture-signing-secret',
};
const alert = { service: 'HomeLab', event: 'backup', result: 'failed' };
const run = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'felix-alert-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configFile = join(root, 'alert.json');
  await writeFile(configFile, JSON.stringify(credentials), { mode: 0o600 });
  return { root, configFile };
}

test('signed failure and recovery messages contain only the allowed event fields', async t => {
  const { configFile } = await fixture(t);
  const messages = [];
  const request = async (url, options) => {
    assert.equal(url.href, credentials.webhook);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    messages.push(JSON.parse(options.body));
    return Response.json({ code: 0 });
  };
  const options = { configFile, request, now: 1795437000000, grafanaURL: '' };
  await notifyOps({ ...alert, secret: 'raw-diagnostic-fixture' }, options);
  await notifyOps({ ...alert, event: 'restore', result: 'recovered' }, options);
  const [failure, recovery] = messages;
  assert.equal(failure.timestamp, '1795437000');
  assert.equal(failure.sign, 'Wvw3pLw1pNuEIHsgUAIAYocWW983aV59ysiYAmCvI5I=');
  assert.equal(failure.msg_type, 'interactive');
  assert.equal(failure.card.schema, '2.0');
  assert.match(failure.card.config.summary.content, /故障 · HomeLab · 备份校验失败/);
  const [details, divider, footer] = failure.card.body.elements;
  assert.equal(failure.card.header.template, 'red');
  assert.equal(failure.card.header.title.content, '备份校验失败');
  assert.equal(failure.card.header.text_tag_list[0].text.content, '故障');
  assert.match(details.columns[0].elements[1].content, /HomeLab/);
  assert.equal(divider.tag, 'hr');
  assert.match(footer.columns[0].elements[0].content, /北京时间/);
  assert.match(footer.columns[1].elements[0].content, /https:\/\/homelab\.example\.com\//);
  assert.match(recovery.card.config.summary.content, /已恢复 · HomeLab · 恢复验证通过/);
  assert.equal(recovery.card.header.template, 'green');
  assert.doesNotMatch(JSON.stringify(messages), /fixture-signing-secret|raw-diagnostic-fixture|open\.feishu\.cn/);
});

test('the interactive card and plain fallback open the same private Grafana panel', async t => {
  const { configFile } = await fixture(t);
  const messages = [];
  const grafanaURL = 'https://homelab.tailscale-test.ts.net:8443/';
  const checkedAt = 1795437000000;
  await notifyOps({ ...alert, event: 'disk', checkedAt }, {
    configFile, grafanaURL, now: checkedAt + 600_000,
    request: async (_url, options) => {
      messages.push(JSON.parse(options.body));
      return Response.json({ code: messages.length === 1 ? 9499 : 0 });
    },
  });
  const footer = messages[0].card.body.elements.at(-1).columns[1].elements[0].content;
  const link = new URL(footer.match(/\((https:\/\/[^)]+)\)/)[1]);
  assert.equal(link.origin, new URL(grafanaURL).origin);
  assert.equal(link.searchParams.get('viewPanel'), '3');
  assert.equal(link.searchParams.get('from'), String(checkedAt - 1_800_000));
  assert.equal(link.searchParams.get('to'), String(checkedAt + 1_800_000));
  assert.ok(messages[1].content.text.includes(link.href));
});

test('disk, container and backup receipt alerts add an off-host runbook without changing Grafana evidence', async t => {
  const { configFile } = await fixture(t);
  const cases = [
    ['disk', 'disk-space', 'x99-host', '3'],
    ['container', 'container-health', 'x99-services', '2'],
    ['offsite', 'windows-backup', 'x99-services', '3'],
  ];
  for (const [event, slug, dashboard, panel] of cases) {
    const messages = [];
    await notifyOps({ ...alert, event }, {
      configFile,
      grafanaURL: 'https://monitor.homelab.example.com/',
      request: async (_url, options) => {
        messages.push(JSON.parse(options.body));
        return Response.json({ code: messages.length === 1 ? 9499 : 0 });
      },
    });
    const footer = messages[0].card.body.elements.at(-1).columns[1].elements[0].content;
    const [detail, runbook] = [...footer.matchAll(/\((https:\/\/[^)]+)\)/g)].map(match => new URL(match[1]));
    assert.equal(detail.pathname, '/grafana/d/' + dashboard + '/' + dashboard);
    assert.equal(detail.searchParams.get('viewPanel'), panel);
    assert.equal(runbook.href, 'https://heartbeat-relay.example.workers.dev/runbooks/' + slug);
    assert.ok(messages[1].content.text.includes(detail.href));
    assert.ok(messages[1].content.text.includes(runbook.href));
  }
});

test('validation rejects non-Feishu destinations and arbitrary messages before sending', async t => {
  const { configFile } = await fixture(t);
  const request = async () => assert.fail('Provider must not be called');
  await assert.rejects(notifyOps({ ...alert, service: 'unrecognized' }, { configFile, request }), /listed service/);
  await writeFile(configFile, JSON.stringify({ ...credentials, webhook: 'http://127.0.0.1/fixture' }));
  await assert.rejects(notifyOps(alert, { configFile, request }), /configuration is unavailable or invalid/);
});

test('HTTP and provider errors return a redacted delivery failure', async t => {
  const { configFile } = await fixture(t);
  for (const request of [
    async () => Response.json({ code: 1, msg: 'private-detail' }),
    async () => Response.json({ code: 0 }, { status: 502 }),
    async () => { throw new Error('credential-in-transport-error'); },
  ]) {
    await assert.rejects(notifyOps(alert, { configFile, request }), {
      message: 'Feishu did not confirm alert delivery.',
    });
  }
});

test('release receipt CLI preserves failure and sends a single safe alert when configured', async t => {
  const { root, configFile } = await fixture(t);
  const metadata = join(root, 'ops-metadata.json');
  const captured = join(root, 'captured.json');
  const preload = join(root, 'mock-fetch.mjs');
  await writeFile(metadata, 'malformed fixture metadata');
  await writeFile(preload, `import { appendFile } from 'node:fs/promises';
globalThis.fetch = async (_url, options) => {
  await appendFile(process.env.FIXTURE_CAPTURE, options.body + '\\n');
  return Response.json({ code: 0 });
};\n`);
  const script = fileURLToPath(new URL('../scripts/record-release.mjs', import.meta.url));
  await assert.rejects(run(process.execPath, [
    '--import', pathToFileURL(preload).href, script,
    '--service', 'HomeLab', '--container', 'portal-fixture', '--commit', '1'.repeat(40),
    '--image', `sha256:${'a'.repeat(64)}`, '--config-revision', 'fixture', '--metadata-file', metadata,
  ], { env: { ...process.env, SUDO_USER: 'fixture', FELIX_FEISHU_ALERT_CONFIG: configFile, FIXTURE_CAPTURE: captured } }),
  error => error.code === 1 && /Release receipt failed/.test(error.stderr));
  const sent = (await readFile(captured, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(sent.length, 1);
  assert.match(sent[0].card.config.summary.content, /HomeLab · 发布验收失败/);
  assert.doesNotMatch(JSON.stringify(sent[0].card), /metadata/);
  assert.equal(await readFile(metadata, 'utf8'), 'malformed fixture metadata');
});

test('explicit card rejection falls back to plain text once', async t => {
  const { configFile } = await fixture(t);
  const messages = [];
  await notifyOps(alert, {
    configFile,
    request: async (_url, options) => {
      messages.push(JSON.parse(options.body));
      return Response.json({ code: messages.length === 1 ? 9499 : 0 });
    },
  });
  assert.deepEqual(messages.map(message => message.msg_type), ['interactive', 'text']);
  assert.match(messages[1].content.text, /HomeLab 备份校验失败/);
  assert.equal(messages[0].sign, messages[1].sign);
});

test('Docker card shows allowlisted observations in a two-column layout', async t => {
  const { configFile } = await fixture(t);
  const messages = [];
  const request = async (_url, options) => {
    messages.push(JSON.parse(options.body).card);
    return Response.json({ code: 0 });
  };
  const docker = { service: 'HomeLab', event: 'container', result: 'failed' };
  await notifyOps({ ...docker, evidence: { target: 'portal', status: 'exited', exitCode: 137, restarts: 3 } },
    { configFile, request });
  await notifyOps({ ...docker, evidence: { target: 'private-container', status: 'exited', exitCode: 138, restarts: 3 } },
    { configFile, request });
  const [valid, sanitized] = messages;
  assert.equal(valid.header.title.content, '关键容器运行异常');
  assert.equal(valid.header.subtitle.content, 'Docker 守护进程 · 容器健康监控');
  assert.equal(valid.header.text_tag_list[0].text.content, '严重故障');
  assert.match(valid.body.elements[0].columns[0].elements[0].content, /目标容器/);
  assert.match(valid.body.elements[0].columns[0].elements[1].content, /portal/);
  assert.match(valid.body.elements[0].columns[1].elements[1].content, /Exited \(137\) · 5 分钟内重启 3 次/);
  assert.doesNotMatch(JSON.stringify(sanitized), /private-container|Exited \(138\)/);
});

test('external observer alerts preserve observation time in the shared card', async t => {
  const { configFile } = await fixture(t);
  const checkedAt = Date.parse('2026-11-25T07:23:00Z');
  const now = checkedAt + 120_000;
  await notifyOps({ service: 'X99', event: 'ingress', result: 'failed', checkedAt }, {
    configFile, now,
    async request(_url, options) {
      const payload = JSON.parse(options.body);
      assert.equal(payload.timestamp, String(now / 1000));
      assert.equal(payload.card.header.title.content, '公开入口异常');
      assert.match(JSON.stringify(payload.card.body.elements[2]), /15:23/);
      return Response.json({ code: 0 });
    },
  });
});
