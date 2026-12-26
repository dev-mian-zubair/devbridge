import { describe, it, expect, vi } from 'vitest'
import http from 'node:http'
import os from 'node:os'
import express from 'express'
import request from 'supertest'
import { createChatCompletionsRouter } from '../src/routes/chatCompletions.js'
import { createChatTurns, stripJsonFence } from '../src/chatTurn.js'
import { createTurnSessions } from '../src/turnSessions.js'
import { createTurnEvents } from '../src/turnEvents.js'

// kill() here is a plain spy, not an auto-reject: a real killed process
// takes a moment to actually exit, and tests that care about that gap
// (the session lock isn't released until the raw promise settles) drive
// `reject` themselves to simulate the process's own 'close' event firing.
function fakeRunner() {
  const pending = []
  return {
    pending,
    runTurn(opts) {
      let resolve, reject
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      const kill = vi.fn()
      const claudeSessionId = opts.claudeSessionId ?? 'generated-uuid'
      pending.push({ opts, resolve, reject, kill, claudeSessionId })
      return { promise, kill, claudeSessionId }
    },
  }
}

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function parseSseEvents(text) {
  return text
    .split('\n\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length))
}

function outcome(overrides = {}) {
  return {
    text: 'Hi there!',
    usage: { input_tokens: 2, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 4 },
    totalCostUsd: 0.01,
    claudeSessionId: 'claude-uuid-1',
    isError: false,
    stopReason: 'end_turn',
    subtype: 'success',
    model: 'claude-opus-5-5',
    ...overrides,
  }
}

function appWith(runner, {
  timeoutMs = 1000,
  events = createTurnEvents(),
  sessions = createTurnSessions(() => ({ isDirectory: () => true }), events),
} = {}) {
  const app = express()
  app.use(express.json())
  app.use(createChatCompletionsRouter({ sessions, runner, timeoutMs, events }))
  return { app, sessions, events }
}

async function waitForPending(runner, count = 1) {
  await vi.waitUntil(() => runner.pending.length >= count, { timeout: 2000 })
}

describe('POST /v1/chat/completions', () => {
  it('returns the reply, model, and finish_reason once the runner resolves', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hello' }],
    })
    const [res] = await Promise.all([
      reqPromise,
      waitForPending(runner).then(() => runner.pending[0].resolve(outcome())),
    ])
    expect(res.status).toBe(200)
    expect(res.body.object).toBe('chat.completion')
    expect(res.body.model).toBe('claude-opus-5-5')
    expect(res.body.choices[0].message).toEqual({ role: 'assistant', content: 'Hi there!', refusal: null })
    expect(res.body.choices[0].finish_reason).toBe('stop')
  })

  it('a tool_use outcome produces a tool_calls response with finish_reason tool_calls', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [{ role: 'user', content: 'weather in paris?' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
    })
    const [res] = await Promise.all([
      reqPromise,
      waitForPending(runner).then(() => runner.pending[0].resolve(outcome({
        text: '', stopReason: 'tool_use', toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"location":"Paris"}' }],
      }))),
    ])
    expect(res.status).toBe(200)
    expect(res.body.choices[0].finish_reason).toBe('tool_calls')
    expect(res.body.choices[0].message.tool_calls).toEqual([
      { id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"location":"Paris"}' } },
    ])
    expect(res.body.choices[0].message.content).toBeNull()
  })

  it('preserves preamble text in the non-streaming tool_calls response, instead of discarding it (security review #6)', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [{ role: 'user', content: 'weather in paris?' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
    })
    const [res] = await Promise.all([
      reqPromise,
      waitForPending(runner).then(() => runner.pending[0].resolve(outcome({
        text: 'Let me check the weather.', stopReason: 'tool_use',
        toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"location":"Paris"}' }],
      }))),
    ])
    expect(res.body.choices[0].message.content).toBe('Let me check the weather.')
    expect(res.body.choices[0].message.tool_calls).toHaveLength(1)
  })

  it('maps usage into prompt_tokens/completion_tokens/total_tokens', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hello' }],
    })
    const [res] = await Promise.all([
      reqPromise,
      waitForPending(runner).then(() => runner.pending[0].resolve(outcome())),
    ])
    expect(res.body.usage).toEqual({
      prompt_tokens: 12, completion_tokens: 4, total_tokens: 16,
      prompt_tokens_details: { cached_tokens: 10 },
    })
  })

  it('passes the last message content, projectPath, model, and systemPrompt to the runner', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1',
      projectPath: '/app/workspace/proj',
      model: 'opus',
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ack' },
        { role: 'user', content: 'hello' },
      ],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    runner.pending[0].resolve(outcome())
    await reqPromise

    expect(runner.pending[0].opts.content).toBe('User: first\n\nAssistant: ack\n\nUser: hello')
    expect(runner.pending[0].opts.projectPath).toBe('/app/workspace/proj')
    expect(runner.pending[0].opts.model).toBe('opus')
    expect(runner.pending[0].opts.systemPrompt).toBe('Be terse.')
  })

  describe('X-Session-Id / X-Project-Path headers', () => {
    it('accepts sessionId and projectPath via headers when the body omits them entirely', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions')
        .set('X-Session-Id', 's1')
        .set('X-Project-Path', '/app/workspace/proj')
        .send({ messages: [{ role: 'user', content: 'hello' }] })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.status).toBe(200)
      expect(runner.pending[0].opts.projectPath).toBe('/app/workspace/proj')
    })

    it('prefers header values over body fields when both are present', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      // The body's projectPath is relative (would 400 on its own); the header's
      // absolute path should be the one actually used.
      const reqPromise = request(app).post('/v1/chat/completions')
        .set('X-Session-Id', 's1')
        .set('X-Project-Path', '/app/workspace/proj')
        .send({ sessionId: 's-from-body', projectPath: 'relative/path', messages: [{ role: 'user', content: 'hi' }] })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.status).toBe(200)
      expect(runner.pending[0].opts.projectPath).toBe('/app/workspace/proj')
    })

    it('runs a request that names no session at all under a generated id of its own (what a stock OpenAI client sends)', async () => {
      const runner = fakeRunner()
      const { app, sessions } = appWith(runner)
      const first = request(app).post('/v1/chat/completions').send({ messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
      const second = request(app).post('/v1/chat/completions').send({ messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
      // Both are in flight at once: neither waits on, nor is refused by, the other's session lock.
      await waitForPending(runner, 2)
      runner.pending[0].resolve(outcome())
      runner.pending[1].resolve(outcome())
      const [a, b] = await Promise.all([first, second])
      expect(a.status).toBe(200)
      expect(b.status).toBe(200)
      const ids = sessions.list().map((x) => x.sessionId)
      expect(ids).toHaveLength(2)
      expect(ids.every((id) => id.startsWith('anon-'))).toBe(true)
      expect(new Set(ids).size).toBe(2)
    })

    it('still rejects a sessionId that is given but is not a string', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({ sessionId: 42, messages: [{ role: 'user', content: 'hi' }] })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('keeps only the most recent generated sessions, so requests without a session id cannot grow the store without bound', async () => {
      const runner = fakeRunner()
      const events = createTurnEvents()
      const sessions = createTurnSessions(() => ({ isDirectory: () => true }), events)
      const removed = []
      events.subscribe((e) => { if (e.type === 'session:remove') removed.push(e.sessionId) })
      const app = express()
      app.use(express.json())
      app.use(createChatCompletionsRouter({ sessions, runner, timeoutMs: 1000, events, turns: createChatTurns({ sessions, runner, timeoutMs: 1000, events, maxAnonymousSessions: 2 }) }))
      for (let i = 0; i < 4; i += 1) {
        const pending = request(app).post('/v1/chat/completions').send({ messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
        await waitForPending(runner, i + 1)
        runner.pending[i].resolve(outcome())
        await pending
        await flushMicrotasks()
      }
      expect(sessions.list()).toHaveLength(2)
      expect(removed).toHaveLength(2)
    })

    describe('named sessions are bounded too', () => {
      function boundedApp(maxNamedSessions) {
        const runner = fakeRunner()
        const events = createTurnEvents()
        const sessions = createTurnSessions(() => ({ isDirectory: () => true }), events)
        const app = express()
        app.use(express.json())
        app.use(createChatCompletionsRouter({ sessions, runner, timeoutMs: 1000, events, turns: createChatTurns({ sessions, runner, timeoutMs: 1000, events, maxNamedSessions }) }))
        let started = 0
        const begin = async (id) => {
          const response = request(app).post('/v1/chat/completions').set('X-Session-Id', id).send({ messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
          await waitForPending(runner, ++started)
          const turn = runner.pending[started - 1]
          return async () => { turn.resolve(outcome()); await response; await flushMicrotasks() }
        }
        return { begin, ids: () => sessions.list().map((s) => s.sessionId).sort() }
      }

      it('forgets the least recently used one past the limit', async () => {
        const { begin, ids } = boundedApp(2)
        for (const id of ['a', 'b', 'a', 'c']) await (await begin(id))()
        expect(ids()).toEqual(['a', 'c'])
      })

      it('never forgets one whose turn is still running', async () => {
        const { begin, ids } = boundedApp(1)
        const finishA = await begin('a')
        await (await begin('b'))()
        expect(ids()).toEqual(['a'])
        await finishA()
        expect(ids()).toEqual(['a'])
      })
    })

    it('defaults projectPath to a fixed temp directory when sessionId is given but projectPath is omitted entirely', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.projectPath).toBe(os.tmpdir())
    })

    it('does not override an explicitly given projectPath with the default', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.projectPath).toBe('/app/workspace/proj')
    })
  })

  describe('coding mode is fully locked out', () => {
    it('never passes agentMode to the runner, even when X-Agent-Mode: coding is sent (guarantee: no client can ever reach coding mode)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions')
        .set('X-Agent-Mode', 'coding')
        .send({ sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }] })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.agentMode).toBeUndefined()
    })

    it('ignores any other X-Agent-Mode value too', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions')
        .set('X-Agent-Mode', 'bogus')
        .send({ sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }] })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.agentMode).toBeUndefined()
    })
  })

  it('returns 400 for a request missing a non-empty messages array', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
    expect(res.headers['x-should-retry']).toBe('false')
  })

  it('returns 400 for a last message with empty string content', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: '' }],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
  })

  it('flattens an OpenAI-style content-part array into plain text', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }] }],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    runner.pending[0].resolve(outcome())
    await reqPromise
    expect(runner.pending[0].opts.content).toBe('User: hello world')
  })

  it('returns 400 instead of crashing for a null entry in the messages array', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [null],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
  })

  it('returns 400 instead of crashing for a tool_calls entry missing function', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] },
      ],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
  })

  it('returns 400 for a tool message missing tool_call_id', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [{ role: 'tool', content: 'result' }],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
  })

  it('returns 400 for a content part it cannot carry (audio, files) instead of silently dropping it (anti-goal)', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'transcribe' }, { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] },
      ],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
    expect(runner.pending).toHaveLength(0)
  })

  describe('image input', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='

    it('hands image_url parts to the runner as image sources, with numbered markers left in the transcript', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const pending = request(app).post('/v1/chat/completions').send({
        sessionId: 's1',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: png } }] },
          { role: 'assistant', content: 'A cat.' },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/dog.jpg' } }, { type: 'text', text: ' And this?' }] },
        ],
      }).then((r) => r)
      await waitForPending(runner)
      const { content, images } = runner.pending[0].opts
      expect(images).toEqual([
        { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
        { type: 'url', url: 'https://example.com/dog.jpg' },
      ])
      expect(content).toContain('User: What is this? [image 1]')
      expect(content).toContain('User: [image 2] And this?')
      runner.pending[0].resolve(outcome())
      expect((await pending).status).toBe(200)
    })

    it('passes no images for a text-only request', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const pending = request(app).post('/v1/chat/completions').send({ sessionId: 's1', messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
      await waitForPending(runner)
      expect(runner.pending[0].opts.images).toEqual([])
      expect(runner.pending[0].opts.content).toBe('User: hi')
      runner.pending[0].resolve(outcome())
      await pending
    })

    it.each([
      ['an image on an assistant message', [{ role: 'assistant', content: [{ type: 'image_url', image_url: { url: png } }] }, { role: 'user', content: 'hi' }]],
      ['a data URI that is not a supported image type', [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,AAAA' } }] }]],
      ['a URL that is neither http(s) nor a data URI', [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'file:///etc/passwd' } }] }]],
      ['an image_url part with no url', [{ role: 'user', content: [{ type: 'image_url' }] }]],
    ])('rejects %s with a 400', async (_name, messages) => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({ sessionId: 's1', messages })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
      expect(runner.pending).toHaveLength(0)
    })
  })

  it('rejects a model value with characters outside a safe alias charset', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', model: 'opus; rm -rf /',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
  })

  it('accepts a single stop string, normalizing it into stopSequences', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', stop: 'STOP',
      messages: [{ role: 'user', content: 'hi' }],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    expect(runner.pending[0].opts.stopSequences).toEqual(['STOP'])
  })

  it('accepts an array of up to 4 stop strings', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', stop: ['A', 'B', 'C', 'D'],
      messages: [{ role: 'user', content: 'hi' }],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    expect(runner.pending[0].opts.stopSequences).toEqual(['A', 'B', 'C', 'D'])
  })

  it('rejects more than 4 stop strings', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', stop: ['A', 'B', 'C', 'D', 'E'],
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(400)
  })

  it('rejects an empty string in stop', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', stop: [''],
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(400)
  })

  it('rejects a stop string containing a NUL byte', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', stop: 'bad\u0000stop',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(400)
  })

  it('rejects a system message containing a NUL byte', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj',
      messages: [{ role: 'system', content: 'be\u0000 terse' }, { role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_request_error')
  })

  it('treats stream as streaming only when it is exactly boolean true', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', stream: 'true',
      messages: [{ role: 'user', content: 'hi' }],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    runner.pending[0].resolve(outcome())
    const res = await reqPromise
    expect(res.headers['content-type']).toMatch(/json/)
    expect(res.body.object).toBe('chat.completion')
  })

  it('returns 400 for a relative or missing projectPath instead of crashing', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: 'relative/path', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.type).toBe('invalid_project_path')
    expect(res.headers['x-should-retry']).toBe('false')
  })

  it('returns 409 when sessionId is reused with a different projectPath', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const first = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/a', messages: [{ role: 'user', content: 'hi' }],
    })
    first.catch(() => {})
    await waitForPending(runner)
    runner.pending[0].resolve(outcome())
    await first

    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/b', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(409)
    expect(res.body.error.type).toBe('session_conflict')
    expect(res.headers['x-should-retry']).toBe('false')
  })

  it('returns 503 with a Retry-After header when a second request for the same session arrives while a turn is in flight', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const first = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    })
    first.catch(() => {})
    await waitForPending(runner)
    const second = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'again' }],
    })
    expect(second.status).toBe(503)
    expect(second.body.error.type).toBe('session_busy')
    expect(second.headers['retry-after']).toBeDefined()
    runner.pending[0].resolve(outcome())
    await first
  })

  it('returns 500 server_error with the real error message when the runner rejects unexpectedly', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    runner.pending[0].reject(new Error('claude CLI exited with code 127: command not found'))
    const res = await reqPromise
    expect(res.status).toBe(500)
    expect(res.body.error.type).toBe('server_error')
    expect(res.body.error.message).toMatch(/exited with code 127/)
  })

  it.each([
    ['authentication_failed', null, 401, 'authentication_error', 'not_signed_in', 'false'],
    ['model_not_found', 404, 404, 'invalid_request_error', 'model_not_found', 'false'],
    ['rate_limit', 429, 429, 'rate_limit_error', 'rate_limit_exceeded', undefined],
    ['billing_error', null, 429, 'insufficient_quota', 'insufficient_quota', 'false'],
    ['overloaded', 529, 503, 'server_error', 'overloaded', undefined],
    [null, 429, 429, 'rate_limit_error', 'rate_limit_exceeded', undefined],
  ])('maps a turn that failed with %s (upstream status %s) to HTTP %i %s', async (errorKind, apiErrorStatus, status, type, code, shouldRetry) => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, subtype: 'success', text: 'upstream said no', errorKind, apiErrorStatus }))
    const res = await reqPromise
    expect(res.status).toBe(status)
    expect(res.body.error).toEqual(expect.objectContaining({ type, code }))
    expect(res.body.error).toHaveProperty('param')
    expect(res.headers['x-should-retry']).toBe(shouldRetry)
  })

  it('tells the caller how to fix a signed-out server, and names the model parameter for an unknown model', async () => {
    for (const [errorKind, expected] of [['authentication_failed', /Sign In/], ['model_not_found', /upstream said no/]]) {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({ sessionId: 's1', messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
      await waitForPending(runner)
      runner.pending[0].resolve(outcome({ isError: true, subtype: 'success', text: 'upstream said no', errorKind }))
      const res = await reqPromise
      expect(res.body.error.message).toMatch(expected)
      if (errorKind === 'model_not_found') expect(res.body.error.param).toBe('model')
    }
  })

  it('keeps the latest plan-usage reading and publishes it to the dashboard as it arrives', async () => {
    const runner = fakeRunner()
    const events = createTurnEvents()
    const sessions = createTurnSessions(() => ({ isDirectory: () => true }), events)
    const turns = createChatTurns({ sessions, runner, timeoutMs: 1000, events })
    const published = []
    events.subscribe((e) => { if (e.type === 'limits:update') published.push(e.rateLimit) })
    const app = express()
    app.use(express.json())
    app.use(createChatCompletionsRouter({ sessions, runner, timeoutMs: 1000, events, turns }))
    expect(turns.rateLimit()).toBeNull()
    const pending = request(app).post('/v1/chat/completions').send({ messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].opts.onRateLimit({ status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.74 } } })
    runner.pending[0].resolve(outcome())
    await pending
    expect(turns.rateLimit()).toEqual(expect.objectContaining({ status: 'allowed', observedAt: expect.any(Number) }))
    expect(published).toHaveLength(1)
    expect(published[0].unifiedWindows.seven_day.utilization).toBe(0.74)
  })

  it('sends Retry-After on a rate-limited turn when the CLI reported when the limit resets', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({ sessionId: 's1', messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].opts.onRateLimit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 120 })
    runner.pending[0].resolve(outcome({ isError: true, subtype: 'success', text: 'limit reached', errorKind: 'rate_limit' }))
    const res = await reqPromise
    expect(res.status).toBe(429)
    const retryAfter = Number(res.headers['retry-after'])
    expect(retryAfter).toBeGreaterThan(100)
    expect(retryAfter).toBeLessThanOrEqual(120)
  })

  it('never reports the CLI\'s "success" subtype as an error code', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({ sessionId: 's1', messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, subtype: 'success', text: 'boom' }))
    const res = await reqPromise
    expect(res.status).toBe(500)
    expect(res.body.error).toEqual({ message: 'boom', type: 'assistant_error', param: null, code: null })
  })

  it('returns 500 with type assistant_error when the turn itself reports an error', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner)
    const reqPromise = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    })
    reqPromise.catch(() => {})
    await waitForPending(runner)
    runner.pending[0].resolve(outcome({ isError: true, subtype: 'error_during_execution', text: 'boom' }))
    const res = await reqPromise
    expect(res.status).toBe(500)
    expect(res.body.error.type).toBe('assistant_error')
    expect(res.headers['x-should-retry']).toBe('false')
  })

  it('returns 504 and kills the runner after a timeout; the session is usable again once the kill actually completes', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner, { timeoutMs: 50 })
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(504)
    expect(res.headers['x-should-retry']).toBeUndefined()
    expect(runner.pending[0].kill).toHaveBeenCalled()

    // The killed process's own 'close' event firing — simulated here —
    // is what actually settles the raw promise and releases the lock.
    runner.pending[0].reject(new Error('process killed'))
    await flushMicrotasks()

    const retry = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi again' }],
    })
    retry.catch(() => {})
    await waitForPending(runner, 2)
    runner.pending[1].resolve(outcome())
    const retryRes = await retry
    expect(retryRes.status).toBe(200)
  })

  it('keeps the session locked until the killed process actually exits, even though the client already got a 504', async () => {
    const runner = fakeRunner()
    const { app } = appWith(runner, { timeoutMs: 50 })
    const res = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(504)

    // A retry sent before the underlying process has actually exited must
    // not be allowed to --resume the same CLI session concurrently.
    const tooSoon = await request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'too soon' }],
    })
    expect(tooSoon.status).toBe(503)

    runner.pending[0].reject(new Error('process killed'))
    await flushMicrotasks()

    const afterExit = request(app).post('/v1/chat/completions').send({
      sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'now' }],
    })
    afterExit.catch(() => {})
    await waitForPending(runner, 2)
    runner.pending[1].resolve(outcome())
    expect((await afterExit).status).toBe(200)
  })

  describe('OpenAI API compatibility', () => {
    it('includes refusal: null on the message and logprobs: null on the choice', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.body.choices[0].message).toEqual({ role: 'assistant', content: 'Hi there!', refusal: null })
      expect(res.body.choices[0].logprobs).toBeNull()
    })

    it('includes usage.prompt_tokens_details.cached_tokens from cache_read_input_tokens', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.body.usage.prompt_tokens_details).toEqual({ cached_tokens: 10 })
    })

    it('treats a developer-role message the same as system for the prompt', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'developer', content: 'Be terse.' }, { role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      await reqPromise
      expect(runner.pending[0].opts.systemPrompt).toBe('Be terse.')
    })

    it('rejects a request with a non-empty functions array (deprecated alias of tools)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', functions: [{ name: 'f' }],
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('accepts a request with tools and tool_choice auto', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'weather in paris?' }],
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
        tool_choice: 'auto',
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.tools).toEqual([{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }])
    })


    it('rejects a tool with a NUL byte in its name with 400 (Review Focus)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'bad\0name' } }],
      })
      expect(res.status).toBe(400)
      expect(runner.pending).toHaveLength(0)
    })

    it('rejects a tool name containing characters that could inject an extra --allowedTools permission rule (security)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'evil, Bash' } }],
      })
      expect(res.status).toBe(400)
      expect(runner.pending).toHaveLength(0)
    })

    it('rejects a tool name containing parentheses (could be parsed as a scoped permission pattern)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather(evil)' } }],
      })
      expect(res.status).toBe(400)
      expect(runner.pending).toHaveLength(0)
    })

    it('accepts a tool name using only the safe OpenAI function-name charset', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather-v2_final' } }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.tools).toEqual([{ type: 'function', function: { name: 'get_weather-v2_final' } }])
    })

    it('rejects a tools array with duplicate function names', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { type: 'function', function: { name: 'get_weather' } },
          { type: 'function', function: { name: 'get_weather' } },
        ],
      })
      expect(res.status).toBe(400)
      expect(runner.pending).toHaveLength(0)
    })

    it('accepts tool_choice "required" with a non-empty tools array, passing requireToolUse through', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
        tool_choice: 'required',
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.requireToolUse).toBe(true)
      expect(runner.pending[0].opts.forcedToolName).toBeUndefined()
    })

    it('rejects tool_choice "required" with no tools given', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tool_choice: 'required',
      })
      expect(res.status).toBe(400)
    })

    it('accepts a forced named-tool tool_choice object, passing forcedToolName through', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { type: 'function', function: { name: 'get_weather' } },
          { type: 'function', function: { name: 'get_time' } },
        ],
        tool_choice: { type: 'function', function: { name: 'get_time' } },
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.requireToolUse).toBe(true)
      expect(runner.pending[0].opts.forcedToolName).toBe('get_time')
    })

    it('rejects a forced named-tool tool_choice naming a tool not present in tools', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
        tool_choice: { type: 'function', function: { name: 'nonexistent' } },
      })
      expect(res.status).toBe(400)
    })

    it('tool_choice "none" does not pass tools through to the runner, even if tools is non-empty', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
        tool_choice: 'none',
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.tools).toBeFalsy()
    })

    it('passes the full serialized history, not just the last message, to the runner', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'ack' },
          { role: 'user', content: 'second' },
        ],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending[0].opts.content).toBe('User: first\n\nAssistant: ack\n\nUser: second')
    })

    it('accepts a request whose last message is a tool result (Review Focus: no longer requires text as the last message)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        messages: [
          { role: 'user', content: 'weather?' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
        ],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(runner.pending).toHaveLength(1)
    })

    it('rejects a request with n greater than 1', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', n: 2, messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('passes max_tokens / max_completion_tokens to the runner as the output cap, the newer name winning', async () => {
      for (const [fields, expected] of [[{ max_tokens: 100 }, 100], [{ max_completion_tokens: 50 }, 50], [{ max_tokens: 100, max_completion_tokens: 50 }, 50], [{}, undefined]]) {
        const runner = fakeRunner()
        const { app } = appWith(runner)
        const reqPromise = request(app).post('/v1/chat/completions').send({ sessionId: 's1', ...fields, messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
        await waitForPending(runner)
        expect(runner.pending[0].opts.maxOutputTokens).toBe(expected)
        runner.pending[0].resolve(outcome())
        await reqPromise
      }
    })

    it('reports a turn cut off by the output cap as finish_reason length, with the partial text', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({ sessionId: 's1', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }).then((r) => r)
      await waitForPending(runner)
      runner.pending[0].resolve(outcome({ text: 'Rivers are', stopReason: 'max_tokens' }))
      const res = await reqPromise
      expect(res.body.choices[0].finish_reason).toBe('length')
      expect(res.body.choices[0].message.content).toBe('Rivers are')
    })

    it.each([0, -5, 1.5, '100'])('rejects max_tokens %j with a 400 naming the parameter', async (value) => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({ sessionId: 's1', max_tokens: value, messages: [{ role: 'user', content: 'hi' }] })
      expect(res.status).toBe(400)
      expect(res.body.error.param).toBe('max_tokens')
    })

    it('accepts n === 1 and sampling/other unsupported fields without error, ignoring them', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', n: 1,
        temperature: 0.7, top_p: 0.9, frequency_penalty: 0.1, presence_penalty: 0.1,
        seed: 42, user: 'u1', logit_bias: { 123: 1 },
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.status).toBe(200)
    })

    it('maps reasoning_effort to the runner as effort when it is a CLI-supported level', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      await reqPromise
      expect(runner.pending[0].opts.effort).toBe('high')
    })

    it('maps OpenAI-only reasoning_effort levels ("none", "minimal") to the CLI\'s lowest level instead of rejecting them', async () => {
      for (const level of ['none', 'minimal']) {
        const runner = fakeRunner()
        const { app } = appWith(runner)
        const reqPromise = request(app).post('/v1/chat/completions').send({
          sessionId: 's1', projectPath: '/app/workspace/proj', reasoning_effort: level,
          messages: [{ role: 'user', content: 'hi' }],
        }).then((r) => r)
        await waitForPending(runner)
        runner.pending[0].resolve(outcome())
        expect((await reqPromise).status).toBe(200)
        expect(runner.pending[0].opts.effort).toBe('low')
      }
    })

    it('rejects a reasoning_effort value that is neither an OpenAI nor a CLI level, naming the parameter', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', reasoning_effort: 'turbo',
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error).toEqual(expect.objectContaining({ type: 'invalid_request_error', param: 'reasoning_effort', code: null }))
    })

    it('reports finish_reason stop, not tool_calls, when the CLI ends a json_schema turn on its internal StructuredOutput tool', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const promise = request(app)
        .post('/v1/chat/completions')
        .set('X-Session-Id', 'abc')
        .send({ messages: [{ role: 'user', content: 'Capital of France?' }], response_format: { type: 'json_schema', json_schema: { name: 'a', schema: { type: 'object' } } } })
        .then((r) => r)
      await waitForPending(runner)
      // What the real CLI reports: stop_reason tool_use, the JSON as the
      // result text, and no client tool calls at all.
      runner.pending[0].resolve(outcome({ text: '{"capital":"Paris"}', stopReason: 'tool_use' }))
      const res = await promise
      expect(res.status).toBe(200)
      expect(res.body.choices[0].finish_reason).toBe('stop')
      expect(res.body.choices[0].message.content).toBe('{"capital":"Paris"}')
      expect(res.body.choices[0].message.tool_calls).toBeUndefined()
    })

    it('streams a json_schema result as one content chunk taken from the final result, never the prose/partial deltas, and finishes with stop', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const promise = request(app)
        .post('/v1/chat/completions')
        .set('X-Session-Id', 'abc')
        .send({ stream: true, messages: [{ role: 'user', content: 'Capital of France?' }], response_format: { type: 'json_schema', json_schema: { name: 'a', schema: { type: 'object' } } } })
        .then((r) => r)
      await waitForPending(runner)
      // The real CLI delivers the JSON through its StructuredOutput tool,
      // so no text delta carries it; any text delta it does emit is prose
      // that must not be mixed into a JSON-only response.
      runner.pending[0].opts.onDelta?.('Sure, here it is: ')
      runner.pending[0].resolve(outcome({ text: '{"capital":"Paris"}', stopReason: 'tool_use' }))
      const res = await promise
      const chunks = parseSseEvents(res.text).slice(0, -1).map((e) => JSON.parse(e))
      const content = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')
      expect(content).toBe('{"capital":"Paris"}')
      expect(chunks.at(-1).choices[0].finish_reason).toBe('stop')
    })

    it('maps response_format json_schema to the runner as jsonSchema', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        response_format: { type: 'json_schema', json_schema: { name: 'result', schema } },
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      await reqPromise
      expect(runner.pending[0].opts.jsonSchema).toEqual(schema)
    })

    it('rejects response_format json_schema without a schema', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj',
        response_format: { type: 'json_schema', json_schema: { name: 'result' } },
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('treats response_format type text as a no-op', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', response_format: { type: 'text' },
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      await reqPromise
      expect(runner.pending[0].opts.jsonSchema).toBeUndefined()
    })

    it('handles response_format json_object by instruction, and strips a wrapping code fence so the reply parses as JSON', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }],
      }).then((r) => r)
      await waitForPending(runner)
      const { opts } = runner.pending[0]
      // No schema is forced: a schema-less object through --json-schema came back empty or with stringified values.
      expect(opts.jsonSchema).toBeUndefined()
      expect(opts.systemPrompt).toBe('Be terse.')
      expect(opts.extraInstruction).toMatch(/single valid JSON object/)
      runner.pending[0].resolve(outcome({ text: '```json\n{"a": 1, "list": [1, 2]}\n```' }))
      const res = await reqPromise
      expect(JSON.parse(res.body.choices[0].message.content)).toEqual({ a: 1, list: [1, 2] })
    })

    it('streams a json_object reply as one fence-free chunk, not the raw deltas', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', stream: true, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'hi' }],
      }).then((r) => r)
      await waitForPending(runner)
      expect(runner.pending[0].opts.onDelta).toBeUndefined()
      runner.pending[0].resolve(outcome({ text: '```json\n{"a": 1}\n```' }))
      const chunks = parseSseEvents((await reqPromise).text).slice(0, -1).map((e) => JSON.parse(e))
      expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('{"a": 1}')
    })

    it('leaves already-bare JSON, and text that merely contains a fence, untouched', () => {
      expect(stripJsonFence('{"a": 1}')).toBe('{"a": 1}')
      expect(stripJsonFence('```\n{"a": 1}\n```')).toBe('{"a": 1}')
      expect(stripJsonFence('Here:\n```json\n{"a": 1}\n```\nDone.')).toBe('Here:\n```json\n{"a": 1}\n```\nDone.')
    })

    it('rejects a request with logprobs: true (the CLI has no logprob data to return)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', logprobs: true,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('accepts logprobs: false as a no-op', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', logprobs: false,
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.status).toBe(200)
    })

    it('rejects a request with a non-text modality (e.g. audio)', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', modalities: ['text', 'audio'],
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('accepts modalities: ["text"] as a no-op', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', modalities: ['text'],
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise
      expect(res.status).toBe(200)
    })
  })

  describe('observability: turnSessions status and turnEvents', () => {
    it('records a running status and request summary on turnSessions once a turn starts', async () => {
      const runner = fakeRunner()
      const { app, sessions } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', model: 'opus',
        messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      expect(sessions.get('s1').status).toBe('running')
      expect(sessions.get('s1').lastRequest).toEqual({ model: 'opus', messageCount: 1, lastUserMessage: 'User: hi' })
      runner.pending[0].resolve(outcome())
      await reqPromise
    })

    it('records the result on turnSessions once a turn completes successfully', async () => {
      const runner = fakeRunner()
      const { app, sessions } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      await reqPromise
      const session = sessions.get('s1')
      expect(session.status).toBe('idle')
      expect(session.lastResult.content).toBe('Hi there!')
      expect(session.lastResult.finishReason).toBe('stop')
    })

    it('records an error on turnSessions when the turn ends in an assistant error', async () => {
      const runner = fakeRunner()
      const { app, sessions } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome({ isError: true, text: 'denied' }))
      await reqPromise
      const session = sessions.get('s1')
      expect(session.status).toBe('error')
      expect(session.lastError.message).toBe('denied')
    })

    it('publishes session:delta events as the turn streams, even for a non-streaming request', async () => {
      const runner = fakeRunner()
      const events = createTurnEvents()
      const listener = vi.fn()
      events.subscribe(listener)
      const { app } = appWith(runner, { events })
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].opts.onDelta('Hi ')
      runner.pending[0].resolve(outcome())
      await reqPromise
      expect(listener).toHaveBeenCalledWith({ type: 'session:delta', sessionId: 's1', text: 'Hi ' })
    })
  })

  describe('stream: true', () => {
    it('streams role, content deltas, and a final stop chunk terminated by [DONE]', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].opts.onDelta('Hi ')
      runner.pending[0].opts.onDelta('there!')
      runner.pending[0].resolve(outcome())
      const res = await reqPromise

      expect(res.headers['content-type']).toMatch(/text\/event-stream/)
      const events = res.text
        .split('\n\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice('data: '.length))

      expect(events[events.length - 1]).toBe('[DONE]')
      const chunks = events.slice(0, -1).map((e) => JSON.parse(e))
      expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '' })
      expect(chunks[0].object).toBe('chat.completion.chunk')
      const contentChunks = chunks.filter((c) => c.choices[0]?.delta?.content)
      expect(contentChunks.map((c) => c.choices[0].delta.content)).toEqual(['Hi ', 'there!'])
      const lastChunk = chunks[chunks.length - 1]
      expect(lastChunk.choices[0].finish_reason).toBe('stop')
    })

    it('streams tool_call deltas: first chunk carries id/type/function.name, later chunks carry only arguments fragments', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true,
        messages: [{ role: 'user', content: 'weather in paris?' }],
        tools: [{ type: 'function', function: { name: 'get_weather' } }],
      })
      const [res] = await Promise.all([
        reqPromise,
        waitForPending(runner).then(async () => {
          const { opts, resolve } = runner.pending[0]
          opts.onToolCallDelta({ index: 0, id: 'toolu_1', name: 'get_weather', argumentsFragment: '' })
          opts.onToolCallDelta({ index: 0, argumentsFragment: '{"location":"Paris"}' })
          resolve(outcome({ text: '', stopReason: 'tool_use', toolCalls: [{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"location":"Paris"}' }] }))
        }),
      ])
      const events = parseSseEvents(res.text).filter((e) => e !== '[DONE]').map((e) => JSON.parse(e))
      const toolChunks = events.filter((e) => e.choices?.[0]?.delta?.tool_calls)
      expect(toolChunks[0].choices[0].delta.tool_calls).toEqual([
        { index: 0, id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '' } },
      ])
      expect(toolChunks[1].choices[0].delta.tool_calls).toEqual([{ index: 0, function: { arguments: '{"location":"Paris"}' } }])
      expect(events.at(-1).choices[0].finish_reason).toBe('tool_calls')
    })

    it('includes a trailing usage chunk when stream_options.include_usage is true', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hello' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome())
      const res = await reqPromise

      const chunks = res.text
        .split('\n\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice('data: '.length))
        .filter((line) => line !== '[DONE]')
        .map((line) => JSON.parse(line))

      const usageChunk = chunks.find((c) => c.usage)
      expect(usageChunk.usage).toEqual({
        prompt_tokens: 12, completion_tokens: 4, total_tokens: 16,
        prompt_tokens_details: { cached_tokens: 10 },
      })
      expect(usageChunk.choices).toEqual([])
    })

    it('includes an explicit zeroed usage chunk when include_usage is true but the runner reports no usage', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hello' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome({ usage: null }))
      const res = await reqPromise

      const chunks = parseSseEvents(res.text).filter((l) => l !== '[DONE]').map((l) => JSON.parse(l))
      const usageChunk = chunks.find((c) => 'usage' in c)
      expect(usageChunk.usage).toEqual({
        prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      })
    })

    it('still returns a plain JSON 400 for an invalid streaming request', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true, messages: [],
      })
      expect(res.status).toBe(400)
      expect(res.headers['content-type']).toMatch(/json/)
      expect(res.body.error.type).toBe('invalid_request_error')
    })

    it('writes an error chunk before [DONE] when the turn times out mid-stream', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner, { timeoutMs: 50 })
      const res = await request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      })

      expect(res.headers['content-type']).toMatch(/text\/event-stream/)
      const events = parseSseEvents(res.text)
      expect(events[events.length - 1]).toBe('[DONE]')
      const errorChunk = events.slice(0, -1).map((e) => JSON.parse(e)).find((c) => c.error)
      expect(errorChunk.error.type).toBe('timeout')
      runner.pending[0].reject(new Error('process killed'))
    })

    it('writes an error chunk before [DONE] when the result reports isError, instead of a stop finish_reason', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const reqPromise = request(app).post('/v1/chat/completions').send({
        sessionId: 's1', projectPath: '/app/workspace/proj', stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      })
      reqPromise.catch(() => {})
      await waitForPending(runner)
      runner.pending[0].resolve(outcome({ isError: true, subtype: 'error_during_execution', text: 'boom' }))
      const res = await reqPromise

      const events = parseSseEvents(res.text)
      expect(events[events.length - 1]).toBe('[DONE]')
      const chunks = events.slice(0, -1).map((e) => JSON.parse(e))
      const errorChunk = chunks.find((c) => c.error)
      expect(errorChunk.error.type).toBe('assistant_error')
      expect(chunks.some((c) => c.choices?.[0]?.finish_reason === 'stop')).toBe(false)
    })
  })

  describe('client disconnect', () => {
    it('kills the runner when the client aborts a non-streaming request before it completes', async () => {
      const runner = fakeRunner()
      const { app } = appWith(runner)
      const httpServer = http.createServer(app)
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const { port } = httpServer.address()

      try {
        const body = JSON.stringify({
          sessionId: 's1', projectPath: '/app/workspace/proj', messages: [{ role: 'user', content: 'hi' }],
        })
        const req = http.request({
          host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        })
        req.on('error', () => {})
        req.end(body)

        await waitForPending(runner)
        req.destroy()
        await vi.waitUntil(() => runner.pending[0].kill.mock.calls.length > 0, { timeout: 2000 })
        expect(runner.pending[0].kill).toHaveBeenCalled()
      } finally {
        httpServer.close()
      }
    })
  })
})
