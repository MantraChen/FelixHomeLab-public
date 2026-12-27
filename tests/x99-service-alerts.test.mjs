import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { notifyReleaseResult } from '../scripts/record-release.mjs';
import { classifyHeartbeat, latestDueWindow, sampleOffsite } from '../scripts/watch-x99-service-sources.mjs';

test('Kuma reports down and stale results without treating retry as recovery', () => {
  const now = Date.parse('2026-11-25T07:00:00Z');
  const row = { time: '2026-11-25 06:59:00.000', interval: 60 };
  assert.equal(classifyHeartbeat({ ...row, status: 0 }, now), true);
  assert.equal(classifyHeartbeat({ ...row, status: 1 }, now), false);
  assert.equal(classifyHeartbeat({ ...row, status: 2 }, now), null);
  assert.equal(classifyHeartbeat({ ...row, status: 3 }, now), null);
  assert.equal(classifyHeartbeat({ ...row, status: 1 }, now + 181_000), true);
});

test('Windows receipt deadline uses the scheduled Beijing backup rather than a newer manual backup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x99-offsite-alert-'));
  const now = Date.parse('2026-11-24T19:27:00Z');
  const expected = '20261124T181701Z';
  const sha = 'a'.repeat(64);
  const receipt = JSON.stringify({ archive_sha256: sha, archive_bytes: 1, production: {} });
  async function save(stamp) {
    await writeFile(join(dir, stamp + '.verification.json'), receipt);
    await writeFile(join(dir, stamp + '.tar.gz.gpg'), 'x');
  }
  try {
    assert.equal(latestDueWindow(now - 1).start, Date.parse('2026-11-23T18:17:00Z'));
    assert.equal(latestDueWindow(now).start, Date.parse('2026-11-24T18:17:00Z'));
    await save('20261124T175000Z');
    assert.deepEqual(await sampleOffsite(dir, now), { 'backup-window:HomeLab': true });
    await save(expected);
    assert.deepEqual(await sampleOffsite(dir, now), { 'backup-window:HomeLab': false, 'offsite:HomeLab': true });
    await writeFile(join(dir, expected + '.mirrored'), 'b'.repeat(64));
    assert.equal((await sampleOffsite(dir, now))['offsite:HomeLab'], true);
    await writeFile(join(dir, expected + '.mirrored'), sha);
    assert.equal((await sampleOffsite(dir, now))['offsite:HomeLab'], false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('release incident deduplicates failures and reports recovery only after a verified success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'x99-release-alert-'));
  const events = [];
  const send = async event => events.push(event.result);
  try {
    await notifyReleaseResult('HomeLab', 'succeeded', dir, send);
    assert.deepEqual(events, []);
    await notifyReleaseResult('HomeLab', 'failed', dir, send);
    await notifyReleaseResult('HomeLab', 'failed', dir, send);
    assert.deepEqual(events, ['failed']);
    await notifyReleaseResult('HomeLab', 'succeeded', dir, send);
    await notifyReleaseResult('HomeLab', 'succeeded', dir, send);
    assert.deepEqual(events, ['failed', 'recovered']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
