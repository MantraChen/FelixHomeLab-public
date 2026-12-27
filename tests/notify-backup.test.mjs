import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { notifyBackup } from '../scripts/notify-backup.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'x99-backup-alert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const delivered = [];
  const send = async message => {
    assert.deepEqual(Object.keys(message).sort(), ['event', 'result', 'service']);
    assert.equal(message.event, 'backup');
    assert.equal(message.service, 'HomeLab');
    delivered.push(message.result);
  };
  return { dir, delivered, send };
}

test('success stays quiet, failure is announced once, and a later success reports recovery', async t => {
  const { dir, delivered, send } = await fixture(t);
  for (const result of ['succeeded', 'failed', 'failed', 'succeeded', 'succeeded']) {
    await notifyBackup(result, dir, send);
  }
  assert.deepEqual(delivered, ['failed', 'recovered']);
  assert.deepEqual(await readdir(dir), []);
});

test('failed delivery and failed recovery remain available to retry from a new invocation', async t => {
  const { dir, delivered, send } = await fixture(t);
  const unavailable = async () => { throw new Error('synthetic unavailable receiver'); };
  await assert.rejects(notifyBackup('failed', dir, unavailable), /synthetic unavailable/);
  await assert.rejects(notifyBackup('succeeded', dir, async message => {
    if (message.result === 'recovered') return unavailable();
    await send(message);
  }), /synthetic unavailable/);
  await notifyBackup('succeeded', dir, send);
  assert.deepEqual(delivered, ['failed', 'recovered']);
  assert.deepEqual(await readdir(dir), []);
});
