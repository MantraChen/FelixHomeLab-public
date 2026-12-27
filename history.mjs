export const ranges = new Map([
  ['1h', { duration: 3600000, bucket: 60000 }],
  ['6h', { duration: 21600000, bucket: 120000 }],
  ['24h', { duration: 86400000, bucket: 300000 }],
  ['7d', { duration: 604800000, bucket: 1800000 }],
]);

export function createHistoryReader(db) {
  const query = db.prepare(`SELECT CAST(time / ? AS INTEGER) * ? AS time,
    avg(cpu) AS cpu, avg(memory) AS memory, avg(disk) AS disk,
    avg(rx) AS rx, avg(tx) AS tx FROM metrics
    WHERE time >= ? AND time <= ?
    GROUP BY CAST(time / ? AS INTEGER) ORDER BY time`);
  const cache = new Map();
  return (range = '1h', now = Date.now()) => {
    const config = ranges.get(range);
    if (!config) throw new RangeError('Unsupported history range');
    const previous = cache.get(range);
    if (previous && now >= previous.window.end && now - previous.window.end < 15000) return previous;
    const result = {
      window: { range, start: now - config.duration, end: now, bucketMs: config.bucket },
      points: query.all(config.bucket, config.bucket, now - config.duration, now, config.bucket),
    };
    cache.set(range, result);
    return result;
  };
}
