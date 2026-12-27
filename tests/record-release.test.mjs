import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordRelease } from '../scripts/record-release.mjs';

const image = `sha256:${'a'.repeat(64)}`;
const container = { id: 'b'.repeat(64), image, running: true, startedAt: '2026-11-23T11:15:30.000Z', health: 'healthy' };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'felix-release-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const metadataFile = join(directory, 'ops-metadata.json');
  const original = {
    HomeLab: { version: 'existing', backupAt: '2026-11-22T08:00:00Z' },
    EXAOS: { version: 'unrelated' },
  };
  await writeFile(metadataFile, JSON.stringify(original));
  const load = async () => JSON.parse(await readFile(metadataFile, 'utf8'));
  const options = { service: 'HomeLab', metadataFile, container: 'portal', image,
    configRevision: 'approved-config', commit: '1'.repeat(40), operator: 'fixture-operator' };
  return { directory, original, load, options };
}

test('matching image and Docker health preserve existing records and make retry idempotent', async t => {
  const f = await fixture(t);
  const inspect = async () => container;
  const receipt = await recordRelease(f.options, { inspect });
  assert.deepEqual(await recordRelease(f.options, { inspect }), receipt);
  const written = await f.load();
  assert.equal(written.HomeLab.version, '1'.repeat(12));
  assert.equal(written.HomeLab.deployedAt, receipt.verifiedAt);
  assert.equal(written.HomeLab.backupAt, f.original.HomeLab.backupAt);
  assert.deepEqual(written.HomeLab.verifiedReleases, [receipt]);
  assert.equal(receipt.check, 'docker-health');
  assert.equal(receipt.image, image);
  assert.equal(receipt.commit, f.options.commit);
  assert.equal(receipt.configRevision, f.options.configRevision);
  assert.equal(receipt.operator, f.options.operator);
  assert.deepEqual(written.EXAOS, f.original.EXAOS);
  assert.deepEqual(await readdir(f.directory), ['ops-metadata.json']);
});

test('wrong image, unhealthy service, or restart during validation leave no success record', async t => {
  const f = await fixture(t);
  const withHTTP = { ...f.options, healthURL: 'http://127.0.0.1:3190/health' };
  await assert.rejects(recordRelease(f.options, { inspect: async () => ({ ...container, image: 'old' }) }), /approved image ID/);
  await assert.rejects(recordRelease(f.options, { inspect: async () => ({ ...container, health: 'unhealthy' }) }), /no passing/);
  await assert.rejects(recordRelease(withHTTP, {
    inspect: async () => container, request: async () => new Response(null, { status: 503 }),
  }), /did not return HTTP 200/);
  let inspections = 0;
  await assert.rejects(recordRelease(withHTTP, {
    inspect: async () => inspections++ === 0 ? container : { ...container, startedAt: '2026-11-23T11:15:40.000Z' },
    request: async () => new Response(null, { status: 200 }),
  }), /container changed/);
  assert.deepEqual(await f.load(), f.original);
  assert.deepEqual(await readdir(f.directory), ['ops-metadata.json']);
});

test('a concurrent writer cannot replace the active verification', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pending = recordRelease(f.options, { inspect: async () => {
    entered.resolve();
    await release.promise;
    return container;
  } });
  try {
    await entered.promise;
    await assert.rejects(recordRelease(f.options), /Another release record/);
    assert.deepEqual(await f.load(), f.original);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal((await f.load()).HomeLab.verifiedReleases.length, 1);
});

test('verified HTTP can record a container with no declared Docker health check', async t => {
  const f = await fixture(t);
  const healthURL = 'http://127.0.0.1:3190/health';
  const published = { ...container, health: null, ports: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '3190' }] } };
  for (const unrelatedURL of ['https://example.invalid/health', 'http://127.0.0.1:3191/health']) {
    await assert.rejects(recordRelease({ ...f.options, healthURL: unrelatedURL }, {
      inspect: async () => published,
      request: async () => assert.fail('an unrelated endpoint must not be checked'),
    }), /loopback port published by this container/);
  }
  assert.deepEqual(await f.load(), f.original);
  const receipt = await recordRelease({ ...f.options, healthURL }, {
    inspect: async () => published,
    request: async (url, settings) => {
      assert.equal(url.href, healthURL);
      assert.equal(settings.redirect, 'error');
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(receipt.check, 'http-200');
  assert.equal((await f.load()).HomeLab.deployedAt, receipt.verifiedAt);
});
