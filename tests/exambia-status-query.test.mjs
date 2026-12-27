import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { exambiaStatusMonitor } from '../infra/kuma/exambia-status.mjs';

const runtime = process.env.KUMA_QUERY_RUNTIME;
test('Kuma JSONata rejects stale, future, partial and degraded product status', {
  skip: !runtime && 'Set KUMA_QUERY_RUNTIME to a directory containing the pinned JSONata dependency',
}, async () => {
  const require = createRequire(join(resolve(runtime), 'package.json'));
  const jsonata = require('jsonata');
  const lock = createRequire(import.meta.url)('../patches/kuma/package-lock.json');
  assert.equal(require('jsonata/package.json').version, lock.packages['node_modules/jsonata'].version);
  assert.equal(exambiaStatusMonitor.maxredirects, 0);
  const expression = jsonata(exambiaStatusMonitor.jsonPath);
  const status = {
    checkedAt: Date.now(), status: 'operational',
    components: ['server', 'database', 'bot'].map(id => ({ id, state: 'operational' })),
  };
  assert.equal(await expression.evaluate(status), exambiaStatusMonitor.expectedValue);
  const degraded = status.components.map(item => item.id === 'bot' ? { ...item, state: 'degraded' } : item);
  for (const invalid of [
    { checkedAt: status.checkedAt - 91_000 },
    { checkedAt: status.checkedAt + 6_000 },
    { checkedAt: String(status.checkedAt) },
    { components: status.components.slice(1) },
    { components: [status.components[0], ...status.components.slice(0, 2)] },
    { components: degraded },
    { status: 'unknown' },
  ]) {
    assert.equal(await expression.evaluate({ ...status, ...invalid }), 'unavailable');
  }
});
