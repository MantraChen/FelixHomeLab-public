import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSegments, percent, rate } from '../public/charts.mjs';

test('charts place points by their timestamp and leave nulls and collection gaps disconnected', () => {
  const window = { start: 0, end: 600000, bucketMs: 60000 };
  const segments = buildSegments([
    { time: 0, cpu: 0 }, { time: 60000, cpu: 20 }, { time: 120000, cpu: null },
    { time: 180000, cpu: 40 }, { time: 480000, cpu: 80 }, { time: 540000, cpu: 100 },
    { time: 660000, cpu: 50 },
  ], 'cpu', window, 100);
  assert.deepEqual(segments.map(s => s.length), [2, 1, 2]);
  assert.equal(segments[0][0][0], 44);
  assert.ok(Math.abs(segments[0][1][0] - 86.4) < .001);
  assert.equal(segments[2][1][1], 12);
});

test('missing measurements stay unavailable while valid zero remains visible', () => {
  assert.equal(percent(null), '—'); assert.equal(rate(undefined), '—');
  assert.equal(percent(0), '0.0%'); assert.equal(rate(0), '0.0 KiB/s');
  assert.equal(rate(1048576), '1.00 MiB/s');
});
