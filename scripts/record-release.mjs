import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rename, rmdir, stat, unlink, writeFile, chown } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { notifyOps } from './notify-ops.mjs';

const services = new Set(['Blog', 'EXAMBIA', 'EXAOS', 'HomeLab', 'TeamSpeak']);
const run = promisify(execFile);
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const containerPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const labelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/;

async function inspectContainer(container) {
  const format = '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},' +
    '"startedAt":{{json .State.StartedAt}},"ports":{{json .NetworkSettings.Ports}},' +
    '"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}';
  const { stdout } = await run('docker', ['inspect', '--type', 'container', '--format', format, container], {
    timeout: 5000,
    maxBuffer: 4096,
  });
  return JSON.parse(stdout);
}

function validate(input) {
  if (!services.has(input.service)) throw new Error('Choose a service listed in the HomeLab portal.');
  if (!input.metadataFile) throw new Error('Set the private portal metadata file.');
  if (!containerPattern.test(input.container ?? '')) throw new Error('Set a valid Docker container name.');
  if (!imagePattern.test(input.image ?? '')) throw new Error('Set the approved local image ID as sha256:<digest>.');
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(input.commit ?? '')) throw new Error('Set the full Git commit.');
  if (!labelPattern.test(input.configRevision ?? '')) throw new Error('Set the approved configuration revision.');
  const version = input.version ?? input.commit.slice(0, 12);
  if (!labelPattern.test(version)) throw new Error('Version must be a single release label.');
  if (!labelPattern.test(input.operator ?? '')) throw new Error('The operating account has an invalid name.');
  const healthURL = input.healthURL ? new URL(input.healthURL) : null;
  if (healthURL) {
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(healthURL.hostname);
    if (healthURL.username || healthURL.password || healthURL.search || healthURL.hash ||
        !(healthURL.protocol === 'https:' || (healthURL.protocol === 'http:' && loopback))) {
      throw new Error('Set an HTTPS health URL or a loopback HTTP URL without credentials, query or fragment.');
    }
  }
  return { ...input, version, healthURL, metadataFile: resolve(input.metadataFile) };
}

async function readMetadata(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('The portal metadata path must be a regular file.');
    const records = JSON.parse(await readFile(file, 'utf8'));
    if (!records || typeof records !== 'object' || Array.isArray(records)) {
      throw new Error('Invalid portal metadata document.');
    }
    return { records, owner: info };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { records: {}, owner: await stat(dirname(file)) };
  }
}

function checkContainer(snapshot, image) {
  if (snapshot?.running !== true || snapshot.image !== image || !/^[a-f0-9]{64}$/.test(snapshot.id ?? '') ||
      !Number.isFinite(Date.parse(snapshot.startedAt))) {
    throw new Error('The running container could not be matched to the approved image ID.');
  }
  if (snapshot.health !== null && snapshot.health !== 'healthy') {
    throw new Error('The container has no passing Docker health check.');
  }
}

function checkHTTPBinding(snapshot, url) {
  if (snapshot.health === 'healthy') return;
  const host = { '127.0.0.1': '127.0.0.1', '[::1]': '::1' }[url.hostname];
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const bindings = Object.entries(snapshot.ports ?? {}).flatMap(([key, values]) =>
    key.endsWith('/tcp') && Array.isArray(values) ? values : []);
  if (!host || !bindings.some(binding => binding.HostIp === host && binding.HostPort === port)) {
    throw new Error('Without Docker health, use an HTTP endpoint on a loopback port published by this container.');
  }
}

async function saveMetadata(file, records, owner) {
  const staging = await mkdtemp(join(dirname(file), `.${basename(file)}-`));
  const candidate = join(staging, 'metadata.json');
  try {
    await writeFile(candidate, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true });
    if (process.getuid?.() === 0) await chown(candidate, owner.uid, owner.gid);
    await rename(candidate, file);
  } finally {
    await unlink(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(staging);
  }
}

export async function recordRelease(input, { inspect = inspectContainer, request = fetch } = {}) {
  const settings = validate(input);
  const { metadataFile, service, image, container, healthURL } = settings;
  const lock = `${metadataFile}.lock`;
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Another release record is being written to this metadata file.');
  }

  try {
    const { records, owner } = await readMetadata(metadataFile);
    const before = await inspect(container);
    checkContainer(before, image);
    let check = 'docker-health';
    if (healthURL) {
      checkHTTPBinding(before, healthURL);
      const response = await request(healthURL, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      if (response.status !== 200) throw new Error('The service health endpoint did not return HTTP 200.');
      check = 'http-200';
    } else if (before.health !== 'healthy') {
      throw new Error('The container has no passing Docker health check.');
    }

    const after = await inspect(container);
    checkContainer(after, image);
    if (healthURL) checkHTTPBinding(after, healthURL);
    if (after.id !== before.id || after.startedAt !== before.startedAt || (!healthURL && after.health !== 'healthy')) {
      throw new Error('The container changed or lost health during verification.');
    }

    const receipt = {
      commit: settings.commit, image, configRevision: settings.configRevision, operator: settings.operator,
      containerId: after.id, startedAt: after.startedAt, verifiedAt: new Date().toISOString(), check,
    };
    const previous = records[service] ?? {};
    if (typeof previous !== 'object' || Array.isArray(previous)) throw new Error('Invalid service metadata.');
    const history = Array.isArray(previous.verifiedReleases) ? previous.verifiedReleases : [];
    const latest = history[0];
    if (previous.version === settings.version && latest &&
        ['commit', 'image', 'configRevision', 'containerId', 'startedAt', 'check'].every(key => latest[key] === receipt[key])) {
      return latest;
    }
    records[service] = {
      ...previous,
      version: settings.version,
      deployedAt: receipt.verifiedAt,
      verifiedReleases: [receipt, ...history].slice(0, 20),
    };
    await saveMetadata(metadataFile, records, owner);
    return receipt;
  } finally {
    await rmdir(lock);
  }
}

export async function notifyReleaseResult(service, result, directory, send = notifyOps) {
  if (!services.has(service) || !['failed', 'succeeded'].includes(result)) {
    throw new Error('Invalid release notification.');
  }
  if (!directory) {
    if (result === 'failed') await send({ service, event: 'release', result });
    return;
  }
  const file = join(directory, service + '.incident');
  let state;
  try {
    state = await readFile(file, 'utf8');
    if (state !== 'pending' && state !== 'reported') throw new Error('Invalid release alert state.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (result === 'succeeded') return;
    await writeFile(file, 'pending', { flag: 'wx', mode: 0o600, flush: true });
    state = 'pending';
  }
  if (state === 'pending') {
    await send({ service, event: 'release', result: 'failed' });
    const staging = await mkdtemp(join(directory, '.release-'));
    const candidate = join(staging, 'incident');
    try {
      await writeFile(candidate, 'reported', { flag: 'wx', mode: 0o600, flush: true });
      await rename(candidate, file);
    } finally {
      await unlink(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(staging);
    }
  }
  if (result === 'succeeded') {
    await send({ service, event: 'release', result: 'recovered' });
    await unlink(file);
  }
}

if (import.meta.main) {
  let attemptedService;
  let verified = false;
  try {
    const { values } = parseArgs({ options: {
      service: { type: 'string' }, container: { type: 'string' }, commit: { type: 'string' },
      image: { type: 'string' }, version: { type: 'string' }, 'config-revision': { type: 'string' },
      'health-url': { type: 'string' }, 'metadata-file': { type: 'string' },
    } });
    if (services.has(values.service)) attemptedService = values.service;
    const receipt = await recordRelease({
      ...values, metadataFile: values['metadata-file'], configRevision: values['config-revision'],
      healthURL: values['health-url'], operator: process.env.SUDO_USER || userInfo().username,
    });
    verified = true;
    console.log(JSON.stringify(receipt));
  } catch (error) {
    console.error(`Release receipt failed: ${error.message}`);
    process.exitCode = 1;
    if (attemptedService && process.env.FELIX_FEISHU_ALERT_CONFIG) {
      try {
        await notifyReleaseResult(attemptedService, 'failed', process.env.X99_RELEASE_ALERT_STATE);
      } catch (deliveryError) {
        console.error(deliveryError.message);
      }
    }
  }
  if (verified && process.env.FELIX_FEISHU_ALERT_CONFIG && process.env.X99_RELEASE_ALERT_STATE) {
    try {
      await notifyReleaseResult(attemptedService, 'succeeded', process.env.X99_RELEASE_ALERT_STATE);
    } catch {
      console.error('Release recovery notification could not be delivered or saved.');
    }
  }
}
