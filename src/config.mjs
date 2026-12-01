// Where the CLI keeps its two small files, and nothing else:
//   config.json  your key, default model and settings (mode 0600)
//   models.json  a cache of the public model list (no key, no prompts)
// Conversations are never written to disk.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://inference.trymorse.ai/v1';
export const CONSOLE_URL = 'https://console.trymorse.ai';

function xdg(envName, fallback) {
  const v = process.env[envName];
  return v && path.isAbsolute(v) ? v : path.join(os.homedir(), fallback);
}

export function configDir() {
  return path.join(xdg('XDG_CONFIG_HOME', '.config'), 'morse');
}

export function cacheDir() {
  return path.join(xdg('XDG_CACHE_HOME', '.cache'), 'morse');
}

export function configPath() {
  return path.join(configDir(), 'config.json');
}

export function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return {};
  }
}

// Makes a directory readable only by you, tightening it if it already exists.
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

export function writeConfig(cfg) {
  privateDir(configDir());
  const file = configPath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function updateConfig(patch) {
  const cfg = { ...readConfig(), ...patch };
  for (const [k, v] of Object.entries(cfg)) if (v === undefined || v === null) delete cfg[k];
  writeConfig(cfg);
  return cfg;
}

// Flags win, then environment variables, then the config file.
export function resolveSettings(flags = {}) {
  const cfg = readConfig();
  const baseUrl = (flags.baseUrl || process.env.MORSE_BASE_URL || cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const isMorse = baseUrl === DEFAULT_BASE_URL;
  let apiKey = flags.apiKey || process.env.MORSE_API_KEY || (isMorse ? cfg.apiKey : '') || '';
  // A Morse key only ever goes to Morse. Pointed anywhere else (a local
  // server, the morse-seal sidecar, another API), a sk_morse_ key is not sent.
  if (!isMorse && apiKey.startsWith('sk_morse_')) apiKey = '';
  return {
    baseUrl,
    isMorse,
    apiKey,
    model: flags.model || process.env.MORSE_MODEL || cfg.model || '',
    tee: flags.tee ?? cfg.tee ?? false,
    think: flags.think ?? cfg.think ?? false,
    effort: flags.effort || cfg.effort || '',
    system: flags.system ?? cfg.system ?? '',
  };
}
