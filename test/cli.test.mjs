import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable, Readable } from 'node:stream';
import { main, parseArgs } from '../src/cli.mjs';
import { pickDefault, pickStandard, canUseUncensored, formatModels } from '../src/models.mjs';
import { resolveModel, replyWithFallback } from '../src/cli.mjs';
import { ApiError } from '../src/api.mjs';

const MODELS = [
  { id: 'lab/plain', type: 'chat', created: 200, tiers: [{ tier: 'private', providers: ['secret-host'], provider_limits: { 'secret-host': 1 }, attesters: ['secret-attester'], price: { prompt_micros_per_mtok: 100000, completion_micros_per_mtok: 200000 } }], supported_parameters: ['tools'] },
  { id: 'lab/free-cheap', type: 'chat', uncensored: true, tiers: [{ tier: 'private', price: { prompt_micros_per_mtok: 100000, completion_micros_per_mtok: 300000 } }], supported_parameters: ['tools'] },
  { id: 'lab/free-both', type: 'chat', uncensored: true, tiers: [{ tier: 'private', price: { prompt_micros_per_mtok: 500000, completion_micros_per_mtok: 1500000 } }, { tier: 'tee', price: { prompt_micros_per_mtok: 750000, completion_micros_per_mtok: 1800000 } }], supported_parameters: ['tools'] },
  { id: 'lab/free-old', type: 'chat', uncensored: true, superseded_by: 'lab/free-both', tiers: [{ tier: 'private', price: { prompt_micros_per_mtok: 1, completion_micros_per_mtok: 1 } }, { tier: 'tee' }], supported_parameters: ['tools'] },
];

let server;
let base;
let lastBody;
let tmp;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'morse-cli-test-'));
  process.env.XDG_CONFIG_HOME = path.join(tmp, 'config');
  process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');
  delete process.env.MORSE_API_KEY;
  delete process.env.MORSE_MODEL;
  delete process.env.MORSE_BASE_URL;
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/r/v1/models') {
        res.statusCode = 302;
        res.setHeader('location', '/v1/models');
        return res.end();
      }
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ object: 'list', data: MODELS }));
      }
      if (req.url === '/v1/key') {
        if (req.headers.authorization !== 'Bearer sk_morse_good') {
          res.statusCode = 401;
          return res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'Invalid API key.' } }));
        }
        return res.end(JSON.stringify({ object: 'key', prefix: 'sk_morse_go', name: 't', status: 'active', min_privacy: 'tee', spend_limit: { limit_micros: 5000000, spent_micros: 1250000, reset: 'monthly' } }));
      }
      if (req.url === '/v1/chat/completions') {
        lastBody = JSON.parse(raw);
        if (lastBody.model === 'missing/model') {
          res.statusCode = 404;
          return res.end(JSON.stringify({ error: { code: 'model_not_found', message: 'The requested model does not exist.' } }));
        }
        res.setHeader('content-type', 'text/event-stream');
        const chunks = [
          { choices: [{ delta: { role: 'assistant', content: '' } }] },
          { choices: [{ delta: { reasoning_content: 'hmm' } }] },
          { choices: [{ delta: { content: 'Hello' } }] },
          { choices: [{ delta: { content: ' there' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
        ];
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});

after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function sink() {
  const s = new Writable({ write(chunk, _e, cb) { s.text += chunk; cb(); } });
  s.text = '';
  return s;
}

function io(input) {
  const stdin = input === undefined ? Object.assign(Readable.from([]), { isTTY: true }) : Readable.from([input]);
  return { stdin, stdout: sink(), stderr: sink() };
}

test('the default is an uncensored, current model on Private and TEE, ahead of a cheaper one', () => {
  assert.equal(pickDefault(MODELS), 'lab/free-both');
});

test('with no uncensored model listed, the default is a chat model', () => {
  assert.equal(pickDefault([MODELS[0]]), 'lab/plain');
});

test('the model table never shows provider names and hides superseded models', () => {
  const t = formatModels(MODELS);
  assert.ok(!t.includes('secret-host'));
  assert.ok(!t.includes('lab/free-old'));
  assert.ok(t.indexOf('lab/free-both') < t.indexOf('lab/plain'));
});

test('parseArgs reads flags and the prompt', () => {
  const { flags, rest } = parseArgs(['-m', 'a/b', '--tee', 'hello', 'world']);
  assert.equal(flags.model, 'a/b');
  assert.equal(flags.tee, true);
  assert.deepEqual(rest, ['hello', 'world']);
});

test('one-shot streams the answer and sends the default model', async () => {
  process.env.MORSE_API_KEY = 'sk_morse_good';
  const x = io();
  const code = await main(['--base-url', base, 'say hi'], x);
  assert.equal(code, 0);
  assert.equal(x.stdout.text, 'Hello there\n');
  assert.equal(lastBody.model, 'lab/free-both');
  assert.equal(lastBody.stream, true);
  assert.equal(lastBody.provider, undefined);
});

test('--tee sets the privacy floor', async () => {
  const x = io();
  await main(['--base-url', base, '--tee', 'hi'], x);
  assert.deepEqual(lastBody.provider, { min_privacy: 'tee' });
});

test('piped input is added after the prompt', async () => {
  const x = io('the file\n');
  await main(['--base-url', base, 'summarize'], x);
  assert.equal(lastBody.messages.at(-1).content, 'summarize\n\nthe file\n');
});

test('reasoning goes to stderr only with --think', async () => {
  let x = io();
  await main(['--base-url', base, 'hi'], x);
  assert.ok(!x.stdout.text.includes('hmm'));
  assert.ok(!x.stderr.text.includes('hmm'));
  x = io();
  await main(['--base-url', base, '--think', 'hi'], x);
  assert.ok(x.stderr.text.includes('hmm'));
  assert.ok(!x.stdout.text.includes('hmm'));
});

test('an API error prints its code', async () => {
  const x = io();
  const code = await main(['--base-url', base, '-m', 'missing/model', 'hi'], x);
  assert.equal(code, 1);
  assert.match(x.stderr.text, /model_not_found/);
});

test('sh without a terminal prints the command and runs nothing', async () => {
  const x = io('');
  const code = await main(['--base-url', base, 'sh', 'list files'], x);
  assert.equal(code, 0);
  assert.equal(x.stdout.text, 'Hello there\n');
});

test('the saved config is readable only by its owner', async () => {
  const { updateConfig, configPath } = await import('../src/config.mjs');
  updateConfig({ apiKey: 'sk_morse_x' });
  const mode = fs.statSync(configPath()).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('with no key on Morse, it says where to get one and calls nothing', async () => {
  delete process.env.MORSE_API_KEY;
  fs.rmSync(path.join(tmp, 'config'), { recursive: true, force: true });
  const x = io();
  const code = await main(['hi'], x);
  assert.equal(code, 1);
  assert.match(x.stderr.text, /console\.trymorse\.ai/);
});

test('a Morse key is never sent to another base URL', async () => {
  const { resolveSettings } = await import('../src/config.mjs');
  process.env.MORSE_API_KEY = 'sk_morse_secret';
  assert.equal(resolveSettings({ baseUrl: 'http://127.0.0.1:4141/v1' }).apiKey, '');
  assert.equal(resolveSettings({}).apiKey, 'sk_morse_secret');
  process.env.MORSE_API_KEY = 'local-key';
  assert.equal(resolveSettings({ baseUrl: 'http://localhost:8080/v1' }).apiKey, 'local-key');
  delete process.env.MORSE_API_KEY;
});

test('models --json keeps only the allow-listed fields: no hosts, limits or attesters', async () => {
  process.env.MORSE_API_KEY = 'sk_morse_good';
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const x = io();
  assert.equal(await main(['--base-url', base, 'models', '--json'], x), 0);
  for (const word of ['secret-host', 'secret-attester', 'provider_limits', 'providers', 'attesters']) {
    assert.ok(!x.stdout.text.includes(word), word);
  }
  const cache = fs.readFileSync(path.join(tmp, 'cache', 'morse', 'models.json'), 'utf8');
  assert.ok(!cache.includes('secret-host') && !cache.includes('secret-attester'));
  const first = JSON.parse(x.stdout.text).find((m) => m.id === 'lab/plain');
  assert.deepEqual(Object.keys(first.tiers[0]).sort(), ['price', 'tier']);
  delete process.env.MORSE_API_KEY;
});

test('a redirect is refused, never followed with the key', async () => {
  process.env.MORSE_API_KEY = 'local-key';
  fs.rmSync(path.join(tmp, 'cache'), { recursive: true, force: true });
  const x = io();
  const code = await main(['--base-url', base.replace('/v1', '/r/v1'), 'models'], x);
  assert.equal(code, 1);
  assert.ok(!x.stdout.text.includes('lab/plain'));
  delete process.env.MORSE_API_KEY;
});

test('an existing config dir is tightened to 0700', async () => {
  const { updateConfig, configDir } = await import('../src/config.mjs');
  fs.mkdirSync(configDir(), { recursive: true });
  fs.chmodSync(configDir(), 0o755);
  updateConfig({ model: 'x/y' });
  assert.equal(fs.statSync(configDir()).mode & 0o777, 0o700);
});

test('uncensored needs more than the $1 sign-up credit, or unlocks says so', () => {
  assert.equal(canUseUncensored({ account: { balance_micros: 0 } }), false);
  assert.equal(canUseUncensored({ account: { balance_micros: 1_000_000 } }), false);
  assert.equal(canUseUncensored({ account: { balance_micros: 5_000_000 } }), true);
  assert.equal(canUseUncensored({ spend_remaining: { micros: 500_000 }, account: {} }), false);
  assert.equal(canUseUncensored({ unlocks: { uncensored: true }, account: { balance_micros: 0 } }), true);
  assert.equal(canUseUncensored({ unlocks: { uncensored: false }, account: { balance_micros: 9e9 } }), false);
  assert.equal(canUseUncensored({ account: {} }), true);
});

test('the standard fallback is the newest standard model', () => {
  const list = [...MODELS, { id: 'lab/old-plain', type: 'chat', created: 100, tiers: [{ tier: 'private' }] }];
  assert.equal(pickStandard(list), 'lab/plain');
});

function fakeClient({ key, refuse }) {
  const calls = [];
  return {
    calls,
    models: async () => MODELS,
    key: async () => key,
    chat: async (body, { onContent } = {}) => {
      calls.push(body.model);
      if (refuse && refuse.includes(body.model)) throw new ApiError(402, 'insufficient_balance', 'no credits');
      onContent?.('ok');
      return { content: 'ok', usage: null, finishReason: 'stop' };
    },
  };
}

test('a $0 account starts on the standard model, with a one-line hint', async () => {
  const x = io();
  const pick = await resolveModel(fakeClient({ key: { account: { balance_micros: 0 } } }), { isMorse: true }, x);
  assert.deepEqual(pick, { model: 'lab/plain', fallback: '' });
  assert.match(x.stderr.text, /Uncensored models need a plan or credits you bought/);
});

test('a funded account starts uncensored, and falls back once if refused', async () => {
  const client = fakeClient({ key: { account: { balance_micros: 20_000_000 } }, refuse: ['lab/free-both'] });
  const x = io();
  const pick = await resolveModel(client, { isMorse: true }, x);
  assert.deepEqual(pick, { model: 'lab/free-both', fallback: 'lab/plain' });
  const out = await replyWithFallback(client, { isMorse: true }, pick, [{ role: 'user', content: 'hi' }], x);
  assert.equal(out.model, 'lab/plain');
  assert.deepEqual(client.calls, ['lab/free-both', 'lab/plain']);
  assert.equal(x.stdout.text, 'ok\n');
});

test('a model you named is never swapped', async () => {
  const client = fakeClient({ key: { account: { balance_micros: 0 } }, refuse: ['lab/free-both'] });
  const x = io();
  const pick = await resolveModel(client, { isMorse: true, model: 'lab/free-both' }, x);
  await assert.rejects(replyWithFallback(client, { isMorse: true }, pick, [{ role: 'user', content: 'hi' }], x), /no credits/);
});
