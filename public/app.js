import { percent, rate, renderChart } from './charts.mjs?v=3';

const element = id => document.getElementById(id);
const text = (id, value) => { element(id).textContent = value; };
const voice = document.querySelector('[data-voice-host]')?.textContent?.trim() || 'ts.homelab.example.com';
element('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(voice); text('copy-result', '连接地址已复制'); }
  catch { text('copy-result', `请复制：${voice}`); }
};
const bytes = n => Number.isFinite(n) ? `${(n / 1073741824).toFixed(1)} GiB` : '—';
function badge(id, label, state = '') { text(id, label); element(id).className = 'badge ' + state; }
function metric(id, value, detail) {
  text(id, percent(value)); element(id + '-bar').value = Number.isFinite(value) ? value : 0;
  if (detail) text(id + '-detail', detail);
}
function resources(sample) {
  metric('cpu', sample?.cpu);
  metric('memory', sample?.memory?.percent, sample ? `${bytes(sample.memory.used)} / ${bytes(sample.memory.total)}` : '数据暂不可用');
  metric('disk', sample?.disk?.percent, sample ? `${bytes(sample.disk.used)} / ${bytes(sample.disk.total)}` : '数据暂不可用');
  text('network-rx', rate(sample?.network?.rx)); text('network-tx', rate(sample?.network?.tx));
  text('updated', sample ? '采样于 ' + new Date(sample.time).toLocaleTimeString('zh-CN') : '等待重新连接');
}
const charts = [['cpu', ['cpu'], 'CPU 使用率'], ['memory', ['memory'], '内存使用率'], ['disk', ['disk'], '磁盘使用率'], ['network', ['rx', 'tx'], '网卡吞吐']];
const projects = [
  ['Blog', 'Blog 站点'],
  ['EXAMBIA', 'EXAMBIA 网站'],
  ['EXAOS', 'EXAOS 网站'],
  ['HomeLab', 'HomeLab 门户与指标'],
  ['TeamSpeak', 'TeamSpeak 3（本机服务）'],
];
let range = '1h', activeRequest;
async function refresh() {
  activeRequest?.abort();
  const controller = new AbortController(); activeRequest = controller;
  const requestedRange = range;
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('/api/ops?range=' + requestedRange, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw Error('Unavailable');
    const data = await response.json();
    if (activeRequest !== controller) return;
    const serviceFresh = !data.serviceError && Number.isFinite(data.servicesUpdatedAt) && Date.now() - data.servicesUpdatedAt < 60000;
    const services = serviceFresh ? data.services : [];
    const down = services.filter(s => s.status === 'down').length;
    const unknown = services.filter(s => !['up', 'down'].includes(s.status)).length;
    const label = !services.length ? '服务状态待确认' : down ? `${down} 项服务异常` : unknown ? '部分服务待确认' : `${services.length} 项服务正常`;
    const state = down ? 'down' : !services.length || unknown ? 'unknown' : 'up';
    badge('home-health', label, state);
    const sample = !data.resourceError && data.resources && Date.now() - data.resources.time < 30000 ? data.resources : null;
    resources(sample); badge('connection', sample ? '采集正常' : '资源数据暂不可用', sample ? 'up' : 'unknown');
    renderReleases(data.releases, services);
    for (const [id, keys, title] of charts) renderChart(element('chart-' + id), data.history || [], data.historyWindow, keys, title);
    text('history-note', '每 15 秒刷新。移动到图表上查看数值，或聚焦后使用左右方向键。');
  } catch {
    if (activeRequest !== controller) return;
    badge('home-health', '服务状态待确认', 'unknown');
    badge('connection', '数据连接中断', 'unknown'); resources(null);
    renderReleases({}, []);
    text('history-note', '连接中断。图表保留上次已获取的数据，当前数值待重新确认。');
  } finally {
    clearTimeout(timeout);
    if (activeRequest === controller) element('ranges').setAttribute('aria-busy', 'false');
  }
}
element('ranges').addEventListener('click', event => {
  const button = event.target.closest('button[data-range]');
  if (!button || button.dataset.range === range) return;
  range = button.dataset.range;
  for (const item of element('ranges').querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === button));
  element('ranges').setAttribute('aria-busy', 'true');
  text('history-note', '正在读取所选时段…'); refresh();
});
refresh(); setInterval(refresh, 15000);

function renderReleases(releases, services) {
  const displayDate = value => value ? new Date(value).toLocaleString('zh-CN') : '';
  const cards = projects.map(([name, monitor]) => {
    const entry = releases?.[name];
    const status = services.find(item => item.name === monitor)?.status;
    const state = ['up', 'down'].includes(status) ? status : 'unknown';
    const card = document.createElement('article');
    const header = document.createElement('header');
    header.className = 'release-heading';
    const heading = document.createElement('h3');
    heading.textContent = name;
    const badge = document.createElement('span');
    badge.className = 'badge ' + state;
    badge.textContent = { up: '正常', down: '异常', unknown: '待确认' }[state];
    header.append(heading, badge);
    const details = document.createElement('dl');
    for (const [label, value] of [
      ['版本', entry?.version],
      ['最近发布', displayDate(entry?.deployedAt)],
      ['最近备份', displayDate(entry?.backupAt)],
    ]) {
      const term = document.createElement('dt');
      term.textContent = label;
      const description = document.createElement('dd');
      if (!value) {
        description.className = 'release-empty';
        description.textContent = '—';
        description.setAttribute('aria-label', '未记录');
      } else if (label === '版本') {
        const version = document.createElement('code');
        version.className = 'release-version';
        version.title = value;
        version.setAttribute('aria-label', value);
        version.textContent = /^[\da-f]{7,64}$/i.test(value) ? value.slice(0, 7) : value;
        description.append(version);
      } else {
        description.textContent = value;
      }
      details.append(term, description);
    }
    card.append(header, details);
    return card;
  });
  element('release-status').replaceChildren(...cards);
}
