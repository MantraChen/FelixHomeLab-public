// Usage: node tests/external-outage-rehearsal.mjs /path/to/compiled/external-monitor.js
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { outageTracker } from '../scripts/external-outage-events.mjs';

const { externalMonitorConfig, runExternalMonitor } = await import(pathToFileURL(resolve(process.argv[2])));
const directory = await mkdtemp(join(tmpdir(), 'x99-external-test-'));
const now = Date.now;
let server;
async function listen(tls, port) {
  server = createServer(tls, (_, response) => response.end('synthetic service'));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

try {
  const key = join(directory, 'fixture.key');
  const cert = join(directory, 'fixture.pem');
  execFileSync(process.env.OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=X99 test fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  const tls = { key: await readFile(key), cert: await readFile(cert) };
  const port = await listen(tls, 0);
  const config = externalMonitorConfig.parse({
    observerId: 'x99-external', allowLoopback: true, observerFamilies: [4], timeoutMs: 1000,
    targets: ['exambia-home', 'blog-home', 'homelab-status'].map(id => ({
      id, kind: 'page', url: `https://127.0.0.1:${port}/${id}`,
    })),
  });
  const tracker = outageTracker();
  const start = Math.floor(now() / config.intervalMs) * config.intervalMs + 10_000;
  async function sample(index, expected) {
    const checkedAt = start + index * config.intervalMs;
    Date.now = () => checkedAt;
    const run = await runExternalMonitor(config, { ca: tls.cert });
    assert.equal(run.state, expected);
    return tracker({ observerId: config.observerId, fresh: true, checkedAt, run })?.event;
  }

  assert.equal(await sample(0, 'operational'), undefined);
  await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
  assert.equal(await sample(1, 'down'), undefined);
  assert.equal(await sample(2, 'down'), 'public-ingress-unreachable');
  assert.equal(await sample(3, 'down'), undefined);
  await listen(tls, port);
  assert.equal(await sample(4, 'operational'), 'public-ingress-recovered');
  console.log('Real TLS listener outage: one failure event and one recovery event.');
} finally {
  Date.now = now;
  if (server?.listening) await new Promise(done => server.close(() => done()));
  await rm(directory, { recursive: true, force: true });
}
