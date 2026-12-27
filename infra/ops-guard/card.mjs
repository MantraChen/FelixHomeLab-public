import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Reuse the deployed renderer, signing logic, approved URLs and delivery checks.
export function adapt(body, { detail, recovered, correction }) {
  const title = correction ? '根分区可写 · 存储告警更正' :
    recovered ? '存储与内核采样恢复' : '存储与内核异常';
  if (body.msg_type === 'text') {
    body.content.text = '[X99 运维] ' + title + '\n' + detail;
    return body;
  }
  const card = body.card;
  if (card.schema !== '2.0' || card.body.elements[1].tag !== 'hr') throw new Error('Unexpected card');
  card.header.title.content = title;
  card.header.subtitle.content = '主机监控 · 存储与内核';
  card.config.summary.content = '[X99 运维] ' + (recovered ? '已恢复' : '故障') + ' · X99 · ' + title;
  card.body.elements[0].columns[1].elements[1].content = detail;
  const links = card.body.elements[2].columns[1].elements[0];
  // The disk-space runbook does not address media errors.
  links.content = links.content.split(' · ')[0].replace(
    /d\/x99-host\/x99-host\?viewPanel=3&/, 'd/x99-storage-guard/x99-storage-guard?');
  return body;
}

if (import.meta.main) {
  const { notifyOps } = await import('/usr/local/libexec/x99-host-alerts/scripts/notify-ops.mjs');
  const sample = JSON.parse(readFileSync(0, 'utf8'));
  await notifyOps({ service: 'X99', event: 'disk', result: sample.recovered ? 'recovered' : 'failed' }, {
    configFile: join(process.env.CREDENTIALS_DIRECTORY, 'feishu-alert.json'),
    request: (url, options) => fetch(url, {
      ...options, body: JSON.stringify(adapt(JSON.parse(options.body), sample)),
    }),
  });
}
