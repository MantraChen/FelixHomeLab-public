import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { notifyOps } from './notify-ops.mjs';

async function readIncident(file) {
  try {
    const state = await readFile(file, 'utf8');
    if (state !== 'pending' && state !== 'reported') throw new Error('Invalid backup alert state.');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function saveIncident(file, state) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, state, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function notifyBackup(result, stateDirectory, send = notifyOps) {
  if (!['failed', 'succeeded'].includes(result) || !stateDirectory) {
    throw new Error('Invalid backup alert invocation.');
  }
  const file = join(stateDirectory, 'incident');
  const state = await readIncident(file);
  if (!state) {
    if (result === 'succeeded') return;
    await saveIncident(file, 'pending');
  }
  if (state !== 'reported') {
    await send({ service: 'HomeLab', event: 'backup', result: 'failed' });
    await saveIncident(file, 'reported');
  }
  if (result === 'succeeded') {
    await send({ service: 'HomeLab', event: 'backup', result: 'recovered' });
    await unlink(file);
  }
}

if (import.meta.main) {
  try {
    await notifyBackup(process.argv[2], process.env.STATE_DIRECTORY);
  } catch {
    console.error('Backup alert could not be delivered or saved.');
    process.exitCode = 1;
  }
}
