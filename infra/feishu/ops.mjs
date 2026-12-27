const defaultDomain = 'homelab.example.com';
const states = new Map([['up', '正常'], ['down', '故障'], ['unknown', '未知']]);

function buildUrls(domain) {
  const host = /^[a-z0-9.-]+$/.test(domain ?? '') ? domain : defaultDomain;
  const statusPage = `https://status.${host}/`;
  return {
    statusURL: `https://status.${host}/api/status`,
    statusPage,
    unavailable: `暂时无法获取最新服务状态。${statusPage}`,
    links: [
      `HomeLab 运维门户 https://${host}/`,
      `1Panel https://panel.${host}/`,
      `监控 https://monitor.${host}/`,
      `公开状态页 ${statusPage}`,
    ].join('\n'),
  };
}

export function readSettings(env) {
  const appId = env.FEISHU_APP_ID?.trim();
  const appSecret = env.FEISHU_APP_SECRET?.trim();
  const chatId = env.FEISHU_OPS_CHAT_ID?.trim();
  const botOpenId = env.FEISHU_BOT_OPEN_ID?.trim();
  const allowedUsers = new Set((env.FEISHU_OPS_USER_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
  if (!appId || !appSecret || !chatId || !botOpenId || !allowedUsers.size) {
    throw new Error('Configure the Feishu app, bot open ID, ops chat, and authorized user open IDs.');
  }
  const domain = env.HOMELAB_DOMAIN?.trim() || defaultDomain;
  return { appId, appSecret, chatId, botOpenId, allowedUsers, domain };
}

function readCommand(event, settings) {
  const { sender, message } = event ?? {};
  if (sender?.sender_type !== 'user' || !settings.allowedUsers.has(sender.sender_id?.open_id) ||
      message?.chat_type !== 'group' || message.chat_id !== settings.chatId ||
      message.message_type !== 'text' || typeof message.content !== 'string' ||
      message.content.length > 1000 || typeof message.message_id !== 'string' ||
      !/^om_[a-zA-Z0-9_-]{1,96}$/.test(message.message_id) || !Array.isArray(message.mentions)) return null;

  const mention = message.mentions.find(item => item?.id?.open_id === settings.botOpenId);
  if (typeof mention?.key !== 'string' || !mention.key) return null;
  try {
    const { text } = JSON.parse(message.content);
    if (typeof text !== 'string' || !text.startsWith(mention.key)) return null;
    const command = text.slice(mention.key.length).trim();
    return command === '状态' || command === '入口' ? command : null;
  } catch {
    return null;
  }
}

async function readStatus(fetchStatus, now, urls) {
  try {
    const response = await fetchStatus(urls.statusURL, { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!response.ok) return urls.unavailable;
    const { services, serviceError, servicesUpdatedAt } = await response.json();
    const age = now() - servicesUpdatedAt;
    if (serviceError !== false || !Number.isFinite(servicesUpdatedAt) || age < -15000 ||
        age > 90000 || !Array.isArray(services)) return urls.unavailable;

    const rows = services.slice(0, 20).flatMap(service => {
      if (typeof service?.name !== 'string') return [];
      const name = service.name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80);
      return name ? [`${name} · ${states.get(service.status) ?? '未知'}`] : [];
    });
    return rows.length ? ['X99 服务状态', ...rows, urls.statusPage].join('\n') : urls.unavailable;
  } catch {
    return urls.unavailable;
  }
}

export function createMessageHandler({ settings, reply, fetchStatus = fetch, onFailure, now = Date.now }) {
  const pending = new Set();
  const responded = new Map();
  const urls = buildUrls(settings.domain);

  return event => {
    const command = readCommand(event, settings);
    if (!command) return;
    const messageId = event.message.message_id;
    if (pending.size >= 3 || pending.has(messageId) || responded.get(messageId) > now()) return;

    // Reply after the SDK acknowledges receipt of the event.
    pending.add(messageId);
    setImmediate(async () => {
      try {
        const text = command === '入口' ? urls.links : await readStatus(fetchStatus, now, urls);
        await reply(messageId, text);
        responded.delete(messageId);
        responded.set(messageId, now() + 300000);
        if (responded.size > 256) responded.delete(responded.keys().next().value);
      } catch {
        onFailure();
      } finally {
        pending.delete(messageId);
      }
    });
  };
}
