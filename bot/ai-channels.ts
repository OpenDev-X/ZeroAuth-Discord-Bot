import fs from 'node:fs/promises';
import path from 'node:path';
import { isValidSnowflake } from './config';

const CONFIG_FILE = path.resolve(process.cwd(), 'zeroauth-ai-channels.json');
const activeAiChannels = new Set<string>();
let loaded = false;

async function loadAiChannels(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const raw = await fs.readFile(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (isValidSnowflake(id)) activeAiChannels.add(id);
      }
    }
  } catch {
    // file doesn't exist yet
  }
}

async function persistAiChannels(): Promise<void> {
  try {
    await fs.writeFile(
      CONFIG_FILE,
      JSON.stringify(Array.from(activeAiChannels), null, 2),
      'utf8',
    );
  } catch (error) {
    console.warn('Failed to persist AI channels config:', error);
  }
}

export async function isAiChannelEnabled(channelId: string): Promise<boolean> {
  await loadAiChannels();
  return activeAiChannels.has(channelId);
}

export async function setAiChannelEnabled(channelId: string, enabled: boolean): Promise<void> {
  await loadAiChannels();
  if (enabled) {
    activeAiChannels.add(channelId);
  } else {
    activeAiChannels.delete(channelId);
  }
  await persistAiChannels();
}

export async function getAiChannelsList(): Promise<string[]> {
  await loadAiChannels();
  return Array.from(activeAiChannels);
}
