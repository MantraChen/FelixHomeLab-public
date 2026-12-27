import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import config from '../infra/external-monitor/x99-public.json' with { type: 'json' };
import { advanceOutage, initialOutageState } from './external-outage-events.mjs';
import { notifyOps } from './notify-ops.mjs';

const run = promisify(execFile);
const configPath = fileURLToPath(new URL('../infra/external-monitor/x99-public.json', import.meta.url));

export function createObserverStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS outage (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      previousSlot INTEGER NOT NULL,
      consecutiveFailures INTEGER NOT NULL,
      open INTEGER NOT NULL CHECK (open IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pending_alerts (
      slot INTEGER PRIMARY KEY,
      result TEXT NOT NULL CHECK (result IN ('failed', 'recovered')),
      checkedAt INTEGER NOT NULL
    ) STRICT;
  `);
  return db;
}

function recordFreshSample(db, report, sendAlerts) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT previousSlot, consecutiveFailures, open FROM outage WHERE id = 1').get();
    const update = advanceOutage(previous ?? initialOutageState, report);
    if (update) {
      const { previousSlot, consecutiveFailures, open } = update.state;
      db.prepare('INSERT OR REPLACE INTO outage VALUES (1, ?, ?, ?)').run(previousSlot, consecutiveFailures, Number(open));
      if (update.event && sendAlerts) {
        const result = open ? 'failed' : 'recovered';
        db.prepare('INSERT INTO pending_alerts VALUES (?, ?, ?)').run(previousSlot, result, update.event.checkedAt);
      }
    }
    db.exec('COMMIT');
    return update;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function processSample(db, report, { heartbeat, alert, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(report?.checkedAt) || report.checkedAt > now ||
      now - report.checkedAt >= config.intervalMs) {
    throw new Error('A current observation is required.');
  }
  const update = recordFreshSample(db, report, Boolean(alert));
  if (!update) throw new Error('No new valid observation slot.');

  const pending = alert && db.prepare('SELECT slot, result, checkedAt FROM pending_alerts ORDER BY slot LIMIT 1').get();
  // An unhealthy X99 still proves the observer is alive. A notification failure
  // should not make the independent watchdog mistake that for missing samples.
  const results = await Promise.allSettled([
    heartbeat?.(),
    pending && alert({ service: 'X99', event: 'ingress', result: pending.result, checkedAt: pending.checkedAt })
      .then(() => db.prepare('DELETE FROM pending_alerts WHERE slot = ?').run(pending.slot)),
  ]);
  return {
    event: update.event,
    watchdogFailed: results[0].status === 'rejected',
    alertFailed: results[1].status === 'rejected',
  };
}

export async function sendHeartbeat(file, request = fetch) {
  const target = new URL((await readFile(file, 'utf8')).trim());
  if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
      target.pathname === '/') throw new Error('Invalid HTTPS heartbeat URL.');
  const response = await request(target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (response.status !== 200 || (await response.text()).trim() !== 'OK') {
    throw new Error('Watchdog did not acknowledge heartbeat.');
  }
}

async function collectSample(cli, stateDir) {
  const { stdout } = await run(process.execPath, [
    cli, '--config', configPath, '--state', join(stateDir, 'history.sqlite'), '--mode', 'once',
  ], { timeout: 45000, maxBuffer: 1024 * 1024 }).catch(error => {
    if (error.code === 1) return { stdout: error.stdout };
    throw error;
  });
  return JSON.parse(stdout);
}

if (import.meta.main) {
  let db;
  try {
    const cli = process.argv[2];
    const stateDir = process.env.STATE_DIRECTORY;
    const feishu = process.env.X99_OBSERVER_FEISHU_FILE;
    const watchdog = process.env.X99_OBSERVER_WATCHDOG_FILE;
    if (process.argv.length !== 3 || !cli || !stateDir || !isAbsolute(cli) || !isAbsolute(stateDir) ||
        [feishu, watchdog].some(file => file && !isAbsolute(file))) throw new Error('Observer paths must be absolute.');
    const report = await collectSample(cli, stateDir);
    db = createObserverStore(join(stateDir, 'alerts.sqlite'));
    const result = await processSample(db, report, {
      heartbeat: watchdog ? () => sendHeartbeat(watchdog) : undefined,
      alert: feishu ? alert => notifyOps(alert, { configFile: feishu }) : undefined,
    });
    console.log(JSON.stringify({ observer: config.observerId, sampleAt: report.checkedAt, ...result }));
    if (result.watchdogFailed || result.alertFailed) process.exitCode = 1;
  } catch {
    console.error('X99 observer did not finish processing a fresh observation.');
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
