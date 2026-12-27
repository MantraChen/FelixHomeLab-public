import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chown, chmod, lstat, mkdir, mkdtemp, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { recordRelease } from './record-release.mjs';

const run = promisify(execFile);
const commitPattern = /^[a-f0-9]{40}$/;
const identityPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const imagePattern = /^[a-z0-9][a-zA-Z0-9_./:@-]*$/;
const portalServices = new Set(['Blog', 'EXAMBIA', 'EXAOS', 'HomeLab', 'TeamSpeak']);

function parseJSON(value, label) {
  try {
    return JSON.parse(value);
  } catch {
    throw Error(label + ' did not contain valid JSON.');
  }
}

async function command(file, args, label, timeout = 15_000) {
  try {
    return (await run(file, args, { timeout, maxBuffer: 2 * 1024 * 1024 })).stdout.trim();
  } catch {
    throw Error(label + ' failed.');
  }
}

async function readRegular(path) {
  const info = await lstat(path);
  if (!info.isFile()) throw Error('Expected a regular file.');
  return { text: await readFile(path, 'utf8'), info };
}

async function atomicWrite(target, text, owner) {
  const temporary = await mkdtemp(join(dirname(target), '.compose-release-'));
  const pending = join(temporary, 'candidate');
  try {
    await writeFile(pending, text, { mode: 0o600, flag: 'wx', flush: true });
    if (owner) {
      if (process.getuid?.() === 0) await chown(pending, owner.uid, owner.gid);
      await chmod(pending, owner.mode & 0o777);
    }
    await rename(pending, target);
  } finally {
    await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(temporary);
  }
}

async function loadProfile(path) {
  const profile = parseJSON((await readRegular(resolve(path))).text, 'Release profile');
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(profile.project ?? '') ||
      !identityPattern.test(profile.service ?? '') || !portalServices.has(profile.portalService) ||
      ![profile.manifest, profile.metadataFile].every(value => typeof value === 'string' && isAbsolute(value)) ||
      (profile.envFile !== undefined && !isAbsolute(profile.envFile)) ||
      (profile.acceptance !== undefined && (!Array.isArray(profile.acceptance) || !profile.acceptance.length ||
        !profile.acceptance.every(value => typeof value === 'string') || !isAbsolute(profile.acceptance[0])))) {
    throw Error('Invalid release profile.');
  }
  if (profile.healthURL !== undefined) {
    const url = new URL(profile.healthURL);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) throw Error('Invalid health URL.');
  }
  return profile;
}

function compose(profile, manifest, args, timeout) {
  return command('docker', ['compose', '--ansi', 'never', '-p', profile.project,
    '--project-directory', dirname(profile.manifest), '--env-file', profile.envFile ?? '/dev/null',
    '-f', manifest, ...args], 'Docker Compose ' + args[0], timeout);
}

async function imageIdentity(reference) {
  if (!imagePattern.test(reference ?? '')) throw Error('Set a valid local Docker image reference.');
  const result = await command('docker', ['image', 'inspect', '--format',
    '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', reference], 'Local image inspection');
  const [id, commit] = result.split(' ');
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || !commitPattern.test(commit ?? '')) {
    throw Error('Image needs its full Git revision label and local image ID.');
  }
  return { id, commit };
}

async function containerId(profile) {
  const id = await compose(profile, profile.manifest, ['ps', '--status', 'running', '-q', profile.service]);
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Expected exactly one running target container.');
  return id;
}

async function assertRunningImage(profile, expected) {
  const id = await containerId(profile);
  const image = await command('docker', ['inspect', '--type', 'container', '--format', '{{.Image}}', id], 'Container inspection');
  if (image !== expected) throw Error('Running image differs from the approved image.');
  return id;
}

async function prepare(profile, manifest, reference, commit) {
  if (!commitPattern.test(commit ?? '')) throw Error('Set the full Git commit.');
  const actualCommit = await command('git', ['rev-parse', '--verify', commit + '^{commit}'], 'Git commit verification');
  if (actualCommit !== commit) throw Error('Git commit is not available in this checkout.');
  const live = parseJSON(await compose(profile, profile.manifest, ['config', '--format', 'json']), 'Compose manifest');
  const oldReference = live.services?.[profile.service]?.image;
  const [previous, next] = await Promise.all([imageIdentity(oldReference), imageIdentity(reference)]);
  if (next.commit !== commit || previous.id === next.id) throw Error('Candidate must be a different local image built from the specified Git commit.');
  await assertRunningImage(profile, previous.id);

  const old = oldReference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^([ \\t]+image:[ \\t]+)${old}([ \\t]*\\r?)$`, 'gm');
  if ([...manifest.text.matchAll(line)].length !== 1) {
    throw Error('Use a Compose manifest with exactly one literal image line for this service.');
  }
  const updated = manifest.text.replace(line, (_match, prefix, trailing) => prefix + reference + trailing);
  const directory = await mkdtemp(join(dirname(profile.manifest), '.compose-release-check-'));
  const file = join(directory, 'compose.yaml');
  try {
    await writeFile(file, updated, { mode: 0o600, flag: 'wx' });
    const candidate = parseJSON(await compose(profile, file, ['config', '--format', 'json']), 'Candidate manifest');
    live.services[profile.service].image = reference;
    if (!isDeepStrictEqual(candidate, live)) throw Error('Candidate would change Compose settings outside the target image.');
  } finally {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
  return { project: profile.project, service: profile.service, before: manifest.text, after: updated, previous, next };
}

async function up(profile) {
  await compose(profile, profile.manifest, ['up', '-d', '--no-deps', '--no-build', '--pull', 'never',
    '--force-recreate', '--wait', '--wait-timeout', '90', profile.service], 120_000);
}

async function receipt(profile, manifest, expected) {
  const id = await assertRunningImage(profile, expected.id);
  if (profile.acceptance) {
    await command(profile.acceptance[0], profile.acceptance.slice(1), 'Service acceptance', 60_000);
  }
  if (await assertRunningImage(profile, expected.id) !== id) throw Error('Container changed during service acceptance.');
  return recordRelease({
    service: profile.portalService, metadataFile: profile.metadataFile, healthURL: profile.healthURL,
    operator: process.env.SUDO_USER || userInfo().username, container: id, image: expected.id,
    commit: expected.commit, configRevision: createHash('sha256').update(manifest).digest('hex'),
  });
}

async function deploy(profile, manifest, plan, stateFile) {
  const { text } = await readRegular(profile.manifest);
  if (text !== plan.before) throw Error('Live manifest changed during preflight.');
  await atomicWrite(stateFile, JSON.stringify(plan) + '\n');
  await atomicWrite(profile.manifest, plan.after, manifest.info);
  try {
    await up(profile);
    return await receipt(profile, plan.after, plan.next);
  } catch (error) {
    try {
      await atomicWrite(profile.manifest, plan.before, manifest.info);
      await up(profile);
      await assertRunningImage(profile, plan.previous.id);
    } catch {
      throw Error('Release failed and automatic recovery is incomplete. Use rollback with the same profile.');
    }
    throw Error('Release failed and the previous image was restored. ' + error.message);
  }
}

async function rollback(profile, manifest, stateFile) {
  const state = await readRegular(stateFile);
  if (state.info.mode & 0o077) throw Error('Release state must be private.');
  const plan = parseJSON(state.text, 'Release state');
  if (plan.project !== profile.project || plan.service !== profile.service ||
      ![plan.before, plan.after].includes(manifest.text)) throw Error('Live manifest or project differs from release state.');
  await atomicWrite(profile.manifest, plan.before, manifest.info);
  await up(profile);
  return receipt(profile, plan.before, plan.previous);
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      profile: { type: 'string' }, image: { type: 'string' }, commit: { type: 'string' },
    } });
    const [action] = positionals;
    if (positionals.length !== 1 || !['check', 'deploy', 'rollback'].includes(action) || !values.profile ||
        (action === 'rollback' && (values.image || values.commit))) {
      throw Error('Usage: compose-release.mjs check|deploy --profile FILE --image IMAGE --commit SHA; rollback --profile FILE');
    }
    const profile = await loadProfile(values.profile);
    const stateFile = profile.manifest + '.release.json';
    const lock = profile.manifest + '.release.lock';
    await mkdir(lock, { mode: 0o700 });
    try {
      const manifest = await readRegular(profile.manifest);
      let result;
      if (action === 'rollback') {
        result = await rollback(profile, manifest, stateFile);
      } else {
        const plan = await prepare(profile, manifest, values.image, values.commit);
        result = action === 'deploy' ? await deploy(profile, manifest, plan, stateFile) : plan.next;
      }
      console.log(JSON.stringify(result));
    } finally {
      await rmdir(lock);
    }
  } catch (error) {
    console.error('Compose release failed. ' + error.message);
    process.exitCode = 1;
  }
}
