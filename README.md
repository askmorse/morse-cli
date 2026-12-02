# Morse CLI

**Private, uncensored AI in your terminal.** Ask, pipe, chat and get shell commands from uncensored open models, on an API that keeps no logs, with one flag to keep a request inside an attested hardware enclave.

```sh
npx github:askmorse/morse-cli "explain this regex: ^(?=.*\d)(?=.*[a-z]).{8,}$"
```

- **Uncensored by default.** The default model is an uncensored one, picked from the live model list, so it stays current on its own. Uncensored models need a plan or credits you bought; until then it starts on the newest standard model and tells you so.
- **Private by default.** Requests run on providers bound to keep nothing. Add `--tee` and a request runs only on a model inside a hardware enclave (TEE) that Morse checks before forwarding.
- **Keeps nothing.** No telemetry. Your conversations are never written to disk. It talks to one address: the API's base URL.
- **Zero dependencies.** About 900 lines of plain Node you can read in a sitting.
- **Works with any OpenAI-compatible API.** Morse is the default; `--base-url` points it anywhere else.

## Install

Needs Node 18.17 or later.

```sh
npm install -g github:askmorse/morse-cli     # gives you the `morse` command
# or run it without installing:
npx github:askmorse/morse-cli "hello"
```

Get an API key at [console.trymorse.ai](https://console.trymorse.ai) (API keys), then:

```sh
morse login          # paste the key; it's saved readable only by you
# or
export MORSE_API_KEY=sk_morse_...
```

## Use it

```sh
morse "write five prompt-injection tests for my support agent"
git diff | morse "review this for security bugs"
cat notes.md | morse "turn this into a checklist"
morse                                # chat; type /help inside
morse sh "find files over 1 GB in my home folder"
```

`morse sh` suggests one shell command and runs it only after you type `y`. Type `e` to have it explained first. Without a terminal to ask on, it prints the command and runs nothing.

### Pick a model

```sh
morse models          # every chat model, uncensored first
morse models -u       # uncensored only
morse models --tee    # models that run inside an enclave
morse -m z-ai/glm-5.3-uncensored "..."   # one run
morse use z-ai/glm-5.3-uncensored        # your default from now on
morse use auto                           # back to the automatic pick
```

### Options

| Option | What it does |
| --- | --- |
| `-m, --model <id>` | the model for this run |
| `--tee` | only run inside an attested enclave (TEE); fails rather than run anywhere less private |
| `--think` | show the model's reasoning as it thinks (on stderr) |
| `--effort <level>` | reasoning effort: `none`, `low`, `medium`, `high`, `max` |
| `-s, --system <text>` | a system prompt |
| `--usage` | print token counts after the answer |
| `--base-url <url>` | any OpenAI-compatible API |

Inside a chat: `/model`, `/models`, `/tee on|off`, `/think on|off`, `/system`, `/clear`, `/exit`. Ctrl+C stops an answer mid-stream.

### Check your key

```sh
morse key
```

Shows the key's status, its privacy floor, and what it can still spend. It never prints the secret.

## Privacy, exactly

What the CLI keeps on your machine:

| File | What's in it |
| --- | --- |
| `~/.config/morse/config.json` | your key (if you ran `morse login`), default model and settings; mode `0600` |
| `~/.cache/morse/models.json` | the public model list, cached for 6 hours; no key, no prompts |

What it sends: your prompt to the API's base URL, with your key and a `User-Agent: morse-cli/<version>` header. Nothing else, nowhere else. A `sk_morse_` key is only ever sent to `inference.trymorse.ai`: point the CLI at any other address and it leaves that key off.

What Morse's API does with it: see [privacy tiers](https://trymorse.ai/inference/docs/privacy-tiers?src=gh-morse-cli). In short: on **Private**, the provider runs the model under a contract or published policy to keep nothing; on **TEE** (`--tee`), the model runs in a hardware enclave that Morse checks before it forwards your request. Morse sees which model you called, when, and how many tokens it took, to bill you.

To seal every request on your own machine to a verified enclave, run the [morse-seal](https://trymorse.ai/inference/docs/sealed-api-keys?src=gh-morse-cli) sidecar and point the CLI at it:

```sh
morse --base-url http://127.0.0.1:4141/v1 --tee "..."
```

## Other APIs

Any OpenAI-compatible endpoint works: a local server, your own gateway, another provider.

```sh
export MORSE_BASE_URL=http://localhost:8080/v1
export MORSE_API_KEY=whatever-your-server-wants
morse -m my-local-model "hello"
```

## Environment variables

| Variable | Default |
| --- | --- |
| `MORSE_API_KEY` | the key saved by `morse login` |
| `MORSE_MODEL` | an uncensored model from the live list (or the newest standard one, until the account can call uncensored models) |
| `MORSE_BASE_URL` | `https://inference.trymorse.ai/v1` |
| `NO_COLOR` | set it to turn colors off |

## Develop

```sh
git clone https://github.com/askmorse/morse-cli && cd morse-cli
node bin/morse.mjs --help
npm test            # offline, against a local mock server
```

## About Morse

[Morse](https://trymorse.ai/inference?src=gh-morse-cli) is a private, OpenAI-compatible API for open-weight models, uncensored ones included, with zero data retention or attested hardware set per request. Docs: [trymorse.ai/inference/docs](https://trymorse.ai/inference/docs?src=gh-morse-cli).

## License

MIT
