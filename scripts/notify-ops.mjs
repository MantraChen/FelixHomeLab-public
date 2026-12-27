import { createHmac } from 'node:crypto';
import { constants, open, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const serviceNames = new Set(['Blog', 'EXAMBIA', 'EXAOS', 'HomeLab', 'TeamSpeak', 'Kuma', 'Portainer', '1Panel', 'X99']);
const events = {
  ingress: ['公开入口异常', '外部观察节点无法访问 X99 的三个公开入口', '三个公开入口均已恢复访问'],
  endpoint: ['服务探测异常', '服务检查持续失败或超时', '服务探测已恢复'],
  product: ['产品状态异常', '产品组件状态探测持续失败', '产品组件状态已恢复'],
  sync: ['漏洞公告同步异常', '公告同步未达到更新要求', '公告同步状态已恢复'],
  monitoring: ['站点监控异常', '无法读取已配置的站点探测结果', '已恢复读取站点探测结果'],
  certificate: ['证书临近到期', '站点证书有效期不足 14 天', '站点证书有效期已恢复'],
  'backup-window': ['计划备份缺失', '未找到本轮已校验的生产备份，请确认定时任务', '已找到本轮生产备份'],
  offsite: ['Windows 异机备份收件逾期', '到期前未收到与正式归档相符的异机收件回执', 'Windows 已确认收到异机备份'],
  docker: ['Docker 引擎异常', '当前无法读取 Docker 容器状态', '已恢复读取容器状态'],
  container: ['关键容器异常', '关键容器持续未运行、健康检查失败或反复重启', '关键容器已恢复运行'],
  cpu: ['CPU 持续高负载', '主机 CPU 持续超过告警阈值', 'CPU 已回到正常范围'],
  memory: ['可用内存不足', '主机可用内存持续偏低', '可用内存已恢复'],
  disk: ['根分区空间不足', '根分区可用空间持续偏低', '根分区可用空间已恢复'],
  release: ['发布验收', '本次发布未通过验收'],
  backup: ['备份校验', '新的备份恢复点未通过校验'],
  restore: ['恢复验证', '恢复流程尚未通过验证'],
};
const formatTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23',
});

const clockOptions = { timeZone: 'Asia/Shanghai' };
const formatClock = new Intl.DateTimeFormat('zh-CN', {
  ...clockOptions, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const formatDay = new Intl.DateTimeFormat('zh-CN', {
  ...clockOptions, month: '2-digit', day: '2-digit',
});
const defaultPortal = 'https://homelab.example.com/';
const defaultMonitorHost = 'monitor.homelab.example.com';
const defaultRunbookSite = 'https://heartbeat-relay.example.workers.dev/runbooks/';
const hostDashboard = 'd/x99-host/x99-host';
const serviceDashboard = 'd/x99-services/x99-services';
const hostPanels = { cpu: 1, memory: 2, disk: 3 };
const servicePanels = {
  ingress: 1, endpoint: 1, product: 1, sync: 1, certificate: 1, monitoring: 5,
  docker: 2, container: 2, 'backup-window': 3, offsite: 3, backup: 3, restore: 3, release: 4,
};
const halfHour = 30 * 60 * 1000;
const runbooks = { disk: 'disk-space', container: 'container-health', offsite: 'windows-backup' };

function portalUrl() {
  const configured = process.env.HOMELAB_PORTAL_URL?.trim();
  if (!configured) return defaultPortal;
  try {
    const url = new URL(configured);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : defaultPortal;
  } catch {
    return defaultPortal;
  }
}

function runbookBaseUrl(configured) {
  const raw = (configured ?? process.env.RUNBOOK_BASE_URL ?? '').trim();
  if (!raw) return defaultRunbookSite;
  try {
    const url = new URL(raw.endsWith('/') ? raw : raw + '/');
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      ? url.href : defaultRunbookSite;
  } catch {
    return defaultRunbookSite;
  }
}

export function alertDetailsUrl(configured, event, observedAt) {
  const portal = portalUrl();
  const monitorHost = process.env.HOMELAB_MONITOR_HOST?.trim() || defaultMonitorHost;
  const hostPanel = Object.hasOwn(hostPanels, event) ? hostPanels[event] : null;
  if (!hostPanel && !Object.hasOwn(servicePanels, event)) return portal;
  let origin;
  try {
    origin = new URL(configured);
    const monitor = origin.hostname === monitorHost && origin.port === '' &&
      ['/', '/grafana/'].includes(origin.pathname);
    const tailnet = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(origin.hostname) &&
      ['', '8443'].includes(origin.port) && origin.pathname === '/';
    if (origin.protocol !== 'https:' || !(monitor || tailnet) || origin.username || origin.password ||
        origin.search || origin.hash) return portal;
    if (monitor) origin.pathname = '/grafana/';
  } catch {
    return portal;
  }
  const target = new URL(hostPanel ? hostDashboard : serviceDashboard, origin);
  target.search = new URLSearchParams({
    viewPanel: String(hostPanel || servicePanels[event]),
    from: String(Math.max(0, observedAt - halfHour)),
    to: String(observedAt + halfHour),
  }).toString();
  return target.href;
}
const reminders = new Set(['certificate', 'offsite', 'backup-window']);
const categories = {
  ingress: '外部观察 · 公开入口',
  container: 'Docker 守护进程 · 容器健康监控',
  docker: 'Docker 守护进程 · 引擎可用性',
  cpu: '主机监控 · CPU',
  memory: '主机监控 · 内存',
  disk: '主机监控 · 磁盘',
  endpoint: '站点监控 · 服务可用性',
  product: '站点监控 · 产品状态',
  sync: '站点监控 · 漏洞公告',
  monitoring: '站点监控 · Kuma',
  certificate: '站点监控 · TLS 证书',
  backup: '数据保护 · 生产备份',
  'backup-window': '数据保护 · 定时备份',
  offsite: '数据保护 · Windows 收件',
  restore: '数据保护 · 恢复验证',
  release: '发布管理 · 健康验收',
};

export const dockerAlertTargets = Object.freeze({
  'felix-portal-portal-1': 'portal',
  'felix-kuma-kuma-1': 'kuma',
  'felix-teamspeak-teamspeak-1': 'teamspeak',
  'felix-portainer-portainer-1': 'portainer',
  'blog-app': 'blog',
  'exaos-authority-1': 'authority',
  'exaos-policy-1': 'policy',
  'exambia-v6-exambia-api-1': 'api',
  'exambia-v6-exambia-beta-1': 'beta',
  'exambia-v6-exambia-bot-1': 'bot',
  'exambia-v6-exambia-postgres-1': 'postgres',
  'exambia-v6-exambia-redis-1': 'redis',
  'exambia-v6-exambia-stable-1': 'stable',
});
const targetLabels = new Set([...Object.values(dockerAlertTargets), 'openresty']);
const statusLabels = {
  missing: '未找到容器',
  exited: 'Exited',
  dead: '容器停止响应',
  restarting: '正在重启',
  paused: '容器已暂停',
  created: '容器尚未启动',
  unhealthy: '健康检查失败',
  'restart-loop': '检测到频繁重启',
  stopped: '容器未运行',
};
const plain = content => ({ tag: 'plain_text', content });
const markdown = (content, text_size = 'normal') => ({ tag: 'markdown', content, text_size });
const dim = content => "<font color='grey'>" + content + "</font>";

function row(left, right, leftWeight, rightWeight) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      { tag: 'column', width: 'weighted', weight: leftWeight, elements: left },
      { tag: 'column', width: 'weighted', weight: rightWeight, elements: right },
    ],
  };
}

function dockerDetails(evidence, recovered) {
  if (!targetLabels.has(evidence?.target) || !Object.hasOwn(statusLabels, evidence.status)) return null;
  const tick = String.fromCharCode(96);
  const target = tick + evidence.target + tick;
  if (recovered) return { target, status: '容器运行及健康监控已恢复。' };

  let status = statusLabels[evidence.status];
  if (evidence.status === 'exited' && Number.isInteger(evidence.exitCode) &&
      evidence.exitCode >= 0 && evidence.exitCode <= 255) {
    status += ' (' + evidence.exitCode + ')';
  }
  if (Number.isSafeInteger(evidence.restarts) && evidence.restarts > 0) {
    status += ' · 5 分钟内重启 ' + evidence.restarts + ' 次';
  }
  return { target, status };
}

function renderCard({ service, event, result, evidence }, now, detailsURL, runbookURL) {
  const [label, failure, recovery] = events[event];
  const recovered = result === 'recovered';
  const container = event === 'container';
  let title = container ? '关键容器运行异常' : label;
  let status = container ? '严重故障' : '故障';
  let accent = 'red';
  if (recovered) {
    title = recovery || label + '通过';
    status = '已恢复';
    accent = 'green';
  } else if (reminders.has(event)) {
    status = '待处理';
    accent = 'orange';
  } else if (!recovery) {
    title += '失败';
  }

  const details = container ? dockerDetails(evidence, recovered) : null;
  const target = details?.target || service;
  const detail = details?.status || (recovered ? '恢复检查已通过。' : failure);
  const context = 'X99 / ' + service + ' · ' + formatDay.format(now) + ' ' +
    formatClock.format(now) + ' 北京时间';
  const links = ['[查看详情 ↗](' + detailsURL + ')'];
  if (runbookURL) links.push('[处理步骤 ↗](' + runbookURL + ')');
  return {
    schema: '2.0',
    config: { summary: { content: '[X99 运维] ' + status + ' · ' + service + ' · ' + title } },
    header: {
      template: accent,
      title: plain(title),
      subtitle: plain(categories[event]),
      text_tag_list: [{ tag: 'text_tag', text: plain(status), color: accent }],
      padding: '12px 14px 10px 14px',
    },
    body: {
      direction: 'vertical',
      padding: '12px 14px 10px 14px',
      vertical_spacing: '8px',
      elements: [
        row(
          [markdown(dim(details ? '目标容器' : '关联服务'), 'notation'), markdown(target)],
          [markdown(dim('当前状态'), 'notation'), markdown(detail)],
          2, 3,
        ),
        { tag: 'hr' },
        row(
          [markdown(dim(context), 'notation')],
          [{ ...markdown(links.join(' · '), 'notation'), text_align: 'right' }],
          4, runbookURL ? 3 : 2,
        ),
      ],
    },
  };
}

async function readCredentials(file) {
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 4096 || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error();
      const { webhook, signingSecret } = JSON.parse(await handle.readFile('utf8'));
      const url = new URL(webhook);
      if (url.origin !== 'https://open.feishu.cn' || url.username || url.password || url.search || url.hash ||
          !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{20,128}$/.test(url.pathname) ||
          typeof signingSecret !== 'string' || !/^[\x21-\x7e]{8,256}$/.test(signingSecret)) throw new Error();
      return { url, signingSecret };
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error('Feishu alert configuration is unavailable or invalid.');
  }
}

export async function notifyOps({ service, event, result, evidence, checkedAt }, {
  configFile = process.env.FELIX_FEISHU_ALERT_CONFIG,
  grafanaURL = process.env.X99_GRAFANA_URL,
  runbookBaseURL = process.env.RUNBOOK_BASE_URL,
  request = fetch,
  now = Date.now(),
} = {}) {
  if (!serviceNames.has(service) || !Object.hasOwn(events, event) || !['failed', 'recovered'].includes(result)) {
    throw new Error('Set a listed service, operation and result for the alert.');
  }
  const observedAt = checkedAt ?? now;
  if (!Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > now) throw new Error('Invalid alert time.');
  const configuredGrafana = grafanaURL ?? await readFile('/etc/x99-observability/grafana-url', 'utf8').catch(() => '');
  const detailsURL = alertDetailsUrl(configuredGrafana.trim(), event, observedAt);
  const runbookURL = Object.hasOwn(runbooks, event) ? runbookBaseUrl(runbookBaseURL) + runbooks[event] : null;
  const { url, signingSecret } = await readCredentials(configFile);
  const timestamp = String(Math.floor(now / 1000));
  const sign = createHmac('sha256', `${timestamp}\n${signingSecret}`).digest('base64');
  const [label, failure, recovery] = events[event];
  const recovered = result === 'recovered';
  const text = [
    '[X99 运维] ' + service + ' ' + (recovery ? (recovered ? recovery : label) : label + (recovered ? '通过' : '失败')),
    '时间 ' + formatTime.format(observedAt) + '（北京时间）',
    '影响 ' + (recovered ? (recovery || '最近一次验证已通过') : failure),
    '运维详情 ' + detailsURL,
    ...(runbookURL ? ['处理步骤 ' + runbookURL] : []),
  ].join('\n');
  const send = async message => {
    const response = await request(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timestamp, sign, ...message }),
    });
    if (!response.ok && response.status !== 400) throw new Error();
    const { code } = await response.json();
    return { accepted: response.ok && code === 0, invalidPayload: code === 9499 };
  };

  try {
    const card = renderCard({ service, event, result, evidence }, observedAt, detailsURL, runbookURL);
    let delivery = await send({ msg_type: 'interactive', card });
    if (delivery.invalidPayload) delivery = await send({ msg_type: 'text', content: { text } });
    if (!delivery.accepted) throw new Error();
  } catch {
    throw new Error('Feishu did not confirm alert delivery.');
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      service: { type: 'string' }, event: { type: 'string' }, result: { type: 'string' },
    } });
    await notifyOps(values);
    console.log('Feishu alert delivery confirmed.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
