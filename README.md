# DevBridge

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20.12-brightgreen.svg)](package.json)
[![Docker](https://img.shields.io/badge/docker-ready-2496ED.svg?logo=docker&logoColor=white)](Dockerfile)

A local server that exposes the Claude Code CLI as an OpenAI-compatible API,
so tools built on the OpenAI or Anthropic SDK can use your Claude
subscription by changing only the base URL.

![DevBridge intro](docs/intro.gif)

Full narrated video: [`docs/intro.mp4`](docs/intro.mp4)

## Features

- **Three API formats:** OpenAI Chat Completions (`/v1/chat/completions`),
  OpenAI Responses (`/v1/responses`) and Anthropic Messages (`/v1/messages`).
- **Streaming** on all three, with token usage.
- **Tool calling:** the model proposes calls, your code runs them.
- **Structured output:** `json_schema` (enforced) and `json_object`.
- **Image input:** base64 data URIs or URLs.
- **No setup in the client:** no custom headers, any API key value.
- **Real error codes:** 401 not signed in, 404 unknown model, 429 rate limit.
- **Dashboard:** browser sign-in, live sessions, plan usage.
- **Sandboxed:** no file access, no shell, no host tools or settings, on
  every request with no opt-out.

## Quick start

```bash
git clone https://github.com/dev-mian-zubair/devbridge.git
cd devbridge
npm install
npm start
```

1. Open `http://127.0.0.1:3000/` and click **Sign In** (once).
2. Send a request:

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{ "model": "sonnet", "messages": [{ "role": "user", "content": "say OK" }] }'
```

Models: any name Claude Code accepts. Use an alias (`opus`, `sonnet`,
`haiku`, `fable`) for the latest of each family, or a full id such as
`claude-sonnet-5-5`.

### Docker

```bash
docker build -t devbridge .
docker run -d --name devbridge \
  -p 127.0.0.1:3000:3000 \
  -v devbridge-claude-config:/data/.claude \
  devbridge
```

Keep the `127.0.0.1:` prefix on the port: it is what keeps the server off
your network. The volume keeps you signed in across restarts.

## Examples

Runnable examples live in [`examples/`](examples).

[![OpenAI SDK](https://img.shields.io/badge/OpenAI_SDK-000000?logo=openai&logoColor=white)](examples/basic-http)
[![Vercel AI SDK](https://img.shields.io/badge/Vercel_AI_SDK-000000?logo=vercel&logoColor=white)](examples/vercel-ai-sdk)
[![LangChain](https://img.shields.io/badge/LangChain-1C3C3C?logo=langchain&logoColor=white)](examples/langchain)
[![deepagents](https://img.shields.io/badge/deepagents-3776AB?logo=python&logoColor=white)](examples/deepagents)
[![CrewAI](https://img.shields.io/badge/CrewAI-FF5A1F?logoColor=white)](examples/crewai)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-6E56CF?logoColor=white)](examples/openclaw)

**OpenAI SDK**

```js
import OpenAI from 'openai'

const client = new OpenAI({ baseURL: 'http://127.0.0.1:3000/v1', apiKey: 'unused' })

const chat = await client.chat.completions.create({
  model: 'sonnet',
  messages: [{ role: 'user', content: 'Reply with exactly one word: OK' }],
})

const response = await client.responses.create({ model: 'sonnet', input: 'Say OK' })
```

**Anthropic SDK**

```js
import Anthropic from '@anthropic-ai/sdk'

const client = new Anthropic({ baseURL: 'http://127.0.0.1:3000', apiKey: 'unused' })

const message = await client.messages.create({
  model: 'sonnet',
  max_tokens: 100,
  messages: [{ role: 'user', content: 'Say OK' }],
})
```

**Python (LangChain, deepagents)**

```python
from langchain_openai import ChatOpenAI

model = ChatOpenAI(base_url="http://127.0.0.1:3000/v1", api_key="unused", model="sonnet")
```

Framework notes:

- **deepagents:** pass a `ChatOpenAI` instance; the `"openai:..."` string
  shorthand ignores a custom base URL.
- **CrewAI:** use `model="openai/sonnet"`, not `"sonnet"`.
- **LiteLLM, Open WebUI:** set `api_base` to `http://<host>:3000/v1`. From
  another container, also set `TRUSTED_HOSTS` (below).

## API

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses (stateless) |
| `POST /v1/messages` | Anthropic Messages |
| `GET /v1/models`, `GET /v1/models/{id}` | Model list (aliases and current full ids; other valid names work too) |
| `GET /api/limits` | Plan usage as last reported by the CLI |

**Supported request fields:** `model`, `messages` / `input`, `stream`,
`tools`, `tool_choice`, `stop`, `response_format` (`json_schema`,
`json_object`), `reasoning_effort`, `max_tokens` /
`max_completion_tokens` / `max_output_tokens`, image parts.

**Accepted and ignored:** `temperature`, `top_p`, `seed`, penalties,
`logit_bias`, `user`, `metadata`, `store`.

**Rejected (400):** `n > 1`, `logprobs: true`, audio and file content,
`functions` / `function_call`, built-in tools such as web search,
`previous_response_id`.

**Optional headers:**

| Header | Effect |
|---|---|
| `X-Session-Id` | Groups a conversation's turns in the dashboard and runs them one at a time. Without it, each request gets its own session. |
| `X-Project-Path` | Working directory for the CLI process. Defaults to a temp directory. |

**Errors** use OpenAI's shape, `{"error": {"message", "type", "param", "code"}}`
(Anthropic's shape on `/v1/messages`):

| Status | Meaning |
|---|---|
| 400 | Invalid request |
| 401 | Server is not signed in to Claude |
| 404 | Unknown model or endpoint |
| 413 | Body over `BODY_LIMIT` |
| 429 | Subscription rate limit or quota |
| 503 | Session busy, or Anthropic overloaded |
| 504 | Turn exceeded `EXEC_TIMEOUT_MS` |

## Configuration

Set these in the environment, or copy [`.env.example`](.env.example) to
`.env`, which `npm start` and Docker Compose both read. A variable set in the
environment wins over `.env`; Compose always sets `HOST`, `PORT` and
`CLAUDE_CONFIG_DIR` itself.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where the CLI keeps its sign-in |
| `EXEC_TIMEOUT_MS` | `120000` | Max time for one turn |
| `BODY_LIMIT` | `25mb` | Max request body size |
| `TRUSTED_HOSTS` | *(empty)* | Extra hostnames allowed besides loopback, comma-separated. Never a wildcard. |

## Limitations

DevBridge is for building and testing an integration. It is not a faithful
stand-in for the production model API: a prompt or eval result that passes
through it may not hold against the real API.

- **Chat history is flattened.** The whole conversation is sent to the
  model as one transcript, not as real alternating turns.
- **No sampling controls.** `temperature`, `top_p` and `seed` have no
  effect.
- **Thinking cannot be switched off.** The model decides when to reason,
  and that reasoning counts against `max_tokens`: a small cap can return
  empty text with `finish_reason: "length"`.
- **A small residual prompt.** Your system prompt replaces Claude Code's
  and is sent as is, but the CLI still puts a one-line agent identity in
  front of it and adds environment details and the date (under 700
  tokens). A request with no system prompt gets a short default one.
- **No transcripts are kept**, but requests are not private from the
  model provider: they go to Anthropic under the signed-in account.
- **No embeddings.**
- **No reasoning output:** no thinking blocks or reasoning items.
- **`/v1/responses` is stateless:** send the full conversation each time.
- **Structured output streams as one chunk**, not token by token.
- **Image URLs are fetched by Anthropic** and are often refused; base64
  always works.
- **`tool_choice: "required"` is best effort**, not guaranteed.
- **Single user, single host.** No API-key check, no concurrency cap, no
  shared state across replicas.
- **Usage policy.** Claude subscriptions are for individual use; do not
  serve other people through one. See
  [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance).

## Development

```bash
npm test
```

Source layout: `src/chatTurn.js` is the shared request path,
`src/routes/` holds one file per API format, and `src/claudeCliRunner.js`
spawns the CLI.

## License

[MIT](LICENSE)
