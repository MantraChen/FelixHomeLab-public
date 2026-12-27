import { createHash } from 'node:crypto';
import * as Lark from '@larksuiteoapi/node-sdk';
import { createMessageHandler, readSettings } from './ops.mjs';

const settings = readSettings(process.env);
const { appId, appSecret } = settings;
const silent = () => {};
const logger = { trace: silent, debug: silent, info: silent, warn: silent, error: silent };
const config = { appId, appSecret, domain: Lark.Domain.Feishu, logger };
Lark.defaultHttpInstance.defaults.timeout = 6000;
const client = new Lark.Client(config);
const transport = new Lark.WSClient({
  ...config,
  handshakeTimeoutMs: 10000,
  onReady: () => console.info('Feishu event connection ready.'),
  onReconnected: () => console.info('Feishu event connection restored.'),
  onError: () => {
    console.error('Feishu event connection failed.');
    process.exitCode = 1;
    transport.close({ force: true });
  },
});

const handler = createMessageHandler({
  settings,
  async reply(messageId, text) {
    const result = await client.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text }),
        uuid: createHash('sha256').update(messageId).digest('hex').slice(0, 32),
      },
    });
    if (result.code !== 0) throw new Error('Feishu rejected the message reply.');
  },
  onFailure: () => console.error('Feishu message reply failed.'),
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => transport.close({ force: true }));
}
try {
  const eventDispatcher = new Lark.EventDispatcher({ logger }).register({ 'im.message.receive_v1': handler });
  await transport.start({ eventDispatcher });
} catch {
  console.error('Feishu event connection could not start.');
  transport.close({ force: true });
  process.exitCode = 1;
}
