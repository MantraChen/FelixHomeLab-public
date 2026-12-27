import { serveRunbook } from './runbooks.mjs';

const tokenSyntax = /^[A-Za-z0-9_-]{43}$/;
const dateSyntax = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
const encoder = new TextEncoder();
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const halfHour = 30 * 60_000;
const defaultRunbookBase = 'https://heartbeat-relay.example.workers.dev/runbooks';
const defaultMonitorOrigin = 'https://monitor.homelab.example.com';
const plain = content => ({ tag: 'plain_text', content });
const answer = (status, failure) => {
  const headers = { 'Cache-Control': 'no-store' };
  if (failure) headers['X-Heartbeat-Relay-Error'] = failure;
  return new Response(null, { status, headers });
};

class DeliveryError extends Error {}

function authorized(value, token) {
  if (!tokenSyntax.test(token ?? '') || !value?.startsWith('Bearer ')) return false;
  const candidate = value.slice(7);
  if (!tokenSyntax.test(candidate)) return false;
  let different = 0;
  for (let index = 0; index < token.length; index++) {
    different |= candidate.charCodeAt(index) ^ token.charCodeAt(index);
  }
  return different === 0;
}

export function parseHeartbeat(body, now = Date.now()) {
  if (body.length > 300) return null;
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return null;
  }
  if (!event || Object.keys(event).length !== 2 || !['up', 'down'].includes(event.state) ||
      typeof event.at !== 'string' || !dateSyntax.test(event.at)) return null;
  const time = Date.parse(event.at);
  if (!Number.isSafeInteger(time) || time < now - 24 * 3600_000 || time > now + 60_000) return null;
  return { state: event.state, time };
}

function credentials(value) {
  const { webhook, signingSecret } = JSON.parse(value);
  const url = new URL(webhook);
  if (url.origin !== 'https://open.feishu.cn' || url.username || url.password || url.search || url.hash ||
      !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{20,128}$/.test(url.pathname) ||
      typeof signingSecret !== 'string' || !/^[\x21-\x7e]{8,256}$/.test(signingSecret)) throw Error('Invalid Feishu credentials');
  return { url, signingSecret };
}

function safeOrigin(value, fallback) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href.replace(/\/+$/, '');
  } catch {}
  return fallback;
}

function cardFor(event, { runbookBaseUrl, monitorOrigin } = {}) {
  const down = event.state === 'down';
  const title = down ? 'X99 心跳失联' : 'X99 心跳恢复';
  const detail = down ? '外部监测未按时收到心跳，请检查 X99 的供电和网络。' : '外部监测已重新收到 X99 心跳。';
  const color = down ? 'red' : 'green';
  const stamp = clock.format(event.time) + ' 北京时间';
  const runbook = safeOrigin(runbookBaseUrl, defaultRunbookBase) + '/host-offline';
  const link = new URL(safeOrigin(monitorOrigin, defaultMonitorOrigin) + '/grafana/d/x99-host/x99-host');
  link.search = new URLSearchParams({ viewPanel: '6', from: String(event.time - halfHour), to: String(event.time + halfHour) }).toString();
  return {
    title, detail, stamp, link: link.href, runbook,
    card: {
      schema: '2.0',
      config: { summary: { content: title } },
      header: {
        template: color, title: plain(title), subtitle: plain('外部监控 · Healthchecks.io'),
        text_tag_list: [{ tag: 'text_tag', text: plain(down ? '失联' : '已恢复'), color }],
      },
      body: { elements: [
        { tag: 'markdown', content: detail },
        { tag: 'hr' },
        { tag: 'markdown', content: `${stamp} · [查看详情 ↗](${link.href}) · [处理步骤 ↗](${runbook})`, text_size: 'notation' },
      ] },
    },
  };
}

export async function deliverFeishu(event, config, request = fetch, now = Date.now(), options = {}) {
  let destination;
  try {
    destination = credentials(config);
  } catch {
    throw new DeliveryError('invalid-config');
  }
  const { url, signingSecret } = destination;
  const timestamp = String(Math.floor(now / 1000));
  let sign;
  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(timestamp + '\n' + signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new Uint8Array()));
    sign = btoa(String.fromCharCode(...signature));
  } catch {
    throw new DeliveryError('signing-failed');
  }
  const { title, detail, stamp, link, runbook, card } = cardFor(event, options);
  const send = async message => {
    let reply;
    try {
      reply = await request(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(4000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timestamp, sign, ...message }),
      });
    } catch (error) {
      throw new DeliveryError(error?.name === 'TimeoutError' ? 'feishu-timeout' : 'feishu-transport');
    }
    if (reply.status >= 300 && reply.status < 400) throw new DeliveryError('feishu-unexpected-redirect');
    let code;
    try {
      ({ code } = await reply.json());
    } catch {
      throw new DeliveryError(`feishu-http-${reply.status}-unexpected-body`);
    }
    if (reply.ok && code === 0) return true;
    if (code === 9499 && [200, 400].includes(reply.status)) return false;
    const providerCode = Number.isInteger(code) && code > 0 && code <= 999999 ? `-code-${code}` : '';
    throw new DeliveryError(`feishu-http-${reply.status}${providerCode}`);
  };
  if (await send({ msg_type: 'interactive', card })) return;
  if (!await send({ msg_type: 'text', content: { text: [title, detail, stamp, '处理步骤 ' + runbook, link].join('\n') } })) {
    throw new DeliveryError('feishu-invalid-payload');
  }
}

export async function applyHeartbeatTransition(storage, event, deliver) {
  const last = await storage.get('last');
  if (last && event.time <= last.time) return;
  if (event.state !== (last?.state ?? 'up')) await deliver(event);
  await storage.put('last', event);
}

export class HeartbeatRelay {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const event = await request.json();
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        await applyHeartbeatTransition(this.ctx.storage, event, item => deliverFeishu(item, this.env.FELIX_FEISHU_ALERT_CONFIG, fetch, Date.now(), {
          runbookBaseUrl: this.env.RUNBOOK_BASE_URL,
          monitorOrigin: this.env.MONITOR_ORIGIN,
        }));
        return answer(204);
      } catch (error) {
        return answer(502, error instanceof DeliveryError ? error.message : 'relay-internal');
      }
    });
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/runbooks/')) return serveRunbook(request, path, env);
    if (path !== '/heartbeat') return answer(404);
    if (request.method !== 'POST') return answer(405);
    if (!authorized(request.headers.get('Authorization'), env.HEALTHCHECKS_RELAY_TOKEN)) return answer(401);
    const event = parseHeartbeat(await request.text());
    if (!event) return answer(400);
    const relay = env.HEARTBEAT.get(env.HEARTBEAT.idFromName('x99'));
    return relay.fetch('https://relay.internal/event', { method: 'POST', body: JSON.stringify(event) });
  },
};
