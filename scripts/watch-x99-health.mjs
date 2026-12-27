import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cpuPercent, cpuSnapshot, memorySnapshot } from '../metrics.mjs';
import { dockerAlertTargets, notifyOps } from './notify-ops.mjs';
import { kumaKeys, sampleKuma, sampleOffsite } from './watch-x99-service-sources.mjs';

const run = promisify(execFile);
const groups = new Map([
  ['HomeLab', ['felix-portal-portal-1']],
  ['Kuma', ['felix-kuma-kuma-1']],
  ['TeamSpeak', ['felix-teamspeak-teamspeak-1']],
  ['Portainer', ['felix-portainer-portainer-1']],
  ['Blog', ['blog-app']],
  ['EXAOS', ['exaos-authority-1', 'exaos-policy-1']],
  ['EXAMBIA', ['exambia-v6-exambia-api-1', 'exambia-v6-exambia-beta-1',
    'exambia-v6-exambia-bot-1', 'exambia-v6-exambia-postgres-1',
    'exambia-v6-exambia-redis-1', 'exambia-v6-exambia-stable-1']],
]);
const rules = [
  { event: 'docker', service: 'HomeLab', limit: 2 },
  ...['disk', 'memory', 'cpu'].map(event => ({ event, service: 'HomeLab', limit: 5 })),
  ...[...groups.keys(), '1Panel'].map(service => ({ event: 'container', service, limit: 2 })),
];
const evidenceRules = [...kumaKeys, 'monitoring:Kuma', 'backup-window:HomeLab', 'offsite:HomeLab'].map(key => {
  const [event, service] = key.split(':');
  return { event, service, limit: event === 'monitoring' ? 3 : 2 };
});
rules.push(...evidenceRules);
const keyFor = ({ service, event }) => [event, service].join(':');
const restartWindow = 5 * 60_000;
const maximumSampleGap = 150_000;

async function docker(args) {
  const { stdout } = await run('/usr/bin/docker', args, { timeout: 6000, maxBuffer: 256 * 1024 });
  return stdout.trim().split('\n').filter(Boolean);
}

async function sampleDocker(prior, now) {
  const listing = await docker(['ps', '--all', '--no-trunc', '--format', '{{.ID}} {{.Names}}']);
  const containers = new Map(listing.map(line => {
    const [id, name] = line.split(' ');
    return [name, id];
  }));
  const runningProxy = [...containers.keys()].find(name => name.startsWith('1Panel-openresty-'));
  const expected = new Map([...groups, ['1Panel', [runningProxy || 'OpenResty']]]);
  const ids = [...expected.values()].flat().map(name => containers.get(name)).filter(Boolean);
  const snapshots = new Map();
  if (ids.length) {
    const format = '{{json .Name}} {{json .Id}} {{json .State.Status}} ' +
      '{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}} {{.RestartCount}} {{.State.ExitCode}}';
    for (const row of await docker(['inspect', '--type', 'container', '--format', format, ...ids])) {
      const [name, id, status, health, count, exitCode] = row.split(' ').map(value => JSON.parse(value));
      snapshots.set(name.slice(1), { id, status, health, count, exitCode });
    }
  }
  const history = {};
  const dockerEvidence = {};
  const samples = { 'docker:HomeLab': false };
  for (const [service, names] of expected) {
    let failed = false;
    const key = 'container:' + service;
    for (const name of names) {
      const target = service === '1Panel' ? 'openresty' : dockerAlertTargets[name];
      const snapshot = snapshots.get(name);
      if (!snapshot) {
        failed = true;
        dockerEvidence[key] ??= { target, status: 'missing' };
        continue;
      }
      const old = prior[name];
      const points = old?.id === snapshot.id
        ? old.points.filter(point => now - point.time <= restartWindow && now >= point.time)
        : [];
      const oldest = points[0];
      const restarts = oldest ? Math.max(0, snapshot.count - oldest.count) : 0;
      points.push({ time: now, count: snapshot.count });
      history[name] = { id: snapshot.id, points };
      if (snapshot.status !== 'running' || snapshot.health === 'unhealthy' || restarts >= 2) {
        failed = true;
        let status = snapshot.status;
        if (status === 'running') status = snapshot.health === 'unhealthy' ? 'unhealthy' : 'restart-loop';
        if (!['exited', 'dead', 'paused', 'created', 'restarting', 'unhealthy', 'restart-loop'].includes(status)) {
          status = 'stopped';
        }
        dockerEvidence[key] ??= { target, status, exitCode: snapshot.exitCode, restarts };
      }
    }
    samples[key] = failed;
  }
  return { samples, history, dockerEvidence };
}

function threshold(value, high, low) {
  if (value === null) return null;
  if (value >= high) return true;
  if (value <= low) return false;
  return null;
}

async function collect(state, now) {
  const [cpu, memory, disk, engine, kuma, offsite] = await Promise.allSettled([
    readFile('/proc/stat', 'utf8').then(cpuSnapshot),
    readFile('/proc/meminfo', 'utf8').then(memorySnapshot),
    statfs('/'),
    sampleDocker(state.history, now),
    Promise.resolve().then(() => sampleKuma(process.env.X99_KUMA_DB || '/run/x99-kuma-alerts/kuma.db', now)),
    sampleOffsite(process.env.X99_BACKUP_RECEIPTS || '/run/x99-backup-receipts', now),
  ]);
  const samples = {};
  const elapsed = now - state.time;
  if (cpu.status === 'fulfilled' && state.cpu && elapsed > 0 && elapsed <= maximumSampleGap) {
    samples['cpu:HomeLab'] = threshold(cpuPercent(state.cpu, cpu.value), 90, 85);
  }
  if (memory.status === 'fulfilled') {
    samples['memory:HomeLab'] = threshold(memory.value.percent, 90, 85);
  }
  if (disk.status === 'fulfilled') {
    const { blocks, bfree, bavail, bsize } = disk.value;
    const capacity = blocks - bfree + bavail;
    const freeGiB = bavail * bsize / 2 ** 30;
    if (capacity > 0) {
      const percent = 100 * (blocks - bfree) / capacity;
      if (percent >= 90 || freeGiB <= 5) samples['disk:HomeLab'] = true;
      if (percent <= 85 && freeGiB >= 8) samples['disk:HomeLab'] = false;
    }
  }
  if (engine.status === 'fulfilled') Object.assign(samples, engine.value.samples);
  else samples['docker:HomeLab'] = true;
  if (kuma.status === 'fulfilled') Object.assign(samples, kuma.value);
  else samples['monitoring:Kuma'] = true;
  if (offsite.status === 'fulfilled') Object.assign(samples, offsite.value);
  else samples['backup-window:HomeLab'] = true;
  return {
    samples,
    cpu: cpu.status === 'fulfilled' ? cpu.value : null,
    history: engine.status === 'fulfilled' ? engine.value.history : state.history,
    dockerEvidence: engine.status === 'fulfilled' ? engine.value.dockerEvidence : {},
  };
}

export function advanceIncidents(current, samples, continuous, dockerEvidence = {}, observedAt) {
  const incidents = {};
  let next;
  for (const rule of rules) {
    const key = keyFor(rule);
    const { phase, good, bad, evidence, checkedAt } = current[key] || { phase: 'healthy', good: 0, bad: 0 };
    const sample = samples[key];
    const entry = {
      phase,
      bad: sample === true ? Math.min(rule.limit, (continuous ? bad : 0) + 1) : 0,
      good: sample === false ? Math.min(2, (continuous ? good : 0) + 1) : 0,
    };
    if (phase !== 'healthy' && Number.isSafeInteger(checkedAt) && checkedAt <= observedAt) entry.checkedAt = checkedAt;
    if (phase === 'healthy' && entry.bad >= rule.limit) {
      entry.phase = 'pending';
      if (Number.isSafeInteger(observedAt)) entry.checkedAt = observedAt;
      if (dockerEvidence[key]) entry.evidence = dockerEvidence[key];
    } else if (phase !== 'healthy' && evidence) {
      entry.evidence = evidence;
    }
    if (phase === 'recovering' && sample === true) entry.phase = 'reported';
    if (phase === 'reported' && entry.good >= 2) {
      entry.phase = 'recovering';
      if (Number.isSafeInteger(observedAt)) entry.checkedAt = observedAt;
    }
    if (!next && (entry.phase === 'pending' || (entry.phase === 'recovering' && entry.good >= 2))) {
      next = {
        key, service: rule.service, event: rule.event,
        result: entry.phase === 'pending' ? 'failed' : 'recovered',
        ...(entry.evidence ? { evidence: entry.evidence } : {}),
        ...(entry.checkedAt !== undefined ? { checkedAt: entry.checkedAt } : {}),
      };
    }
    incidents[key] = entry;
  }
  return { incidents, next };
}

async function load(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { time: 0, cpu: null, history: {}, incidents: {} };
  }
}

async function save(file, state) {
  const temporary = file + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function main() {
  const sampleOnly = process.argv.length === 3 && process.argv[2] === '--sample-only';
  if (sampleOnly) {
    const { samples } = await collect({ history: {} }, Date.now());
    const docker = samples['docker:HomeLab'] ? 'unavailable' : 'available';
    const containers = Object.entries(samples)
      .filter(([key, failed]) => key.startsWith('container:') && failed)
      .map(([key]) => key.replace('container:', ''));
    const evidence = Object.fromEntries(evidenceRules.map(keyFor).filter(key => Object.hasOwn(samples, key)).map(key => [key, samples[key]]));
    console.info(JSON.stringify({ docker, containers, disk: samples['disk:HomeLab'], memory: samples['memory:HomeLab'], evidence }));
    return;
  }
  if (process.argv.length !== 2 || !process.env.STATE_DIRECTORY) throw new Error('Invalid invocation.');
  const file = join(process.env.STATE_DIRECTORY, 'health.json');
  const previous = await load(file);
  const now = Date.now();
  const elapsed = now - previous.time;
  if (elapsed >= 0 && elapsed < 30_000) return;
  const { samples, cpu, history, dockerEvidence } = await collect(previous, now);
  const { incidents, next } = advanceIncidents(previous.incidents, samples, elapsed >= 0 && elapsed <= maximumSampleGap, dockerEvidence, now);
  const updated = { time: now, cpu, history, incidents };
  await save(file, updated);
  if (!next) return;
  await notifyOps(next);
  incidents[next.key].phase = next.result === 'failed' ? 'reported' : 'healthy';
  if (next.result === 'recovered') {
    delete incidents[next.key].evidence;
    delete incidents[next.key].checkedAt;
  }
  await save(file, updated);
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    console.error('X99 health sample or Feishu delivery could not be completed.');
    process.exitCode = 1;
  }
}
