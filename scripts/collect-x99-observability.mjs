import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { dockerAlertTargets } from './notify-ops.mjs';
import { classifyHeartbeat, monitors } from './watch-x99-service-sources.mjs';

const exec = promisify(execFile);
const maxSampleAge = 150_000;
const releaseServices = ['Blog', 'EXAMBIA', 'EXAOS', 'HomeLab', 'TeamSpeak'];
const stamp = '[0-9]{8}T[0-9]{6}Z';
const digest = /^[a-f0-9]{64}$/i;
const seconds = milliseconds => Math.floor(milliseconds / 1000);
const mtime = async path => (await stat(path)).mtimeMs;
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const formatLabel = value => JSON.stringify(value);
const restoredDatabases = names => Array.isArray(names) && ['exambia', 'postgres'].every(name => names.includes(name));

function samples(metric, label, values) {
  return Object.entries(values).map(([key, value]) => `${metric}{${label}=${formatLabel(key)}} ${value}`);
}

export function containerRestarts(state, now) {
  const values = {};
  for (const [name, entry] of Object.entries(state.history || {})) {
    const target = dockerAlertTargets[name] ?? (/^1Panel-openresty-[a-zA-Z0-9]+$/.test(name) ? 'openresty' : null);
    const point = entry?.points?.at(-1);
    if (target && Number.isSafeInteger(point?.time) && point.time <= now && now - point.time <= maxSampleAge &&
        Number.isSafeInteger(point.count) && point.count >= 0) values[target] = point.count;
  }
  return values;
}

function siteLatencies(path, now) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout=1000');
    const rows = database.prepare(
      'SELECT m.name, m.interval, h.status, h.time, h.ping FROM monitor m ' +
      'JOIN heartbeat h ON h.id=(SELECT id FROM heartbeat WHERE monitor_id=m.id ORDER BY id DESC LIMIT 1) WHERE m.active=1',
    ).all();
    const values = {};
    for (const row of rows) {
      const key = monitors.get(row.name)?.[0];
      if (key?.startsWith('endpoint:') && classifyHeartbeat(row, now) === false && Number.isFinite(row.ping) && row.ping >= 0) {
        values[key.slice('endpoint:'.length)] = row.ping / 1000;
      }
    }
    return values;
  } finally {
    database.close();
  }
}

async function optionalEvidence(read) {
  try {
    return await read();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function backupMilestones(archives, restores, now) {
  const stages = {};
  function record(stage, time) {
    if (Number.isFinite(time) && time > 0 && time <= now) stages[stage] = Math.max(stages[stage] ?? 0, seconds(time));
  }
  const receipts = (await readdir(archives)).filter(file => new RegExp(`^${stamp}\\.verification\\.json$`).test(file));
  for (const name of receipts) {
    await optionalEvidence(async () => {
      const path = join(archives, name);
      const receipt = await json(path);
      if (!receipt?.production || !digest.test(receipt.archive_sha256) ||
          !Number.isSafeInteger(receipt.archive_bytes) || receipt.archive_bytes < 1) return;
      const archive = await stat(path.replace('.verification.json', '.tar.gz.gpg'));
      if (!archive.isFile() || archive.size !== receipt.archive_bytes) return;
      const verifiedAt = await mtime(path);
      record('archive', verifiedAt);

      const marker = path.replace('.verification.json', '.mirrored');
      const accepted = (await readFile(marker, 'utf8')).trim().toLowerCase();
      const receivedAt = await mtime(marker);
      if (accepted === receipt.archive_sha256.toLowerCase() && receivedAt >= verifiedAt) record('windows', receivedAt);
    });
  }

  const reports = new Map();
  for (const file of await readdir(restores).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    const match = new RegExp(`^windows-(${stamp})-(verified|postgres)-[a-zA-Z0-9]+\\.json$`).exec(file);
    if (!match) continue;
    await optionalEvidence(async () => {
      const path = join(restores, file);
      const report = await json(path);
      const time = await mtime(path);
      const [,, type] = match;
      const valid = type === 'verified'
        ? report?.additional_files_verified > 0 && Object.keys(report.database_tables ?? {}).length > 0 &&
          restoredDatabases(report.production?.postgres_databases)
        : report?.exambia_tables > 0 && restoredDatabases(report.isolated_postgres_databases_restored);
      if (!valid || time > now) return;
      const matched = reports.get(match[1]) ?? {};
      matched[type] = Math.max(matched[type] ?? 0, time);
      reports.set(match[1], matched);
    });
  }
  for (const { verified, postgres } of reports.values()) {
    if (verified && postgres) record('restore', Math.max(verified, postgres));
  }
  return stages;
}

export function releaseEvents(records, now) {
  return releaseServices.flatMap(service =>
    (Array.isArray(records[service]?.verifiedReleases) ? records[service].verifiedReleases.slice(0, 20) : [])
      .filter(receipt => ['http-200', 'docker-health'].includes(receipt?.check) &&
        /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(receipt.commit))
      .map(receipt => ({ service, commit: receipt.commit, time: Date.parse(receipt.verifiedAt) }))
      .filter(event => event.time > 0 && event.time <= now),
  ).sort((a, b) => b.time - a.time);
}

export async function annotateReleases(events, token, request = fetch) {
  if (!/^glsa_[a-zA-Z0-9_]{25,256}$/.test(token)) throw Error('Invalid Grafana annotation credential');
  if (!events.length) return 0;
  const endpoint = 'http://127.0.0.1:13000/api/annotations';
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const send = async (path, options) => {
    const response = await request(path, { headers, redirect: 'error', signal: AbortSignal.timeout(4000), ...options });
    if (!response.ok) throw Error('Grafana did not acknowledge release annotations');
    return response.json();
  };
  const from = events.at(-1).time;
  const existing = await send(endpoint + '?tags=x99-release&limit=1000&from=' + from);
  const known = new Set(existing.flatMap(event => event.tags || []));
  let inserted = 0;
  for (const { service, commit, time } of events) {
    const id = 'receipt-' + createHash('sha256').update(`${service}:${commit}:${time}`).digest('hex').slice(0, 24);
    if (known.has(id)) continue;
    await send(endpoint, { method: 'POST', body: JSON.stringify({
      time, tags: ['x99-release', service, id], text: `${service} · ${commit.slice(0, 12)} · 健康验收通过`,
    }) });
    known.add(id);
    inserted++;
  }
  return inserted;
}

async function smartMetrics(devices) {
  const health = {}, temperatures = {};
  for (const device of devices) {
    let output;
    try {
      ({ stdout: output } = await exec('/usr/sbin/smartctl', ['-j', '-a', '-n', 'standby', '/dev/' + device], { timeout: 4000, maxBuffer: 256 * 1024 }));
    } catch (error) {
      // smartctl also returns nonzero for genuine SMART failures.
      if (!Number.isInteger(error.code) || !error.stdout) throw error;
      output = error.stdout;
    }
    const report = JSON.parse(output);
    if (typeof report.smart_status?.passed === 'boolean') health[device] = Number(report.smart_status.passed);
    if (Number.isFinite(report.temperature?.current)) temperatures[device] = report.temperature.current;
  }
  return [...samples('x99_disk_smart_health_passed', 'device', health), ...samples('x99_disk_temperature_celsius', 'device', temperatures)];
}

async function writeMetrics(directory, lines) {
  const temporary = join(directory, '.samples-' + randomUUID());
  try {
    await writeFile(temporary, lines.join('\n') + '\n', { mode: 0o644, flag: 'wx', flush: true });
    await rename(temporary, join(directory, 'x99.prom'));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function main() {
  const now = Date.now();
  const data = process.env.HOMELAB_STATE_DIR || '/var/lib/homelab/state';
  const shared = process.env.HOMELAB_SHARED_DIR || '/opt/homelab/shared';
  const devices = (process.env.X99_SMART_DEVICES ?? '').split(' ').filter(Boolean);
  if (devices.some(device => !/^(?:sd[a-z]+|nvme[0-9]+n[0-9]+)$/.test(device))) throw Error('Invalid SMART device');
  const releases = json(shared + '/portal/ops-metadata.json').then(records => releaseEvents(records, now));
  const sources = {
    docker: json('/var/lib/x99-host-alerts/health.json').then(state => samples('x99_container_restarts_total', 'target', containerRestarts(state, now))),
    kuma: Promise.resolve().then(() => samples('x99_site_probe_duration_seconds', 'service', siteLatencies(shared + '/kuma/kuma.db', now))),
    backup: backupMilestones(data + '/x99-precutover', data + '/x99-offsite-restore', now).then(stages => samples('x99_backup_verified_timestamp_seconds', 'stage', stages)),
    release: releases.then(events => {
      const latest = {};
      for (const event of events) latest[event.service] ??= seconds(event.time);
      return samples('x99_release_verified_timestamp_seconds', 'service', latest);
    }),
    smart: smartMetrics(devices),
  };
  const names = Object.keys(sources);
  const collected = await Promise.allSettled(Object.values(sources));
  const metrics = [`x99_metrics_collected_timestamp_seconds ${seconds(now)}`];
  for (const [index, result] of collected.entries()) {
    const name = names[index];
    const ok = result.status === 'fulfilled';
    metrics.push(`x99_metrics_source_available{source="${name}"} ${Number(ok)}`);
    if (ok) metrics.push(...result.value);
    else console.error('X99 metrics unavailable for ' + name);
  }
  await writeMetrics('/var/lib/x99-observability/metrics', metrics);

  const credentials = process.env.CREDENTIALS_DIRECTORY;
  if (credentials) {
    const token = (await readFile(join(credentials, 'grafana-token'), 'utf8')).trim();
    const count = await annotateReleases(await releases, token);
    if (count) console.info(`Added ${count} verified release annotations.`);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    console.error('X99 observability collection did not complete.');
    process.exitCode = 1;
  }
}
