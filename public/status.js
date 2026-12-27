const element = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const refreshMs = 15000;
const serviceStates = { up: '正常', down: '异常', unknown: '未确认' };
const stateOf = value => ['up', 'down'].includes(value) ? value : 'unknown';

function serviceRow(service) {
  const row = document.createElement('article'); row.className = 'service-row';
  const name = document.createElement('div'); name.className = 'service-name';
  const title = document.createElement('h3'); title.textContent = service.name;
  const response = document.createElement('p');
  const latency = service.responseMs;
  if (Number.isFinite(latency) && latency >= 0) {
    const value = document.createElement('span');
    value.textContent = `${latency.toFixed(0)} ms`;
    value.className = latency > 2000 ? 'latency-slow' : latency >= 500 ? 'latency-elevated' : 'latency-normal';
    response.append('最近响应 ', value);
  } else {
    response.textContent = '暂无响应时间';
  }
  name.append(title, response); row.append(name);
  const bars = document.createElement('div'); bars.className = 'bars';
  const history = (service.history || []).map(stateOf);
  const counts = { up: 0, down: 0, unknown: 0 };
  for (const state of history) {
    counts[state]++;
    const bar = document.createElement('span'); bar.className = state;
    bar.title = serviceStates[state]; bars.append(bar);
  }
  bars.setAttribute('role', 'img');
  bars.setAttribute('aria-label', history.length
    ? `最近 ${history.length} 次检查，左旧右新：${counts.up} 次正常，${counts.down} 次异常，${counts.unknown} 次未确认`
    : '暂无检查记录');
  row.append(bars);
  const status = stateOf(service.status);
  const state = document.createElement('span'); state.className = 'service-state ' + status;
  state.textContent = serviceStates[status]; row.append(state);
  const uptime = document.createElement('small'); uptime.textContent = Number.isFinite(service.uptime24h) ? `${(service.uptime24h * 100).toFixed(2)}%` : '暂无可用率'; row.append(uptime);
  return row;
}
function unavailable(message) {
  const p = document.createElement('p'); p.className = 'placeholder'; p.textContent = message;
  element('services').replaceChildren(p);
}

function showNotices(id, notices) {
  const nodes = notices.map(notice => {
    const row = document.createElement('article');
    row.className = 'status-notice';
    const heading = document.createElement('h3');
    heading.textContent = notice.title;
    const description = document.createElement('p');
    description.textContent = notice.description;
    row.append(heading, description);
    return row;
  });
  element(id).replaceChildren(...nodes);
}

function updateNotices(data) {
  const incidents = data?.incident ? [data.incident] : [];
  const maintenance = data?.maintenance || [];
  const hasNotices = Boolean(incidents.length || maintenance.length);
  element('notice-grid').hidden = !hasNotices;
  element('incident-panel').hidden = !incidents.length;
  element('maintenance-panel').hidden = !maintenance.length;
  const summary = element('notice-summary');
  summary.hidden = hasNotices;
  summary.classList.toggle('empty', Boolean(data));
  summary.textContent = data ? '当前无故障或计划维护公告。' : '暂时无法读取故障与维护公告。';
  showNotices('incidents', incidents);
  showNotices('maintenance', maintenance);
}

function updateSummary(state, title, detail, updatedAt) {
  element('summary').dataset.state = state;
  element('connection').textContent = title;
  element('summary-detail').textContent = detail;
  const updated = element('last-updated');
  if (updatedAt) {
    const date = new Date(updatedAt);
    updated.dateTime = date.toISOString();
    updated.title = date.toLocaleString('zh-CN');
    updated.textContent = clock.format(date);
    updated.removeAttribute('aria-label');
  } else {
    updated.removeAttribute('datetime');
    updated.removeAttribute('title');
    updated.setAttribute('aria-label', '暂无更新');
    updated.textContent = '—';
  }
}

async function refresh() {
  try {
    const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error('Unavailable');
    const data = await response.json();
    if (data.serviceError || !Number.isFinite(data.servicesUpdatedAt) || Date.now() - data.servicesUpdatedAt >= 60000) throw Error('Stale data');
    const down = data.services.filter(service => service.status === 'down').length;
    const unknown = !data.services.length || data.services.some(service => stateOf(service.status) === 'unknown');
    const updatedAt = data.servicesUpdatedAt;
    if (down) {
      updateSummary('down', `${down} 项服务异常`, '受影响的服务见下方列表。', updatedAt);
    } else if (unknown) {
      updateSummary('unknown', '服务状态待确认', '部分公开服务尚无可确认的检查结果。', updatedAt);
    } else {
      updateSummary('up', '所有系统运行正常', '所有公开服务的最近一次检查均已通过。', updatedAt);
    }
    if (data.services.length) element('services').replaceChildren(...data.services.map(serviceRow));
    else unavailable('暂无公开服务。');
    updateNotices(data);
  } catch {
    updateSummary('unknown', '监控数据暂不可用', '正在重新获取最新检查结果。');
    unavailable('暂时无法取得服务状态，正在重新连接。');
    updateNotices(null);
  }
}

refresh();
setInterval(refresh, refreshMs);
