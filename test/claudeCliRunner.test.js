import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createClaudeCliRunner } from '../src/claudeCliRunner.js'

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  vi.spyOn(child.stdin, 'write')
  vi.spyOn(child.stdin, 'end')
  child.kill = vi.fn()
  return child
}

function resultLine(overrides = {}) {
  return (
    JSON.stringify({
      type: 'result',
      result: 'Hi there!',
      usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      session_id: 'session-uuid-1',
      is_error: false,
      stop_reason: 'end_turn',
      subtype: 'success',
      total_cost_usd: 0.01,
      ...overrides,
    }) + '\n'
  )
}

function deltaLine(text) {
  return (
    JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    }) + '\n'
  )
}

function messageStartLine(model) {
  return (
    JSON.stringify({
      type: 'stream_event',
      event: { type: 'message_start', message: { model, role: 'assistant', content: [] } },
    }) + '\n'
  )
}

function toolUseStartLine(index, id, name) {
  return JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } } }) + '\n'
}
function inputJsonDeltaLine(index, partialJson) {
  return JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: partialJson } } }) + '\n'
}
function toolUseMessageDeltaLine(usage) {
  return JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage } }) + '\n'
}

describe('createClaudeCliRunner', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('spawns claude in print/stream-json mode', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    runner.runTurn({ content: 'hello', projectPath: '/app/workspace/proj' })

    expect(spawnFn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = spawnFn.mock.calls[0]
    expect(cmd).toBe('claude')
    expect(args).toEqual(
      expect.arrayContaining([
        '-p',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
        '--verbose',
        '--permission-prompts',
        'none',
      ])
    )
    expect(opts.cwd).toBe('/app/workspace/proj')
  })

  it('never passes --session-id or --resume (continuity comes from full-history replay)', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hello', projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).not.toContain('--session-id')
    expect(args).not.toContain('--resume')
  })

  it('sends a turn with images as one structured user line on stdin, using the CLI\'s JSON input format', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const images = [{ type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' }, { type: 'url', url: 'https://example.com/a.jpg' }]
    runner.runTurn({ content: 'User: What is this? [image 1] [image 2]', images, projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args[args.indexOf('--input-format') + 1]).toBe('stream-json')
    expect(child.stdin.write).toHaveBeenCalledTimes(1)
    const written = child.stdin.write.mock.calls[0][0]
    expect(written.endsWith('\n')).toBe(true)
    expect(written.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(written)).toEqual({
      type: 'user',
      message: { role: 'user', content: [
        { type: 'text', text: 'User: What is this? [image 1] [image 2]' },
        { type: 'image', source: images[0] },
        { type: 'image', source: images[1] },
      ] },
    })
    expect(child.stdin.end).toHaveBeenCalled()
  })

  it('keeps plain-text stdin and no --input-format flag for a turn without images', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hello there', projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).not.toContain('--input-format')
    expect(child.stdin.write).toHaveBeenCalledWith('hello there')
  })

  it('passes --mcp-config/--strict-mcp-config/--allowedTools from the injected bridge when tools are given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: {} } }]
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).toContain('--strict-mcp-config')
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/tmp/fake/mcp-config.json')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__client-tools__get_weather')
  })

  it('passes no mcp config or allow list when no tools are given, but still --strict-mcp-config so the host\'s own MCP servers never load', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).not.toContain('--mcp-config')
    expect(args).not.toContain('--allowedTools')
    expect(args.filter((a) => a === '--strict-mcp-config')).toHaveLength(1)
  })

  it('passes --strict-mcp-config exactly once when tools are given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }] })
    const [, args] = spawnFn.mock.calls[0]
    expect(args.filter((a) => a === '--strict-mcp-config')).toHaveLength(1)
  })

  it('disables the whole built-in tool set with an empty --tools list, with or without client tools (does not drift when the CLI adds a tool)', () => {
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    for (const tools of [undefined, [{ type: 'function', function: { name: 'get_weather', parameters: {} } }]]) {
      const spawnFn = vi.fn(() => fakeChild())
      const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
      runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools })
      const [, args] = spawnFn.mock.calls[0]
      const idx = args.indexOf('--tools')
      expect(idx).toBeGreaterThan(-1)
      expect(args[idx + 1]).toBe('')
      // --tools is variadic: the next argument must be another flag, or it
      // would be swallowed as a tool name and re-enable that tool.
      expect(args[idx + 2]).toMatch(/^--/)
    }
  })

  it('builds the mcp config via the injected createMcpBridge and calls its cleanup once the process closes', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const cleanup = vi.fn()
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: {} } }]

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools })
    promise.catch(() => {})

    expect(fakeCreateMcpBridge).toHaveBeenCalledWith(tools)
    const [, args] = spawnFn.mock.calls[0]
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/tmp/fake/mcp-config.json')
    expect(cleanup).not.toHaveBeenCalled()

    child.emit('close', 0)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('always disallows the entire built-in tool set, not just Task (coding mode no longer exists)', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    const idx = args.indexOf('--disallowedTools')
    expect(idx).toBeGreaterThan(-1)
    const names = args.slice(idx + 1)
    const expected = [
      'Task', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'DesignSync', 'Edit',
      'EnterWorktree', 'ExitWorktree', 'ListAgents', 'Monitor', 'NotebookEdit',
      'PushNotification', 'Read', 'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup',
      'SendMessage', 'Skill', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow', 'Write',
      'Glob', 'Grep', 'LSP', 'ListMcpResourcesTool', 'ReadMcpResourceDirTool', 'ReadMcpResourceTool',
    ]
    expect(new Set(names)).toEqual(new Set(expected))
  })

  it('passes the full disallow list even with no tools given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).toContain('--disallowedTools')
    expect(args).toContain('Bash')
  })

  it('with tools given, the full disallow list already covers Task, no duplicate --disallowedTools flag', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: {} } }]
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools })
    const [, args] = spawnFn.mock.calls[0]
    expect(args.filter((a) => a === '--disallowedTools')).toHaveLength(1)
    const idx = args.indexOf('--disallowedTools')
    expect(args.slice(idx + 1)).toContain('Task')
  })

  it('never lets the CLI save a turn to disk as a session transcript, with or without client tools', () => {
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    for (const tools of [undefined, [{ type: 'function', function: { name: 'get_weather', parameters: {} } }]]) {
      const spawnFn = vi.fn(() => fakeChild())
      const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
      runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools })
      expect(spawnFn.mock.calls[0][1]).toContain('--no-session-persistence')
    }
  })

  it('replaces Claude Code\'s own system prompt instead of appending to it, and loads none of the host\'s settings', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', systemPrompt: 'Be terse.' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).not.toContain('--append-system-prompt')
    expect(args).toContain('--system-prompt')
    const idx = args.indexOf('--setting-sources')
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe('')
  })

  it('sends a client-supplied system prompt as is, without the corrective line', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', systemPrompt: 'Be terse.' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('Be terse.')
  })

  it('appends an extra instruction after whichever system prompt applies', () => {
    for (const [systemPrompt, expectedStart] of [['Be terse.', 'Be terse.'], [undefined, 'You are being used as a general-purpose']]) {
      const spawnFn = vi.fn(() => fakeChild())
      createClaudeCliRunner(spawnFn).runTurn({ content: 'hi', projectPath: '/app/workspace/proj', systemPrompt, extraInstruction: 'Answer in JSON.' })
      const value = spawnFn.mock.calls[0][1][spawnFn.mock.calls[0][1].indexOf('--system-prompt') + 1]
      expect(value.startsWith(expectedStart)).toBe(true)
      expect(value.endsWith('Answer in JSON.')).toBe(true)
    }
  })

  it('ignores agentMode entirely, even "coding", if a caller passes it directly (guarantee holds at the runner level too)', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', agentMode: 'coding' })
    const [, args] = spawnFn.mock.calls[0]
    expect(args).toContain('--disallowedTools')
    expect(args).toContain('Bash')
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args[args.indexOf('--system-prompt') + 1]).toContain('not as Claude Code')
  })

  it('names a forced tool by the MCP name the model actually sees', () => {
    const spawnFn = vi.fn(() => fakeChild())
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }], requireToolUse: true, forcedToolName: 'get_weather' })
    const args = spawnFn.mock.calls[0][1]
    expect(args[args.indexOf('--system-prompt') + 1]).toContain('"mcp__client-tools__get_weather"')
  })

  it('passes max output tokens to the CLI process through its environment, and leaves it unset otherwise', () => {
    const spawnFn = vi.fn(() => fakeChild())
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', maxOutputTokens: 256 })
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    expect(spawnFn.mock.calls[0][2].env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('256')
    const inherited = process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
    expect(spawnFn.mock.calls[1][2].env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(inherited)
  })

  it('ends a capped turn at the first max_tokens stop with the text so far, instead of letting the CLI continue it', async () => {
    const child = fakeChild()
    const runner = createClaudeCliRunner(vi.fn(() => child))
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', maxOutputTokens: 5 })
    const ev = (event) => child.stdout.emit('data', JSON.stringify({ type: 'stream_event', event }) + '\n')
    ev({ type: 'message_start', message: { model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 0 } } })
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Rivers are' } })
    ev({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } })
    const outcome = await promise
    expect(outcome).toEqual(expect.objectContaining({ text: 'Rivers are', stopReason: 'max_tokens', isError: false, model: 'claude-haiku-5-5' }))
    expect(outcome.usage).toEqual({ input_tokens: 10, output_tokens: 5 })
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('injects the corrective system prompt alone when no client systemPrompt is given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const [, args] = spawnFn.mock.calls[0]
    const value = args[args.indexOf('--system-prompt') + 1]
    expect(value).toContain('not as Claude Code')
  })

  it('requireToolUse appends a "must call a tool" instruction to the system prompt', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const fakeCreateMcpBridge = vi.fn(() => ({ mcpConfigPath: '/tmp/fake/mcp-config.json', allowedToolNames: ['mcp__client-tools__get_weather'], cleanup: vi.fn() }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: {} } }]
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools, requireToolUse: true })
    const [, args] = spawnFn.mock.calls[0]
    const value = args[args.indexOf('--system-prompt') + 1]
    expect(value).toContain('must call')
  })

  it('forcedToolName narrows --allowedTools to just that one tool', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const fakeCreateMcpBridge = vi.fn(() => ({
      mcpConfigPath: '/tmp/fake/mcp-config.json',
      allowedToolNames: ['mcp__client-tools__get_weather', 'mcp__client-tools__get_time'],
      cleanup: vi.fn(),
    }))
    const runner = createClaudeCliRunner(spawnFn, { createMcpBridge: fakeCreateMcpBridge })
    const tools = [
      { type: 'function', function: { name: 'get_weather', parameters: {} } },
      { type: 'function', function: { name: 'get_time', parameters: {} } },
    ]
    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', tools, requireToolUse: true, forcedToolName: 'get_time' })
    const [, args] = spawnFn.mock.calls[0]
    const idx = args.indexOf('--allowedTools')
    expect(args[idx + 1]).toBe('mcp__client-tools__get_time')
    expect(args[idx + 2]).not.toBe('mcp__client-tools__get_weather')
    const promptValue = args[args.indexOf('--system-prompt') + 1]
    expect(promptValue).toContain('get_time')
  })

  it('writes the content to stdin and closes it', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    runner.runTurn({ content: 'hello there', projectPath: '/app/workspace/proj' })

    expect(child.stdin.write).toHaveBeenCalledWith('hello there')
    expect(child.stdin.end).toHaveBeenCalled()
  })

  it('passes --model when a model is given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', model: 'opus' })

    const [, args] = spawnFn.mock.calls[0]
    const modelIndex = args.indexOf('--model')
    expect(modelIndex).toBeGreaterThan(-1)
    expect(args[modelIndex + 1]).toBe('opus')
  })

  it('passes --effort when an effort level is given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', effort: 'high' })

    const [, args] = spawnFn.mock.calls[0]
    const index = args.indexOf('--effort')
    expect(index).toBeGreaterThan(-1)
    expect(args[index + 1]).toBe('high')
  })

  it('passes --json-schema as a JSON string when a jsonSchema is given', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }

    runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', jsonSchema: schema })

    const [, args] = spawnFn.mock.calls[0]
    const index = args.indexOf('--json-schema')
    expect(index).toBeGreaterThan(-1)
    expect(JSON.parse(args[index + 1])).toEqual(schema)
  })

  it('emits each text_delta to onDelta, in order', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onDelta = vi.fn()

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onDelta })
    child.stdout.emit('data', deltaLine('Hi ') + deltaLine('there!'))
    child.stdout.emit('data', resultLine())
    await promise

    expect(onDelta.mock.calls).toEqual([['Hi '], ['there!']])
  })

  it('buffers a stdout line that arrives split across two data events', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onDelta = vi.fn()

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onDelta })
    const line = deltaLine('split chunk')
    child.stdout.emit('data', line.slice(0, 10))
    child.stdout.emit('data', line.slice(10))
    child.stdout.emit('data', resultLine())
    await promise

    expect(onDelta).toHaveBeenCalledWith('split chunk')
  })

  it('decodes a multi-byte UTF-8 character correctly even when split across chunk boundaries', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onDelta = vi.fn()

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onDelta })
    const lineBuf = Buffer.from(deltaLine('🎉🎉'), 'utf8')
    // Split mid-way through the multi-byte emoji sequence, not on a line boundary.
    const splitAt = Math.floor(lineBuf.length / 2)
    child.stdout.write(lineBuf.subarray(0, splitAt))
    child.stdout.write(lineBuf.subarray(splitAt))
    child.stdout.write(Buffer.from(resultLine(), 'utf8'))
    await promise

    expect(onDelta).toHaveBeenCalledWith('🎉🎉')
  })

  it('resolves with text, usage, claudeSessionId, stopReason once the result line arrives', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    child.stdout.emit('data', resultLine())
    const outcome = await promise

    expect(outcome).toEqual({
      text: 'Hi there!',
      usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      totalCostUsd: 0.01,
      claudeSessionId: 'session-uuid-1',
      isError: false,
      stopReason: 'end_turn',
      subtype: 'success',
      model: null,
      errorKind: null,
      apiErrorStatus: null,
    })
  })

  it('ends the CLI process as soon as its result line arrives, instead of waiting for it to exit on its own', async () => {
    const child = fakeChild()
    const runner = createClaudeCliRunner(vi.fn(() => child))
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    expect(child.kill).not.toHaveBeenCalled()
    child.stdout.emit('data', resultLine())
    await promise
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('reports why a failed turn failed: the assistant event\'s error kind and the result line\'s upstream status', async () => {
    const child = fakeChild()
    const runner = createClaudeCliRunner(vi.fn(() => child))
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    child.stdout.emit('data', JSON.stringify({ type: 'assistant', error: 'model_not_found', message: { content: [{ type: 'text', text: 'no such model' }] } }) + '\n')
    child.stdout.emit('data', resultLine({ is_error: true, result: 'no such model', api_error_status: 404 }))
    const outcome = await promise
    expect(outcome.isError).toBe(true)
    expect(outcome.errorKind).toBe('model_not_found')
    expect(outcome.apiErrorStatus).toBe(404)
  })

  it('hands each rate_limit_event to onRateLimit as it arrives', async () => {
    const child = fakeChild()
    const runner = createClaudeCliRunner(vi.fn(() => child))
    const onRateLimit = vi.fn()
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onRateLimit })
    const info = { status: 'allowed', resetsAt: 1797084000, rateLimitType: 'seven_day' }
    child.stdout.emit('data', JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info }) + '\n')
    child.stdout.emit('data', resultLine())
    await promise
    expect(onRateLimit).toHaveBeenCalledWith(info)
  })

  it('resolves with the real serving model captured from a message_start event', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    child.stdout.emit('data', messageStartLine('claude-opus-5-5'))
    child.stdout.emit('data', resultLine())
    const outcome = await promise

    expect(outcome.model).toBe('claude-opus-5-5')
  })

  it('resolves with isError true when the result line reports an error', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    child.stdout.emit('data', resultLine({ is_error: true, subtype: 'error_during_execution', result: 'boom' }))
    const outcome = await promise

    expect(outcome.isError).toBe(true)
    expect(outcome.subtype).toBe('error_during_execution')
  })

  it('rejects when the child process errors before producing a result', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const assertion = expect(promise).rejects.toThrow('spawn failed')
    child.emit('error', new Error('spawn failed'))
    await assertion
  })

  it('rejects when the process exits non-zero without ever producing a result', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const assertion = expect(promise).rejects.toThrow(/exited with code 1/)
    child.stderr.emit('data', 'No conversation found with session ID: bogus')
    child.emit('close', 1)
    await assertion
  })

  it('resolves from a final result line that has no trailing newline', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    // No '\n' after this line — it stays in the internal buffer until 'close'.
    child.stdout.emit('data', JSON.stringify({ type: 'result', result: 'OK', session_id: 's1', is_error: false }))
    child.emit('close', 0)
    const outcome = await promise

    expect(outcome.text).toBe('OK')
  })

  it('ignores a close event that arrives after the result line already settled the promise', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    child.stdout.emit('data', resultLine())
    await promise
    expect(() => child.emit('close', 0)).not.toThrow()
  })

  it('does not throw when spawnFn itself throws synchronously, and the promise rejects instead', async () => {
    const spawnFn = vi.fn(() => {
      throw new Error('spawn ENOENT')
    })
    const runner = createClaudeCliRunner(spawnFn)

    let outcome
    expect(() => {
      outcome = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    }).not.toThrow()
    await expect(outcome.promise).rejects.toThrow('spawn ENOENT')
    expect(outcome.kill).toBeTypeOf('function')
    expect(() => outcome.kill()).not.toThrow()
  })

  it('does not crash when the stdin write fails with EPIPE after the child has already died', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    const epipe = new Error('write EPIPE')
    epipe.code = 'EPIPE'
    expect(() => child.stdin.emit('error', epipe)).not.toThrow()

    child.emit('close', 1)
    await expect(promise).rejects.toThrow(/exited with code 1/)
  })

  it('kill() kills the underlying child process when it has no real pid (test double)', () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)

    const { kill } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    kill()

    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('kill() signals the whole process group when the child has a real pid', () => {
    const child = fakeChild()
    child.pid = 4242
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

    const { kill } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    kill()

    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM')
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('escalates to SIGKILL if the process has not exited after the grace period', async () => {
    const child = fakeChild()
    child.pid = 4242
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn, { killGraceMs: 20 })
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

    const { kill } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    kill()
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM')
    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGKILL')
  })

  it('does not escalate to SIGKILL if the process already exited before the grace period', async () => {
    const child = fakeChild()
    child.pid = 4242
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn, { killGraceMs: 20 })
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

    const { promise, kill } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })
    promise.catch(() => {})
    kill()
    child.emit('close', 0)
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM')
    expect(killSpy).not.toHaveBeenCalledWith(-4242, 'SIGKILL')
  })

  it('resolves with toolCalls accumulated from an MCP-prefixed tool_use block, and kills the process', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })

    child.stdout.emit('data', messageStartLine('claude-sonnet-5'))
    child.stdout.emit('data', toolUseStartLine(0, 'toolu_1', 'mcp__client-tools__get_weather'))
    child.stdout.emit('data', inputJsonDeltaLine(0, ''))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{"location":"Paris"}'))
    const usage = { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    child.stdout.emit('data', toolUseMessageDeltaLine(usage))
    const outcome = await promise

    expect(outcome.toolCalls).toEqual([{ index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"location":"Paris"}' }])
    expect(outcome.stopReason).toBe('tool_use')
    expect(outcome.usage).toEqual(usage)
    expect(outcome.isError).toBe(false)
  })

  it('preserves preamble text alongside tool_calls, not just in streaming (security review #6)', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })

    child.stdout.emit('data', messageStartLine('claude-sonnet-5'))
    child.stdout.emit('data', deltaLine('Let me check '))
    child.stdout.emit('data', deltaLine('the weather.'))
    child.stdout.emit('data', toolUseStartLine(1, 'toolu_1', 'mcp__client-tools__get_weather'))
    child.stdout.emit('data', inputJsonDeltaLine(1, '{"location":"Paris"}'))
    child.stdout.emit('data', toolUseMessageDeltaLine({}))
    const outcome = await promise

    expect(outcome.text).toBe('Let me check the weather.')
  })

  it('truncates text at the first stop sequence match, kills the process, and resolves with stopReason stop_sequence', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', stopSequences: ['STOP'] })

    child.stdout.emit('data', deltaLine('Hello STOP world'))
    const outcome = await promise

    expect(outcome.text).toBe('Hello ')
    expect(outcome.stopReason).toBe('stop_sequence')
    expect(outcome.isError).toBe(false)
  })

  it('does not truncate or resolve early when no stop sequence matches', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', stopSequences: ['STOP'] })

    child.stdout.emit('data', deltaLine('Hello world, no match here.'))
    child.stdout.emit('data', resultLine({ result: 'Hello world, no match here.' }))
    const outcome = await promise

    expect(outcome.text).toBe('Hello world, no match here.')
    expect(outcome.stopReason).toBe('end_turn')
  })

  it('detects a stop sequence that only completes across two chunks', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onDelta = vi.fn()
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', stopSequences: ['STOP'], onDelta })

    child.stdout.emit('data', deltaLine('Hello ST'))
    child.stdout.emit('data', deltaLine('OP world'))
    const outcome = await promise

    expect(outcome.text).toBe('Hello ')
    expect(onDelta.mock.calls.map(([t]) => t).join('')).toBe('Hello ')
  })

  describe('streamed text while a stop sequence is set', () => {
    function start(stopSequences = ['STOP']) {
      const child = fakeChild()
      const streamed = []
      const { promise } = createClaudeCliRunner(vi.fn(() => child)).runTurn({
        content: 'hi', projectPath: '/app/workspace/proj', stopSequences,
        onDelta: (text) => streamed.push(text),
        onToolCallDelta: ({ name }) => { if (name) streamed.push(`<${name}>`) },
      })
      return { promise, streamed, emit: (...lines) => child.stdout.emit('data', lines.join('')) }
    }

    it('sends text on once it turns out not to be a stop sequence', async () => {
      const { promise, streamed, emit } = start()
      emit(deltaLine('Hello ST'))
      expect(streamed.join('')).toBe('Hello ')
      emit(deltaLine('AR'))
      expect(streamed.join('')).toBe('Hello STAR')
      emit(resultLine({ result: 'Hello STAR' }))
      await promise
      expect(streamed.join('')).toBe('Hello STAR')
    })

    it('sends a held-back ending when the answer finishes on it', async () => {
      const { promise, streamed, emit } = start()
      emit(deltaLine('Hello ST'), resultLine({ result: 'Hello ST' }))
      await promise
      expect(streamed.join('')).toBe('Hello ST')
    })

    it('sends held-back text before a tool call that follows it', async () => {
      const { promise, streamed, emit } = start()
      emit(deltaLine('Checking ST'), toolUseStartLine(1, 'toolu_1', 'mcp__client-tools__get_weather'), toolUseMessageDeltaLine({}))
      await promise
      expect(streamed.join('')).toBe('Checking ST<get_weather>')
    })

    it('sends nothing more after the stop, even when later output arrives in the same chunk', async () => {
      const { promise, streamed, emit } = start()
      emit(deltaLine('Hello STOP'), deltaLine(' world ST'), resultLine({ result: 'x' }))
      await promise
      expect(streamed.join('')).toBe('Hello ')
    })

    it('does not delay text that cannot begin a stop sequence', () => {
      const { streamed, emit } = start(['STOP', '\n\n'])
      emit(deltaLine('one '), deltaLine('two'))
      expect(streamed).toEqual(['one ', 'two'])
    })
  })

  it('resolves at the earliest-matching stop sequence when multiple are given', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', stopSequences: ['BB', 'A'] })

    child.stdout.emit('data', deltaLine('xxAxxBByyy'))
    const outcome = await promise

    expect(outcome.text).toBe('xx')
  })

  it('reports tool_calls index as a 0-based ordinal among MCP blocks, not the raw Anthropic content-block index (security review #2)', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onToolCallDelta = vi.fn()
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onToolCallDelta })

    // A text block occupies index 0 (model wrote "Let me check." before
    // calling tools); the two MCP tool calls land at raw indices 1 and 2.
    child.stdout.emit('data', toolUseStartLine(1, 'toolu_1', 'mcp__client-tools__get_weather'))
    child.stdout.emit('data', inputJsonDeltaLine(1, '{"location":"Paris"}'))
    child.stdout.emit('data', toolUseStartLine(2, 'toolu_2', 'mcp__client-tools__get_time'))
    child.stdout.emit('data', inputJsonDeltaLine(2, '{"tz":"UTC"}'))
    child.stdout.emit('data', toolUseMessageDeltaLine({}))
    const outcome = await promise

    expect(outcome.toolCalls).toEqual([
      { index: 0, id: 'toolu_1', name: 'get_weather', arguments: '{"location":"Paris"}' },
      { index: 1, id: 'toolu_2', name: 'get_time', arguments: '{"tz":"UTC"}' },
    ])
    expect(onToolCallDelta.mock.calls[0][0]).toMatchObject({ index: 0, id: 'toolu_1' })
    expect(onToolCallDelta.mock.calls[2][0]).toMatchObject({ index: 1, id: 'toolu_2' })
  })

  it('calls onToolCallDelta for each fragment, keyed by index, with id/name only on the first call', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onToolCallDelta = vi.fn()
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onToolCallDelta })

    child.stdout.emit('data', toolUseStartLine(0, 'toolu_1', 'mcp__client-tools__get_weather'))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{"location":"Paris"}'))
    child.stdout.emit('data', toolUseMessageDeltaLine({}))
    await promise

    expect(onToolCallDelta.mock.calls).toEqual([
      [{ index: 0, id: 'toolu_1', name: 'get_weather', argumentsFragment: '' }],
      [{ index: 0, argumentsFragment: '{"location":"Paris"}' }],
    ])
  })

  it('does not intercept a CLI-native tool_use block (no mcp__ prefix)', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const onToolCallDelta = vi.fn()
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj', onToolCallDelta })

    child.stdout.emit('data', toolUseStartLine(0, 'toolu_native', 'Bash'))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{"command":"ls"}'))
    // A native call does not stop the turn for us; the CLI's own loop
    // continues and eventually produces a normal result.
    child.stdout.emit('data', resultLine())
    const outcome = await promise

    expect(onToolCallDelta).not.toHaveBeenCalled()
    expect(outcome.toolCalls).toBeFalsy()
  })

  it('resets accumulated blocks on message_start, so only the last message before the stop is reported (Review Focus)', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })

    // First message: a native call only — must not leak into the final toolCalls.
    child.stdout.emit('data', messageStartLine('claude-sonnet-5'))
    child.stdout.emit('data', toolUseStartLine(0, 'toolu_native', 'Bash'))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{}'))
    // Second message: the client tool call that actually stops the turn.
    child.stdout.emit('data', messageStartLine('claude-sonnet-5'))
    child.stdout.emit('data', toolUseStartLine(0, 'toolu_mcp', 'mcp__client-tools__get_weather'))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{"location":"Paris"}'))
    child.stdout.emit('data', toolUseMessageDeltaLine({}))
    const outcome = await promise

    expect(outcome.toolCalls).toEqual([{ index: 0, id: 'toolu_mcp', name: 'get_weather', arguments: '{"location":"Paris"}' }])
  })

  it('actually clears a dangling MCP block from a prior message on message_start (not just a native one — review found the above test a vacuous check of this)', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })

    // First message: a real MCP block is opened but this message never gets
    // its own tool_use stop (the exact case the reset must cover — a
    // leftover entry in currentBlocks from a message that's already done).
    child.stdout.emit('data', messageStartLine('claude-sonnet-5'))
    child.stdout.emit('data', toolUseStartLine(1, 'toolu_leftover', 'mcp__client-tools__stale_call'))
    child.stdout.emit('data', inputJsonDeltaLine(1, '{"x":1}'))
    // Second message: a different MCP block that does stop the turn. If the
    // reset didn't clear the first message's entry, this would resolve with
    // two tool calls instead of one.
    child.stdout.emit('data', messageStartLine('claude-sonnet-5'))
    child.stdout.emit('data', toolUseStartLine(0, 'toolu_mcp', 'mcp__client-tools__get_weather'))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{"location":"Paris"}'))
    child.stdout.emit('data', toolUseMessageDeltaLine({}))
    const outcome = await promise

    expect(outcome.toolCalls).toEqual([{ index: 0, id: 'toolu_mcp', name: 'get_weather', arguments: '{"location":"Paris"}' }])
  })

  it('a message_delta tool_use stop with zero accumulated mcp blocks does not resolve the turn', async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const runner = createClaudeCliRunner(spawnFn)
    const { promise } = runner.runTurn({ content: 'hi', projectPath: '/app/workspace/proj' })

    child.stdout.emit('data', toolUseStartLine(0, 'toolu_native', 'Bash'))
    child.stdout.emit('data', inputJsonDeltaLine(0, '{}'))
    child.stdout.emit('data', toolUseMessageDeltaLine({})) // native-only stop — must not settle the promise
    child.stdout.emit('data', resultLine({ result: 'done after native tool' }))
    const outcome = await promise

    expect(outcome.text).toBe('done after native tool')
    expect(outcome.toolCalls).toBeFalsy()
  })
})
