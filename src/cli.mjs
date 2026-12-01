import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { Client, ApiError, hintFor, VERSION } from './api.mjs';
import { resolveSettings, updateConfig, readConfig, configPath, CONSOLE_URL, DEFAULT_BASE_URL } from './config.mjs';
import { pickDefault, pickStandard, canUseUncensored, formatModels, hasTee, publicModel } from './models.mjs';

const HELP = `morse ${VERSION}: private, uncensored AI in your terminal

Usage
  morse "your question"            one answer, streamed
  cat file | morse "summarize"     pipe anything in
  morse                            chat (type /help inside)
  morse sh "free up disk space"    suggest a shell command, run it only if you say y
  morse models [-u] [--tee]        list models (-u: uncensored only)
  morse use <model>                set your default model
  morse login | logout             save or remove your API key
  morse key                        your key's status and what it can still spend

Options
  -m, --model <id>      model for this run (default: an uncensored model from the live list)
  --tee                 run only on a model inside an attested enclave (TEE)
  --think               show the model's reasoning as it thinks
  --effort <level>      reasoning effort: none, low, medium, high, max
  -s, --system <text>   a system prompt
  --base-url <url>      any OpenAI-compatible API (default ${DEFAULT_BASE_URL})
  --usage               print token counts after the answer
  -h, --help            this help
  -v, --version         the version

Keys: ${CONSOLE_URL}  ·  Docs: https://trymorse.ai/inference/docs
Nothing you type is written to disk. No telemetry.`;

export function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    } else if (a === '-m' || a === '--model') flags.model = val();
    else if (a.startsWith('--model=')) flags.model = a.slice(8);
    else if (a === '--tee') flags.tee = true;
    else if (a === '--no-tee') flags.tee = false;
    else if (a === '--think') flags.think = true;
    else if (a === '--effort') flags.effort = val();
    else if (a === '-s' || a === '--system') flags.system = val();
    else if (a === '--base-url') flags.baseUrl = val();
    else if (a === '--usage') flags.usage = true;
    else if (a === '-u' || a === '--uncensored') flags.uncensored = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--refresh') flags.refresh = true;
    else if (a === '-y' || a === '--yes') flags.yes = true;
    else if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '-v' || a === '--version') flags.version = true;
    else if (a.startsWith('-') && a.length > 1) throw new UsageError(`unknown option ${a} (see morse --help)`);
    else rest.push(a);
  }
  return { flags, rest };
}

class UsageError extends Error {}

const color = (stream) => stream.isTTY && !process.env.NO_COLOR;
const dim = (s, on) => (on ? `\x1b[2m${s}\x1b[22m` : s);
const red = (s, on) => (on ? `\x1b[31m${s}\x1b[39m` : s);

function fail(err, settings, io) {
  const c = color(io.stderr);
  const msg = err instanceof ApiError ? `${err.message} (${err.code})` : err.message || String(err);
  io.stderr.write(`${red('error', c)}: ${msg}\n`);
  const hint = hintFor(err, settings);
  if (hint) io.stderr.write(`${hint}\n`);
  return 1;
}

// Reads piped input (a pipe, a file or a socket). A terminal, or a
// character device such as /dev/null, gives nothing to read.
async function readStdin(stdin) {
  if (stdin.isTTY) return '';
  if (typeof stdin.fd === 'number') {
    try {
      const st = fs.fstatSync(stdin.fd);
      if (!st.isFIFO() && !st.isFile() && !st.isSocket()) return '';
    } catch {
      return '';
    }
  }
  const chunks = [];
  for await (const c of stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

function needKey(settings, io) {
  if (settings.apiKey || !settings.isMorse) return true;
  io.stderr.write(
    `No API key yet. Make one at ${CONSOLE_URL} (API keys), then run \`morse login\` or set MORSE_API_KEY.\n`
  );
  return false;
}

const UNCENSORED_HINT = `Uncensored models need a plan or credits you bought: ${CONSOLE_URL}`;

// The model to use. A model you named is used as is. Otherwise: an
// uncensored model if the account can call one, else the newest standard one.
// Returns { model, fallback } where fallback is the standard model to retry
// with if the uncensored pick is refused.
async function resolveModel(client, settings, io) {
  if (settings.model) return { model: settings.model, fallback: '' };
  const all = await client.models();
  const models = settings.tee ? all.filter(hasTee) : all;
  const uncensored = pickDefault(models);
  const standard = pickStandard(models);
  if (!uncensored) throw new Error('the API lists no chat models; pass one with -m');
  const isUncensored = models.some((m) => m.id === uncensored && m.uncensored);
  if (!isUncensored || !settings.isMorse || !standard) return { model: uncensored, fallback: '' };
  let key = null;
  try {
    key = await client.key();
  } catch {
    key = null; // the key check is a hint, not a gate
  }
  if (canUseUncensored(key)) return { model: uncensored, fallback: standard };
  io.stderr.write(dim(`Using ${standard}. ${UNCENSORED_HINT}\n`, color(io.stderr)));
  return { model: standard, fallback: '' };
}

const LOCKED = new Set(['insufficient_balance', 'model_requires_plan', 'key_spend_limit_reached']);

// Runs a reply, and once, if an automatic uncensored pick is refused for
// money or plan before anything streamed, retries on the standard model.
async function replyWithFallback(client, settings, pick, messages, io, opts) {
  try {
    return { res: await streamReply(client, settings, pick.model, messages, io, opts), model: pick.model };
  } catch (err) {
    if (!pick.fallback || !(err instanceof ApiError) || !LOCKED.has(err.code)) throw err;
    io.stderr.write(dim(`Using ${pick.fallback}. ${UNCENSORED_HINT}\n`, color(io.stderr)));
    return { res: await streamReply(client, settings, pick.fallback, messages, io, opts), model: pick.fallback };
  }
}

function requestBody(settings, model, messages) {
  const body = { model, messages };
  if (settings.effort) body.reasoning_effort = settings.effort;
  if (settings.tee) body.provider = { min_privacy: 'tee' };
  return body;
}

// Streams one reply to stdout. Reasoning goes to stderr (dimmed) with
// --think; otherwise a "thinking" line shows on a terminal until text comes.
async function streamReply(client, settings, model, messages, io, { signal } = {}) {
  const c = color(io.stderr);
  let thinkingShown = false;
  let reasoningOpen = false;
  const clearThinking = () => {
    if (thinkingShown) {
      io.stderr.write('\r\x1b[2K');
      thinkingShown = false;
    }
  };
  let started = false;
  const res = await client.chat(requestBody(settings, model, messages), {
    signal,
    onReasoning: (t) => {
      if (settings.think) {
        if (!reasoningOpen) reasoningOpen = true;
        io.stderr.write(dim(t, c));
      } else if (!started && io.stderr.isTTY && !thinkingShown) {
        io.stderr.write(dim('thinking…', c));
        thinkingShown = true;
      }
    },
    onContent: (t) => {
      clearThinking();
      if (reasoningOpen) {
        io.stderr.write('\n\n');
        reasoningOpen = false;
      }
      started = true;
      io.stdout.write(t);
    },
  });
  clearThinking();
  if (res.content && !res.content.endsWith('\n')) io.stdout.write('\n');
  if (!res.content && res.finishReason === 'length') {
    io.stderr.write('The model used its whole limit thinking. Try --effort low.\n');
  }
  if (settings.usage && res.usage) {
    const u = res.usage;
    io.stderr.write(dim(`${model} · ${u.prompt_tokens ?? '?'} in · ${u.completion_tokens ?? '?'} out\n`, c));
  }
  return res;
}

async function cmdAsk(prompt, settings, io) {
  if (!needKey(settings, io)) return 1;
  const client = new Client(settings);
  const pick = await resolveModel(client, settings, io);
  const messages = [];
  if (settings.system) messages.push({ role: 'system', content: settings.system });
  messages.push({ role: 'user', content: prompt });
  const { res } = await replyWithFallback(client, settings, pick, messages, io);
  return res.content ? 0 : 1;
}

async function cmdModels(flags, settings, io) {
  const client = new Client(settings);
  const models = await client.models({ fresh: !!flags.refresh });
  if (flags.json) {
    io.stdout.write(JSON.stringify(models.map(publicModel), null, 2) + '\n');
    return 0;
  }
  const defaultId = settings.model || pickDefault(models);
  io.stdout.write(
    formatModels(models, { uncensoredOnly: !!flags.uncensored, teeOnly: !!flags.tee, color: color(io.stdout), defaultId }) + '\n'
  );
  if (io.stdout.isTTY) io.stdout.write(dim(`\nDefault: ${defaultId}. Change it with \`morse use <model>\`.\n`, color(io.stdout)));
  return 0;
}

async function cmdUse(id, settings, io) {
  if (!id) {
    io.stdout.write(`${settings.model || '(automatic: an uncensored model from the live list)'}\n`);
    return 0;
  }
  if (id === 'auto') {
    updateConfig({ model: undefined });
    io.stdout.write('Default model: automatic.\n');
    return 0;
  }
  const models = await new Client(settings).models();
  if (models.length && !models.some((m) => m.id === id)) {
    io.stderr.write(`${id} isn't in the model list. Run \`morse models\`.\n`);
    return 1;
  }
  updateConfig({ model: id });
  io.stdout.write(`Default model: ${id}\n`);
  return 0;
}

function readHidden(question, io) {
  return new Promise((resolve, reject) => {
    const { stdin } = io;
    io.stderr.write(question);
    if (!stdin.isTTY) {
      const rl = readline.createInterface({ input: stdin });
      rl.once('line', (l) => {
        rl.close();
        resolve(l.trim());
      });
      rl.once('close', () => resolve(''));
      return;
    }
    let s = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          done();
          return resolve(s.trim());
        }
        if (ch === '\u0003') {
          done();
          return reject(new Error('cancelled'));
        }
        if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1);
        else s += ch;
      }
    };
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      io.stderr.write('\n');
    };
    stdin.on('data', onData);
  });
}

async function cmdLogin(settings, io) {
  if (!settings.isMorse) {
    io.stderr.write('`morse login` saves a Morse key. For another API, set MORSE_API_KEY.\n');
    return 1;
  }
  io.stderr.write(`Make a key at ${CONSOLE_URL} (API keys). It starts with sk_morse_.\n`);
  const key = await readHidden('Paste your key (hidden): ', io);
  if (!key) {
    io.stderr.write('No key entered.\n');
    return 1;
  }
  const client = new Client({ ...settings, apiKey: key });
  if (settings.isMorse) {
    const k = await client.key();
    io.stderr.write(`Key ${k.prefix || ''}… is ${k.status || 'ok'}.\n`);
  }
  updateConfig({ apiKey: key });
  io.stderr.write(`Saved to ${configPath()} (readable only by you).\n`);
  return 0;
}

function cmdLogout(io) {
  const cfg = readConfig();
  if (!cfg.apiKey) {
    io.stderr.write('No saved key.\n');
    return 0;
  }
  updateConfig({ apiKey: undefined });
  io.stderr.write('Removed the saved key.\n');
  return 0;
}

function credits(micros) {
  return typeof micros === 'number' ? `$${(micros / 1e6).toFixed(2)}` : '?';
}

async function cmdKey(settings, io) {
  if (!needKey(settings, io)) return 1;
  if (!settings.isMorse) {
    io.stderr.write('`morse key` reads a Morse key; your base URL is another API.\n');
    return 1;
  }
  const k = await new Client(settings).key();
  const lines = [`Key        ${k.prefix || '?'}…  (${k.name || 'unnamed'}, ${k.status})`];
  if (k.min_privacy) lines.push(`Privacy    at least ${{ tee: 'TEE', private: 'Private', anon: 'Anonymous' }[k.min_privacy] || k.min_privacy}`);
  if (k.spend_limit) {
    const l = k.spend_limit;
    lines.push(`Can spend  ${credits(l.limit_micros - l.spent_micros)} more of ${credits(l.limit_micros)}${l.reset && l.reset !== 'never' ? ` (resets ${l.reset})` : ''}`);
  } else if (k.account && typeof k.account.balance_micros === 'number') {
    lines.push(`Balance    ${credits(k.account.balance_micros)}`);
  }
  if (k.expires_at) lines.push(`Expires    ${k.expires_at.slice(0, 10)}`);
  io.stdout.write(lines.join('\n') + '\n');
  return 0;
}

function osName() {
  return { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] || process.platform;
}

function cleanCommand(text) {
  let t = text.trim();
  const fence = t.match(/```(?:[a-z]*)\n([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  return t.replace(/^\$\s+/, '').trim();
}

function ask(question, io) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: io.stdin, output: io.stderr });
    rl.question(question, (a) => {
      rl.close();
      resolve(a.trim().toLowerCase());
    });
  });
}

// Suggests one shell command and runs it only after an explicit "y".
// Without a terminal to ask on, it prints the command and runs nothing.
async function cmdSh(task, settings, io) {
  if (!task) {
    io.stderr.write('Usage: morse sh "what you want to do"\n');
    return 2;
  }
  if (!needKey(settings, io)) return 1;
  const client = new Client(settings);
  const pick = await resolveModel(client, settings, io);
  let model = pick.model;
  const shell = process.env.SHELL || (process.platform === 'win32' ? 'powershell' : 'sh');
  const sys =
    `You turn a task into exactly one shell command for ${osName()} using ${shell.split('/').pop()}. ` +
    `Reply with the command only: no explanation, no code fences. Prefer safe, standard tools.`;
  const shMessages = [
    { role: 'system', content: sys },
    { role: 'user', content: task },
  ];
  const shSettings = { ...settings, effort: settings.effort || 'low' };
  let res;
  try {
    res = await client.chat(requestBody(shSettings, model, shMessages));
  } catch (err) {
    if (!pick.fallback || !(err instanceof ApiError) || !LOCKED.has(err.code)) throw err;
    io.stderr.write(dim(`Using ${pick.fallback}. ${UNCENSORED_HINT}\n`, color(io.stderr)));
    model = pick.fallback;
    res = await client.chat(requestBody(shSettings, model, shMessages));
  }
  const command = cleanCommand(res.content);
  if (!command) {
    io.stderr.write('The model gave no command. Try rephrasing.\n');
    return 1;
  }
  io.stdout.write(`${command}\n`);
  if (!io.stdin.isTTY || !io.stderr.isTTY) return 0;
  for (;;) {
    const a = await ask(dim('Run it? [y]es / [e]xplain / [N]o ', color(io.stderr)), io);
    if (a === 'e' || a === 'explain') {
      await streamReply(client, settings, model, [
        { role: 'system', content: 'Explain this shell command in 2 to 4 short lines, and say if anything in it is risky.' },
        { role: 'user', content: command },
      ], io);
      continue;
    }
    if (a !== 'y' && a !== 'yes') return 0;
    return await new Promise((resolve) => {
      const p = spawn(shell, process.platform === 'win32' ? ['-Command', command] : ['-c', command], { stdio: 'inherit' });
      p.on('exit', (code) => resolve(code ?? 1));
      p.on('error', () => resolve(1));
    });
  }
}

const REPL_HELP = `/model <id>   switch model (/model alone shows it)
/models       list models (uncensored first)
/tee on|off   keep requests inside an attested enclave
/think on|off show reasoning
/system <text> set a system prompt for this chat
/clear        start over
/exit         leave (or Ctrl+D)
Nothing here is saved to disk.`;

async function cmdChat(settings, io) {
  if (!needKey(settings, io)) return 1;
  const client = new Client(settings);
  let pick = await resolveModel(client, settings, io);
  let model = pick.model;
  const c = color(io.stderr);
  let messages = settings.system ? [{ role: 'system', content: settings.system }] : [];
  io.stderr.write(dim(`morse ${VERSION} · ${model}${settings.tee ? ' · TEE' : ''} · /help · nothing is saved\n`, c));
  const rl = readline.createInterface({ input: io.stdin, output: io.stderr, terminal: io.stdin.isTTY, historySize: 100 });
  let current = null;
  rl.on('SIGINT', () => {
    if (current) current.abort();
    else {
      io.stderr.write('\n');
      rl.close();
    }
  });
  const prompt = () => rl.setPrompt(color(io.stderr) ? '\x1b[1m›\x1b[22m ' : '> ');
  prompt();
  rl.prompt();
  for await (const line of rl) {
    const text = line.trim();
    if (!text) {
      rl.prompt();
      continue;
    }
    if (text.startsWith('/')) {
      const [cmd, ...args] = text.slice(1).split(/\s+/);
      const arg = args.join(' ');
      if (cmd === 'exit' || cmd === 'quit') break;
      else if (cmd === 'help') io.stderr.write(REPL_HELP + '\n');
      else if (cmd === 'clear') {
        messages = settings.system ? [{ role: 'system', content: settings.system }] : [];
        io.stderr.write('Cleared.\n');
      } else if (cmd === 'model') {
        if (arg) pick = { model: (model = arg), fallback: '' };
        io.stderr.write(`${model}\n`);
      } else if (cmd === 'models') {
        io.stderr.write(formatModels(await client.models(), { color: c, defaultId: model }) + '\n');
      } else if (cmd === 'tee') {
        settings.tee = arg ? arg === 'on' : !settings.tee;
        io.stderr.write(`TEE ${settings.tee ? 'on' : 'off'}\n`);
      } else if (cmd === 'think') {
        settings.think = arg ? arg === 'on' : !settings.think;
        io.stderr.write(`Reasoning ${settings.think ? 'shown' : 'hidden'}\n`);
      } else if (cmd === 'system') {
        messages = messages.filter((m) => m.role !== 'system');
        if (arg) messages.unshift({ role: 'system', content: arg });
        io.stderr.write(arg ? 'System prompt set.\n' : 'System prompt removed.\n');
      } else io.stderr.write(`Unknown command /${cmd}. Type /help.\n`);
      rl.prompt();
      continue;
    }
    messages.push({ role: 'user', content: text });
    current = new AbortController();
    try {
      const out = await replyWithFallback(client, settings, pick, messages, io, { signal: current.signal });
      if (out.model !== model) pick = { model: (model = out.model), fallback: '' };
      messages.push({ role: 'assistant', content: out.res.content });
    } catch (err) {
      messages.pop();
      if (err.name === 'AbortError') io.stderr.write('\n(stopped)\n');
      else fail(err, settings, io);
    } finally {
      current = null;
    }
    rl.prompt();
  }
  messages = [];
  return 0;
}

export { resolveModel, replyWithFallback };

export async function main(argv, io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }) {
  let settings = { isMorse: true };
  try {
    const { flags, rest } = parseArgs(argv);
    settings = { ...resolveSettings(flags), usage: !!flags.usage };
    if (flags.version) {
      io.stdout.write(`${VERSION}\n`);
      return 0;
    }
    if (flags.help || rest[0] === 'help') {
      io.stdout.write(HELP + '\n');
      return 0;
    }
    const [cmd, ...args] = rest;
    switch (cmd) {
      case 'models':
        return await cmdModels(flags, settings, io);
      case 'use':
        return await cmdUse(args[0], settings, io);
      case 'login':
        return await cmdLogin(settings, io);
      case 'logout':
        return cmdLogout(io);
      case 'key':
        return await cmdKey(settings, io);
      case 'sh':
        return await cmdSh(args.join(' '), settings, io);
      case 'chat':
        return await cmdChat(settings, io);
      default: {
        const piped = await readStdin(io.stdin);
        const prompt = rest.join(' ').trim();
        if (!prompt && !piped.trim()) {
          if (io.stdin.isTTY) return await cmdChat(settings, io);
          io.stdout.write(HELP + '\n');
          return 2;
        }
        const full = piped.trim() ? (prompt ? `${prompt}\n\n${piped}` : piped) : prompt;
        return await cmdAsk(full, settings, io);
      }
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`${err.message}\n`);
      return 2;
    }
    if (err && err.message === 'cancelled') return 130;
    return fail(err, settings, io);
  }
}

