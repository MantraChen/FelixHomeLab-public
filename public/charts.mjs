const NS = 'http://www.w3.org/2000/svg';
const frame = { left: 44, right: 468, top: 12, bottom: 166 };
export const percent = value => Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
export const rate = value => !Number.isFinite(value) ? '—' : value >= 1048576 ? `${(value / 1048576).toFixed(2)} MiB/s` : `${(value / 1024).toFixed(1)} KiB/s`;

export function buildSegments(points, key, window, ceiling) {
  const segments = [];
  let current = [], previous = null;
  for (const point of points) {
    const value = point[key];
    if (!Number.isFinite(value) || !Number.isFinite(point.time) || point.time > window.end) {
      if (current.length) segments.push(current);
      current = []; previous = null; continue;
    }
    if (previous !== null && point.time - previous > window.bucketMs * 2.5) {
      if (current.length) segments.push(current);
      current = [];
    }
    const x = frame.left + Math.max(0, Math.min(1, (point.time - window.start) / (window.end - window.start))) * (frame.right - frame.left);
    const y = frame.bottom - Math.max(0, Math.min(1, value / ceiling)) * (frame.bottom - frame.top);
    current.push([x, y]); previous = point.time;
  }
  if (current.length) segments.push(current);
  return segments;
}

function svgNode(name, attrs = {}, content) {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

function areaGradient(id, series) {
  const gradient = svgNode('linearGradient', {
    id, x1: 0, x2: 0, y1: 0, y2: '100%',
    class: 'chart-gradient' + (series === 'tx' ? ' sent' : ''),
  });
  gradient.append(
    svgNode('stop', { offset: '0%', 'stop-opacity': .2 }),
    svgNode('stop', { offset: '100%', 'stop-opacity': 0 }),
  );
  return gradient;
}

const clock = time => new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const stamp = time => new Date(time).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const axisRate = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)}M` : n >= 1024 ? `${(n / 1024).toFixed(0)}K` : `${Math.round(n)}`;

export function renderChart(mount, points, window, keys, title) {
  const keepFocus = mount.contains(document.activeElement);
  const network = keys.length === 2;
  const valid = points.filter(p => keys.some(key => Number.isFinite(p[key])) && p.time <= window.end);
  const maximum = network ? Math.max(1024, ...valid.flatMap(p => keys.map(key => Number.isFinite(p[key]) ? p[key] : 0))) * 1.1 : 100;
  const svg = svgNode('svg', { viewBox: '0 0 480 195', role: 'img', tabindex: '0', 'aria-label': title + '历史趋势，左右方向键查看采样' });
  for (const ratio of [0, .5, 1]) {
    const y = frame.bottom - ratio * (frame.bottom - frame.top);
    svg.append(svgNode('line', { x1: frame.left, x2: frame.right, y1: y, y2: y, class: 'chart-grid' }));
    svg.append(svgNode('text', { x: 35, y: y + 3, 'text-anchor': 'end', class: 'chart-axis' }, network ? axisRate(maximum * ratio) : String(100 * ratio)));
  }
  for (const [ratio, anchor] of [[0, 'start'], [.5, 'middle'], [1, 'end']]) {
    const time = window.start + ratio * (window.end - window.start);
    svg.append(svgNode('text', { x: frame.left + ratio * (frame.right - frame.left), y: 188, 'text-anchor': anchor, class: 'chart-axis' }, window.range === '7d' ? stamp(time).split(' ')[0] : clock(time)));
  }
  const defs = svgNode('defs');
  const areas = svgNode('g', { 'aria-hidden': 'true' });
  const lines = svgNode('g', { 'aria-hidden': 'true' });
  svg.append(defs, areas, lines);
  for (const key of keys) {
    const gradientId = `${mount.id}-${key}-area`;
    const seriesClass = key === 'tx' ? ' sent' : '';
    defs.append(areaGradient(gradientId, key));
    for (const segment of buildSegments(points, key, window, maximum)) {
      if (segment.length === 1) {
        lines.append(svgNode('circle', { cx: segment[0][0], cy: segment[0][1], r: 2, class: 'chart-point' + seriesClass }));
      } else {
        const coordinates = segment.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
        const area = `${segment[0][0].toFixed(2)},${frame.bottom} ${coordinates} ${segment.at(-1)[0].toFixed(2)},${frame.bottom}`;
        areas.append(svgNode('polygon', { points: area, fill: `url(#${gradientId})` }));
        lines.append(svgNode('polyline', { points: coordinates, class: 'chart-line' + seriesClass }));
      }
    }
  }
  const cursor = svgNode('line', { y1: frame.top, y2: frame.bottom, class: 'chart-cursor', visibility: 'hidden' });
  svg.append(cursor);
  const readout = document.createElement('div'); readout.className = 'chart-readout';
  const timeLabel = document.createElement('span'), valueLabel = document.createElement('span');
  readout.append(timeLabel, valueLabel);
  mount.replaceChildren(svg, readout);
  let selected = valid.length - 1;
  function show(index, active = true) {
    if (!valid.length) return;
    selected = Math.max(0, Math.min(valid.length - 1, index));
    const point = valid[selected];
    timeLabel.textContent = stamp(point.time);
    valueLabel.textContent = network ? `↓ ${rate(point.rx)}  ↑ ${rate(point.tx)}` : percent(point[keys[0]]);
    const x = frame.left + Math.max(0, (point.time - window.start) / (window.end - window.start)) * (frame.right - frame.left);
    cursor.setAttribute('x1', x); cursor.setAttribute('x2', x); cursor.setAttribute('visibility', active ? 'visible' : 'hidden');
  }
  if (valid.length) show(selected, false);
  else {
    const empty = document.createElement('p'); empty.className = 'chart-empty'; empty.textContent = '此时段暂无采样'; mount.append(empty);
    timeLabel.textContent = '等待历史数据';
  }
  svg.addEventListener('pointermove', event => {
    if (!valid.length) return;
    const bounds = svg.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width * 480;
    const time = window.start + (x - frame.left) / (frame.right - frame.left) * (window.end - window.start);
    const index = valid.reduce((best, point, i) => Math.abs(point.time - time) < Math.abs(valid[best].time - time) ? i : best, 0);
    show(index);
  });
  svg.addEventListener('pointerleave', () => show(valid.length - 1, false));
  svg.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    show(event.key === 'Home' ? 0 : event.key === 'End' ? valid.length - 1 : selected + (event.key === 'ArrowLeft' ? -1 : 1));
  });
  if (keepFocus) svg.focus({ preventScroll: true });
}
