import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function sendHeartbeat(value, request = fetch) {
  const url = value.trim();
  if (!/^https:\/\/hc-ping\.com\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(url)) {
    throw Error('Invalid X99 heartbeat recipient.');
  }
  try {
    const reply = await request(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (reply.status !== 200 || (await reply.text()).trim() !== 'OK') throw Error('Missing acknowledgment');
  } catch {
    throw Error('Hosted heartbeat did not acknowledge X99.');
  }
}

if (import.meta.main) {
  try {
    const path = join(process.env.CREDENTIALS_DIRECTORY, 'ping-url');
    await sendHeartbeat(await readFile(path, 'utf8'));
    console.info('Hosted heartbeat acknowledged.');
  } catch {
    console.error('X99 could not deliver its hosted heartbeat.');
    process.exitCode = 1;
  }
}
