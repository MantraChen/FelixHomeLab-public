import { createInterface } from 'node:readline';
import config from '../infra/external-monitor/x99-public.json' with { type: 'json' };

const reachability = ['exambia-home', 'blog-home', 'homelab-status'];

function reachabilityState(target) {
  if (target?.state === 'operational') return 'operational';
  const families = Array.isArray(target?.families) ? target.families.filter(family => family?.applicable) : [];
  if (target?.state === 'down' && families.length && families.every(family =>
    family.state === 'down' && Array.isArray(family.checks) &&
    family.checks.length && family.checks.every(check => check?.state === 'down'))) return 'down';
  return 'unknown';
}

export const initialOutageState = { previousSlot: -1, consecutiveFailures: 0, open: false };

export function advanceOutage(state, report) {
  const { run, checkedAt } = report ?? {};
  if (report?.observerId !== config.observerId || run?.observerId !== config.observerId ||
      report.fresh !== true || !Number.isSafeInteger(checkedAt) || !Number.isSafeInteger(run.slot) ||
      run.slot !== Math.floor(checkedAt / config.intervalMs) * config.intervalMs || run.slot <= state.previousSlot ||
      !Array.isArray(run.targets) || run.targets.some(target => typeof target?.id !== 'string')) return null;

  const targets = new Map(run.targets.map(target => [target.id, target]));
  if (targets.size !== run.targets.length || reachability.some(id => !targets.has(id))) return null;
  const states = reachability.map(id => reachabilityState(targets.get(id)));
  const previousFailures = run.slot - state.previousSlot === config.intervalMs ? state.consecutiveFailures : 0;
  const consecutiveFailures = states.every(state => state === 'down') ? Math.min(2, previousFailures + 1) : 0;

  let open = state.open;
  let event = null;
  if (!open && consecutiveFailures === 2) {
    open = true;
    event = 'public-ingress-unreachable';
  } else if (open && states.every(state => state === 'operational')) {
    open = false;
    event = 'public-ingress-recovered';
  }
  return {
    state: { previousSlot: run.slot, consecutiveFailures, open },
    event: event ? { observer: config.observerId, event, checkedAt } : null,
  };
}

export function outageTracker() {
  let state = initialOutageState;
  return report => {
    const update = advanceOutage(state, report);
    if (!update) return null;
    state = update.state;
    return update.event;
  };
}

if (import.meta.main) {
  const track = outageTracker();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let report;
    try { report = JSON.parse(line); } catch { continue; }
    const event = track(report);
    if (event) console.log(JSON.stringify(event));
  }
}
