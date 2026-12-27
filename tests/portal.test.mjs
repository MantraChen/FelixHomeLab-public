import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

test('the public host serves only status while the operations portal requires its own Access audience', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'felix-portal-test-'));
  let child;
  let exited;
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const metadata = join(directory, 'releases.json');
  await writeFile(metadata, JSON.stringify({
    Blog: { version: 'release-fixture', deployedAt: '2026-11-22T08:00:00Z', unauthorizedField: 'do not render' },
  }));

  const selector = createServer();
  selector.listen(0, '127.0.0.1');
  await once(selector, 'listening');
  const { port } = selector.address();
  await new Promise(resolve => selector.close(resolve));

  const team = 'felix-fixture.cloudflareaccess.com';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture' };
  const fixture = `
    globalThis.fetch = async input => {
      const url = String(input);
      if (url === 'https://${team}/cdn-cgi/access/certs') {
        return Response.json({ keys: [${JSON.stringify(jwk)}] });
      }
      if (url.endsWith('/api/status-page/felix')) {
        return Response.json({
          publicGroupList: [{ monitorList: [{ id: 10, name: 'Blog 站点', url: 'internal-url' }] }],
          incident: { title: 'Investigating', content: 'Public progress', notes: 'internal-notes' },
          maintenanceList: [{ title: 'Scheduled maintenance', description: 'Public notice', notes: 'internal-notes' }],
        });
      }
      if (url.endsWith('/api/status-page/heartbeat/felix')) {
        return Response.json({ heartbeatList: { 10: [{ status: 1, ping: 15, msg: 'internal-message' }] }, uptimeList: { '10_24': '1.0' } });
      }
      throw Error('Unexpected dependency URL');
    };
    await import('./server.mjs');
  `;
  child = spawn(process.execPath, ['--input-type=module', '-e', fixture], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port), DATA_DIR: directory,
      CF_ACCESS_TEAM: team, CF_ACCESS_AUD: 'management', CF_PORTAL_ACCESS_AUD: 'portal',
      CF_DOCKER_ACCESS_AUD: 'docker',
      OPS_METADATA_FILE: metadata, NETWORK_INTERFACE: 'lo',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let startupError = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', data => { startupError += data; });
  exited = new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', error => { startupError += error.message; });
  });
  function get(host, path, token) {
    const headers = { host };
    if (token) headers['cf-access-jwt-assertion'] = token;
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, headers, timeout: 2000 }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('end', () => resolve({
          status: response.statusCode,
          cache: response.headers['cache-control'],
          body: Buffer.concat(chunks).toString('utf8'),
        }));
        response.once('error', reject);
      });
      req.once('timeout', () => req.destroy(Error('Request timed out')));
      req.once('error', reject);
      req.end();
    });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal((await get('status.homelab.example.com', '/health')).status, 200);
      break;
    } catch (error) {
      if (attempt >= 40 || child.exitCode !== null) throw Error(startupError || error.message, { cause: error });
      await delay(100);
    }
  }
  function token(audience) {
    const now = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = encode({ alg: 'RS256', kid: 'fixture' }) + '.' +
      encode({ aud: [audience], iss: `https://${team}`, exp: now + 60, iat: now });
    return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
  }
  const portal = 'homelab.example.com', status = 'status.homelab.example.com';
  const publicPage = await get(status, '/');
  assert.equal(publicPage.status, 200);
  assert.match(publicPage.body, /维护公告/);
  assert.doesNotMatch(publicPage.body, /1Panel|Portainer|Grafana|kuma\.homelab\.example\.com|服务器资源/);
  const response = await get(status, '/api/status?range=7d');
  assert.equal(response.status, 200);
  const data = JSON.parse(response.body);
  assert.deepEqual(Object.keys(data).sort(), ['incident','maintenance','serviceError','services','servicesUpdatedAt']);
  assert.equal(data.services[0].uptime24h, 1);
  assert.deepEqual(data.incident, { title: 'Investigating', description: 'Public progress' });
  assert.doesNotMatch(response.body, /internal-|release-fixture/);
  assert.equal((await get(status, '/api/ops', token('portal'))).status, 404);
  assert.equal((await get(status, '/internal/access', token('management'))).status, 404);
  assert.equal((await get(status, '/internal/docker-access', token('docker'))).status, 404);
  assert.equal((await get(portal, '/')).status, 401);
  assert.equal((await get(portal, '/health')).status, 401);
  assert.equal((await get(portal, '/health', token('portal'))).status, 200);
  assert.equal((await get(portal, '/api/ops', token('management'))).status, 401);
  assert.equal((await get('127.0.0.1', '/internal/access', token('management'))).status, 204);
  assert.equal((await get('127.0.0.1', '/internal/docker-access')).status, 401);
  assert.equal((await get('127.0.0.1', '/internal/docker-access', token('management'))).status, 401);
  assert.equal((await get('127.0.0.1', '/internal/docker-access', token('portal'))).status, 401);
  assert.equal((await get('127.0.0.1', '/internal/docker-access', token('docker'))).status, 204);
  const privatePage = await get(portal, '/', token('portal'));
  assert.equal(privatePage.status, 200);
  assert.match(privatePage.body, /Portainer/);
  assert.match(privatePage.body, /href="https:\/\/monitor\.homelab\.example\.com">\s*<span[\s\S]*?<strong>Grafana<\/strong>/);
  assert.match(privatePage.body, /href="https:\/\/kuma\.homelab\.example\.com">\s*<span[\s\S]*?<strong>Uptime Kuma<\/strong>/);
  assert.match(privatePage.cache, /no-store/);
  const summary = await get(portal, '/api/ops', token('portal'));
  assert.equal(summary.status, 200);
  const ops = JSON.parse(summary.body);
  assert.ok(Object.hasOwn(ops, 'resources'));
  assert.equal(ops.releases.Blog.version, 'release-fixture');
  assert.equal(ops.releases.Blog.backupAt, null);
  assert.doesNotMatch(summary.body, /unauthorizedField/);
});
