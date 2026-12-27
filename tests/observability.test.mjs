import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { annotateReleases, backupMilestones, containerRestarts, releaseEvents } from '../scripts/collect-x99-observability.mjs';
import { alertDetailsUrl } from '../scripts/notify-ops.mjs';
import { sendHeartbeat } from '../scripts/send-x99-heartbeat.mjs';
import { advanceIncidents } from '../scripts/watch-x99-health.mjs';

test('backup milestones require matching Windows checksum and both isolated restore reports', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'x99-milestone-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stamp = '20261124T181700Z';
  const digest = 'a'.repeat(64);
  const write = (name, content) => writeFile(join(directory, name), content);
  const claims = now => backupMilestones(directory, directory, now);
  await write(stamp + '.tar.gz.gpg', 'archive');
  await write(stamp + '.verification.json', JSON.stringify({ production: {}, archive_bytes: 7, archive_sha256: digest }));
  await write(stamp + '.mirrored', 'b'.repeat(64));
  await write('windows-' + stamp + '-verified-mock.json', JSON.stringify({
    additional_files_verified: 1, database_tables: { 'portal.db': 1 }, production: { postgres_databases: ['postgres', 'exambia'] },
  }));
  assert.deepEqual(Object.keys(await claims(Date.now() + 1000)), ['archive']);

  await write(stamp + '.mirrored', digest);
  await write('windows-20261123T181700Z-postgres-wrong.json', JSON.stringify({ exambia_tables: 1, isolated_postgres_databases_restored: ['exambia', 'postgres'] }));
  assert.deepEqual(Object.keys(await claims(Date.now() + 1000)), ['archive', 'windows']);

  await write('windows-' + stamp + '-postgres-mock.json', JSON.stringify({ exambia_tables: 1, isolated_postgres_databases_restored: ['exambia', 'postgres'] }));
  const valid = await claims(Date.now() + 1000);
  assert.deepEqual(Object.keys(valid), ['archive', 'windows', 'restore']);
  assert.ok(valid.restore >= valid.windows && valid.windows >= valid.archive);
});

test('only fresh snapshots for allowlisted containers become restart metrics', () => {
  const now = 400_000;
  const point = (count, time) => ({ points: [{ count, time }] });
  const history = {
    'felix-portal-portal-1': point(3, now - 30_000),
    'felix-portainer-portainer-1': point(0, now),
    'blog-app': point(1, now - 151_000),
    'private-name': point(2, now),
    'exaos-authority-1': point(1, now + 30),
  };
  assert.deepEqual(containerRestarts({ history }, now), { portal: 3, portainer: 0 });
});

test('Grafana annotations retain exact verified time and skip duplicates on repeated runs', async () => {
  const commit = 'c'.repeat(40);
  const verifiedAt = '2026-11-25T08:24:56Z';
  const time = Date.parse(verifiedAt);
  const good = { commit, check: 'http-200', verifiedAt };
  const events = releaseEvents({
    HomeLab: { verifiedReleases: [good, { ...good, check: 'failed' }] },
    Unknown: { verifiedReleases: [good] },
  }, time + 1);
  const mock = [];
  const request = async (url, options) => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:13000');
    assert.equal(options.redirect, 'error');
    if (!options.method) return Response.json(mock);
    mock.push(JSON.parse(options.body));
    return Response.json({ id: mock.length });
  };
  const token = 'glsa_' + 'x'.repeat(30);
  assert.equal(await annotateReleases(events, token, request), 1);
  assert.equal(await annotateReleases(events, token, request), 0);
  assert.equal(mock[0].time, time);
  assert.match(mock[0].text, /^HomeLab · c{12}/);
  assert.ok(mock[0].tags.includes('x99-release'));
});

test('Feishu links select the matching private panel and an absolute incident window', () => {
  const origin = 'https://homelab.example.ts.net:8443';
  const observedAt = Date.parse('2026-11-25T08:24:00Z');
  const url = new URL(alertDetailsUrl(origin, 'disk', observedAt));
  assert.equal(url.origin, origin);
  assert.match(url.pathname, /\/d\/x99-host\//);
  assert.equal(url.searchParams.get('viewPanel'), '3');
  assert.equal(Number(url.searchParams.get('from')), observedAt - 1_800_000);
  assert.equal(Number(url.searchParams.get('to')), observedAt + 1_800_000);
  assert.match(alertDetailsUrl(origin, 'container', observedAt), /\/d\/x99-services\/.*viewPanel=2/);
  assert.equal(alertDetailsUrl(origin + '/bad', 'cpu', observedAt), 'https://homelab.example.com/');
  const monitor = 'https://monitor.homelab.example.com';
  const proxied = new URL(alertDetailsUrl(monitor + '/grafana/', 'container', observedAt));
  assert.equal(proxied.pathname, '/grafana/d/x99-services/x99-services');
  assert.equal(proxied.searchParams.get('viewPanel'), '2');
  assert.equal(alertDetailsUrl(monitor + '/other/', 'cpu', observedAt), 'https://homelab.example.com/');
});

test('queued alerts keep the original confirmed observation time through delivery retry', () => {
  const bad = { 'container:HomeLab': true };
  const first = advanceIncidents({}, bad, true, {}, 100_000);
  const confirmed = advanceIncidents(first.incidents, bad, true, {}, 160_000);
  assert.equal(confirmed.next.checkedAt, 160_000);
  const retry = advanceIncidents(confirmed.incidents, bad, true, {}, 220_000);
  assert.equal(retry.next.checkedAt, 160_000);
});

test('the heartbeat accepts only a Healthchecks UUID and an explicit success acknowledgment', async () => {
  const ping = 'https://hc-ping.com/11111111-1111-4111-8111-111111111111';
  await sendHeartbeat(ping, async (url, options) => {
    assert.equal(url, ping);
    assert.equal(options.method, 'POST');
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, 'error');
    return new Response('OK');
  });
  await assert.rejects(sendHeartbeat(ping + '/fail', async () => assert.fail()), /Invalid/);
  await assert.rejects(sendHeartbeat(ping, async () => new Response('OK', { status: 503 })), /did not acknowledge/);
  await assert.rejects(sendHeartbeat(ping, async () => { throw new Error(ping); }), error => !error.message.includes(ping));
});
