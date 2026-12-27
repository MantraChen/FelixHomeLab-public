import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHistoryReader, ranges } from '../history.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE metrics(time INTEGER PRIMARY KEY,cpu REAL,memory REAL,disk REAL,rx REAL,tx REAL)');
  return db;
}

test('history respects time bounds, averages disk and traffic, and supports four bounded ranges', () => {
  const db = fixture(), now = 6000000000;
  try {
    const insert = db.prepare('INSERT INTO metrics VALUES(?,?,?,?,?,?)');
    insert.run(now - 50000, 10, 20, 30, 100, 200);
    insert.run(now - 10000, 30, 40, 50, 300, 400);
    insert.run(now - 7200000, 90, 90, 90, 900, 900);
    insert.run(now + 10000, 100, 100, 100, 999, 999);
    const read = createHistoryReader(db);
    const hour = read('1h', now);
    assert.equal(hour.points.length, 1);
    assert.equal(hour.points[0].cpu, 20);
    assert.equal(hour.points[0].disk, 40);
    assert.equal(hour.points[0].rx, 200);
    assert.equal(hour.points[0].tx, 300);
    for (const [range, config] of ranges) {
      const result = read(range, now);
      assert.equal(result.window.end - result.window.start, config.duration);
      assert.ok(result.points.length <= config.duration / config.bucket + 1);
    }
    assert.equal(read('6h', now).points.length, 2);
    assert.throws(() => read('all', now), RangeError);
    assert.throws(() => read("1h'; DROP TABLE metrics", now), RangeError);
  } finally { db.close(); }
});

test('history caches briefly but includes new samples after expiry and preserves null gaps', () => {
  const db = fixture(), now = 6000000000;
  try {
    const read = createHistoryReader(db);
    assert.equal(read('1h', now).points.length, 0);
    db.prepare('INSERT INTO metrics VALUES(?,?,?,?,?,?)').run(now, null, 20, 30, null, null);
    assert.equal(read('1h', now + 1000).points.length, 0);
    const result = read('1h', now + 15000);
    assert.equal(result.points.length, 1);
    assert.equal(result.points[0].cpu, null);
    assert.equal(result.points[0].rx, null);
  } finally { db.close(); }
});
