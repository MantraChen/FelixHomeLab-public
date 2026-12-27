import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advanceIncidents } from '../scripts/watch-x99-health.mjs';

test('container alerts coalesce and recover only after two good samples', () => {
  const key = 'container:EXAMBIA';
  let result = advanceIncidents({}, { [key]: true }, false);
  assert.equal(result.next, undefined);
  result = advanceIncidents(result.incidents, { [key]: true }, true);
  assert.equal(result.next.result, 'failed');
  result.incidents[key].phase = 'reported';

  for (const sample of [true, false, undefined, false]) {
    result = advanceIncidents(result.incidents, { [key]: sample }, true);
    assert.equal(result.next, undefined);
  }
  result = advanceIncidents(result.incidents, { [key]: false }, true);
  assert.equal(result.next.result, 'recovered');
  result = advanceIncidents(result.incidents, { [key]: true }, true);
  assert.equal(result.next, undefined);
  assert.equal(result.incidents[key].phase, 'reported');
});

test('a scheduling gap resets the sustained resource threshold', () => {
  const key = 'disk:HomeLab';
  let result = advanceIncidents({}, { [key]: true }, false);
  for (let sample = 0; sample < 4; sample++) {
    result = advanceIncidents(result.incidents, { [key]: true }, sample > 0);
    assert.equal(result.next, undefined);
  }
  result = advanceIncidents(result.incidents, { [key]: true }, true);
  assert.equal(result.next.event, 'disk');
  assert.equal(result.next.result, 'failed');
});

test('queued container alerts retain the observed evidence through retries', () => {
  const key = 'container:HomeLab';
  const evidence = { target: 'portal', status: 'exited', exitCode: 137, restarts: 3 };
  let result = advanceIncidents({}, { [key]: true }, false);
  result = advanceIncidents(result.incidents, { [key]: true }, true, { [key]: evidence });
  assert.deepEqual(result.next.evidence, evidence);
  result = advanceIncidents(result.incidents, {}, true);
  assert.deepEqual(result.next.evidence, evidence);
  result.incidents[key].phase = 'reported';
  result = advanceIncidents(result.incidents, { [key]: false }, true);
  result = advanceIncidents(result.incidents, { [key]: false }, true);
  assert.equal(result.next.result, 'recovered');
  assert.deepEqual(result.next.evidence, evidence);
});
