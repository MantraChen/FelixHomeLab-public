import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const monitors = new Map([
  ['TeamSpeak 3（本机服务）', ['endpoint:TeamSpeak', 'certificate:TeamSpeak']],
  ['HomeLab 门户与指标', ['endpoint:HomeLab', 'certificate:HomeLab']],
  ['EXAMBIA 网站', ['endpoint:EXAMBIA', 'certificate:EXAMBIA']],
  ['Blog 站点', ['endpoint:Blog', 'certificate:Blog']],
  ['EXAOS 新域', ['endpoint:EXAOS', 'certificate:EXAOS']],
  ['EXAMBIA 服务状态', ['product:EXAMBIA', 'certificate:EXAMBIA']],
  ['Blog 漏洞同步', ['sync:Blog', 'certificate:Blog']],
]);
export const kumaKeys = [...new Set([...monitors.values()].flat())];
const hour = 60 * 60_000;
const minute = 60_000;
const digest = /^[a-f0-9]{64}$/i;

export function classifyHeartbeat(row, now) {
  const timestamp = Date.parse(row.time?.replace(' ', 'T') + 'Z');
  const maximumAge = Math.max(Number(row.interval) * 3 * 1000, 180_000);
  if (!Number.isFinite(timestamp) || now - timestamp > maximumAge || timestamp - now > minute) return true;
  if (row.status === 0) return true;
  if (row.status === 1) return false;
  return null;
}

function expiry(info) {
  if (!info) return null;
  try {
    const value = JSON.parse(info);
    const date = Date.parse(value.certInfo?.validTo);
    return Number.isFinite(date) ? date : null;
  } catch {
    return null;
  }
}

export function sampleKuma(path, now) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA busy_timeout=1000');
    const items = database.prepare(
      'SELECT m.name, m.interval, h.status, h.time, t.info_json ' +
      'FROM monitor m LEFT JOIN heartbeat h ON h.id=(' +
      'SELECT id FROM heartbeat WHERE monitor_id=m.id ORDER BY id DESC LIMIT 1) ' +
      'LEFT JOIN monitor_tls_info t ON t.monitor_id=m.id WHERE m.active=1',
    ).all();
    const samples = { 'monitoring:Kuma': false };
    for (const item of items) {
      const keys = monitors.get(item.name);
      if (!keys) continue;
      const [heartbeat, certificate] = keys;
      samples[heartbeat] = classifyHeartbeat(item, now);
      const expires = expiry(item.info_json);
      if (expires !== null && item.time && Date.parse(item.time.replace(' ', 'T') + 'Z') > now - 12 * hour) {
        const soon = expires <= now + 14 * 24 * hour;
        samples[certificate] = samples[certificate] === true || soon;
      }
    }
    return samples;
  } finally {
    database.close();
  }
}

function archiveTime(stamp) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  if (!match) return NaN;
  const [, year, month, day, hours, minutes, seconds] = match.map(Number);
  return Date.UTC(year, month - 1, day, hours, minutes, seconds);
}

export function latestDueWindow(now) {
  const local = new Date(now + 8 * hour);
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 2, 17) - 8 * hour;
  if (now < start + 70 * minute) start -= 24 * hour;
  return { start, end: start + 45 * minute };
}

export async function sampleOffsite(directory, now) {
  const { start, end } = latestDueWindow(now);
  const filenames = await readdir(directory);
  const stamps = filenames.filter(name => name.endsWith('.verification.json'))
    .map(name => name.slice(0, -'.verification.json'.length))
    .filter(stamp => archiveTime(stamp) >= start && archiveTime(stamp) <= end)
    .sort().reverse();
  for (const stamp of stamps) {
    try {
      const summary = JSON.parse(await readFile(join(directory, stamp + '.verification.json'), 'utf8'));
      if (!summary.production || !digest.test(summary.archive_sha256) ||
          !Number.isSafeInteger(summary.archive_bytes) || summary.archive_bytes < 1) continue;
      const archive = await stat(join(directory, stamp + '.tar.gz.gpg'));
      if (!archive.isFile() || archive.size !== summary.archive_bytes) continue;
      const marker = await readFile(join(directory, stamp + '.mirrored'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return {
        'backup-window:HomeLab': false,
        'offsite:HomeLab': marker.trim().toLowerCase() !== summary.archive_sha256.toLowerCase(),
      };
    } catch (error) {
      if (!['ENOENT', 'EISDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    }
  }
  return { 'backup-window:HomeLab': true };
}
