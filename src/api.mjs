// A small client for an OpenAI-compatible API. Morse is the default; any
// OpenAI-compatible base URL works. It only ever talks to the base URL.

import fs from 'node:fs';
import path from 'node:path';
import { cacheDir, privateDir, CONSOLE_URL } from './config.mjs';
import { publicModel } from './models.mjs';

export const VERSION = '0.1.0';
const USER_AGENT = `morse-cli/${VERSION} (node ${process.versions.node})`;
const MODELS_TTL_MS = 6 * 60 * 60 * 1000;

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// What to do about each error, in one line.
export function hintFor(err, { isMorse = true } = {}) {
  if (!(err instanceof ApiError)) return '';
  if (!isMorse) return '';
  switch (err.code) {
    case 'invalid_api_key':
      return `Check your key: run \`morse login\`, or set MORSE_API_KEY. Keys start with sk_morse_ (${CONSOLE_URL}).`;
    case 'insufficient_balance':
      return `Add credits at ${CONSOLE_URL}; a key pays from them.`;
    case 'use_inference_door':
      return 'Use the base URL https://inference.trymorse.ai/v1 (the default).';
    case 'model_not_found':
      return 'Run `morse models` for the ids you can use.';
    case 'privacy_floor_unmet':
      return 'This model has no TEE endpoint. Run `morse models --tee` for the ones that do, or drop --tee.';
    case 'rate_limit_exceeded':
      return 'Too many requests: wait a few seconds and try again.';
    default:
      return '';
  }
}

async function readError(res) {
  let code = `http_${res.status}`;
  let message = `${res.status} ${res.statusText}`;
  try {
    const body = await res.json();
    if (body && body.error) {
      code = body.error.code || body.error.type || code;
      message = body.error.message || message;
    }
  } catch {
    /* not JSON */
  }
  return new ApiError(res.status, code, message);
}

export class Client {
  constructor({ baseUrl, apiKey, fetchImpl } = {}) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.fetch = fetchImpl || globalThis.fetch;
  }

  headers(json = false) {
    const h = { 'User-Agent': USER_AGENT, Accept: json ? 'application/json' : 'text/event-stream' };
    if (json) h.Accept = 'application/json';
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async getJson(pathname, { auth = true, signal } = {}) {
    const headers = this.headers(true);
    if (!auth) delete headers.Authorization;
    const res = await this.fetch(`${this.baseUrl}${pathname}`, { headers, signal, redirect: 'error' });
    if (!res.ok) throw await readError(res);
    return res.json();
  }

  // The model list is public on Morse, so it's fetched without the key and
  // cached for a few hours, per base URL.
  async models({ fresh = false } = {}) {
    const file = path.join(cacheDir(), 'models.json');
    let cached = null;
    try {
      cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cached.baseUrl !== this.baseUrl || cached.v !== 2) cached = null;
    } catch {
      cached = null;
    }
    if (!fresh && cached && Date.now() - cached.at < MODELS_TTL_MS) return cached.data;
    try {
      const body = await this.getJson('/models', { auth: !this.baseUrl.startsWith('https://inference.trymorse.ai') });
      const data = (Array.isArray(body.data) ? body.data : []).map(publicModel);
      try {
        privateDir(cacheDir());
        fs.writeFileSync(file, JSON.stringify({ v: 2, baseUrl: this.baseUrl, at: Date.now(), data }), { mode: 0o600 });
      } catch {
        /* a read-only home is fine */
      }
      return data;
    } catch (err) {
      if (cached) return cached.data; // offline: use the stale list
      throw err;
    }
  }

  key() {
    return this.getJson('/key');
  }

  // Streams a chat. Calls onContent / onReasoning as text arrives and
  // resolves with { content, reasoning, usage, finishReason }.
  async chat(body, { onContent, onReasoning, signal } = {}) {
    const res = await this.fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
      signal,
      // Never follow a redirect, so the key can't travel to another address.
      redirect: 'error',
    });
    if (!res.ok) throw await readError(res);

    const out = { content: '', reasoning: '', usage: null, finishReason: null };
    const decoder = new TextDecoder();
    let buf = '';
    const handle = (line) => {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        return;
      }
      if (chunk.error) throw new ApiError(500, chunk.error.code || 'stream_error', chunk.error.message || 'stream error');
      if (chunk.usage) out.usage = chunk.usage;
      for (const choice of chunk.choices || []) {
        const d = choice.delta || {};
        const r = d.reasoning_content ?? d.reasoning;
        if (typeof r === 'string' && r) {
          out.reasoning += r;
          onReasoning?.(r);
        }
        if (typeof d.content === 'string' && d.content) {
          out.content += d.content;
          onContent?.(d.content);
        }
        if (choice.finish_reason) out.finishReason = choice.finish_reason;
      }
    };
    for await (const part of res.body) {
      buf += decoder.decode(part, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        handle(line);
      }
    }
    if (buf) handle(buf);
    return out;
  }
}
