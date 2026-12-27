import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outageTracker } from '../scripts/external-outage-events.mjs';
import { createObserverStore, processSample, sendHeartbeat } from '../scripts/observe-x99-once.mjs';

function slot(number, state, other = state) {
  const observerId = 'x99-external';
  const time = number * 60_000;
  const target = (id, state) => ({ id, state, families: [
    { applicable: true, state, checks: [{ state }] },
  ] });
  return { observerId, fresh: true, checkedAt: time + 2000, run: { observerId, slot: time, targets: [
    target('exambia-home', state),
    target('blog-home', state),
    target('homelab-status', other),
    { id: 'exambia-status', state: 'degraded', diagnostic: 'private-fixture' },
  ] } };
}

test('only two consecutive full outages create one event and confirmed reachability closes it', () => {
  const track = outageTracker();
  assert.equal(track(slot(0, 'down')), null);
  assert.equal(track(slot(0, 'down')), null);
  assert.equal(track(slot(2, 'down')), null);
  const partial = slot(3, 'down');
  partial.run.targets[0].families[0].checks.push({ state: 'operational' });
  assert.equal(track(partial), null);
  assert.equal(track({ ...slot(4, 'down'), fresh: false }), null);
  assert.equal(track(slot(5, 'down')), null);
  assert.deepEqual(track(slot(6, 'down')), {
    observer: 'x99-external', event: 'public-ingress-unreachable', checkedAt: 362_000,
  });
  assert.equal(track(slot(7, 'down')), null);
  assert.equal(track(slot(8, 'operational', 'unknown')), null);
  assert.deepEqual(track(slot(9, 'operational')), {
    observer: 'x99-external', event: 'public-ingress-recovered', checkedAt: 542_000,
  });
});

test('the streaming candidate emits only controlled fields and no upstream data', () => {
  const result = spawnSync(process.execPath, ['scripts/external-outage-events.mjs'], {
    input: ['invalid JSON', ...[slot(0, 'operational'), slot(1, 'down'), slot(2, 'down'),
      slot(3, 'down'), slot(4, 'operational')].map(report => JSON.stringify(report))].join('\n'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').map(line => JSON.parse(line).event),
    ['public-ingress-unreachable', 'public-ingress-recovered']);
  assert.doesNotMatch(result.stdout, /private-fixture|diagnostic/);
});

test('a restarted observer retries an unconfirmed outage before its recovery, independently of the heartbeat', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'x99-observer-'));
  const file = join(dir, 'alerts.sqlite');
  let db = createObserverStore(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const alerts = [];
  let heartbeats = 0;
  const settings = {
    heartbeat: async () => { heartbeats += 1; },
    alert: async notice => {
      alerts.push(notice);
      if (alerts.length === 1) throw new Error('temporary receiver outage');
    },
  };
  const observe = (number, state) => {
    const report = slot(number, state);
    return processSample(db, report, { ...settings, now: report.checkedAt });
  };

  assert.equal((await observe(1, 'down')).event, null);
  db.close();
  db = createObserverStore(file);
  assert.equal((await observe(2, 'down')).alertFailed, true);
  await assert.rejects(observe(2, 'down'), /No new valid observation slot/);
  db.close();
  db = createObserverStore(file);
  assert.equal((await observe(3, 'operational')).event.event, 'public-ingress-recovered');
  await observe(4, 'operational');
  await observe(5, 'operational');
  assert.deepEqual(alerts.map(notice => [notice.service, notice.event, notice.result, notice.checkedAt]), [
    ['X99', 'ingress', 'failed', 122_000],
    ['X99', 'ingress', 'failed', 122_000],
    ['X99', 'ingress', 'recovered', 182_000],
  ]);
  assert.equal(heartbeats, 5);
});

test('the watchdog requires an acknowledged HTTPS POST and stale reports never ping it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'x99-watchdog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'watchdog');
  await writeFile(file, 'https://watchdog.invalid/check-id\n');
  await sendHeartbeat(file, async (url, { method, redirect, body }) => {
    assert.equal(url.origin, 'https://watchdog.invalid');
    assert.deepEqual({ method, redirect, body }, { method: 'POST', redirect: 'error', body: undefined });
    return new Response('OK');
  });
  await assert.rejects(sendHeartbeat(file, async () => new Response('OK (not found)')), /did not acknowledge/);
  const db = createObserverStore(':memory:');
  t.after(() => db.close());
  const report = slot(1, 'operational');
  let pinged = false;
  await assert.rejects(processSample(db, report, {
    heartbeat: async () => { pinged = true; }, now: report.checkedAt + 60_000,
  }), /current observation/);
  assert.equal(pinged, false);
});
