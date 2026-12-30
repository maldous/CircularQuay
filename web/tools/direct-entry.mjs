import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function isDirectEntry(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return await realpath(entry) === await realpath(fileURLToPath(moduleUrl));
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function runDirectEntry(moduleUrl, main, ...args) {
  if (await isDirectEntry(moduleUrl)) await main(...args);
}
