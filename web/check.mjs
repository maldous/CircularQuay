import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { isDirectEntry, runDirectEntry } from './tools/direct-entry.mjs';

export async function checkFrontend(root) {
  for (const directory of ['', 'local/', 'remote/', 'help/', 'tools/']) {
    for (const name of await readdir(join(root, directory))) {
      if (!/\.(mjs|js)$/.test(name)) continue;
      const result = spawnSync(process.execPath, ['--check', join(root, directory, name)], { encoding: 'utf8' });
      const failure = syntaxCheckFailure(result);
      if (failure) return failure;
    }
  }
  return { status: 0, stderr: '' };
}

export function syntaxCheckFailure(result) {
  if (result.error) throw result.error;
  if (result.status !== 0) return { status: result.status ?? 1, stderr: result.stderr || '' };
  return null;
}

export function isCheckEntry(entry) {
  return isDirectEntry(import.meta.url, entry);
}

export function reportFrontendCheck(result, io = {}, output = process) {
  const {
    error = text => output.stderr.write(text),
    line = text => console.log(text),
    setExit = status => { output.exitCode = status; },
  } = io;
  if (result.status) { error(result.stderr); setExit(result.status); }
  else line('All frontend JavaScript syntax checks passed. No bundler or install required.');
  return result.status;
}

export async function runFrontendCheck(root, { error, line, setExit } = {}) {
  return reportFrontendCheck(await checkFrontend(root), { error, line, setExit });
}
await runDirectEntry(import.meta.url, runFrontendCheck, fileURLToPath(new URL('.', import.meta.url)));
