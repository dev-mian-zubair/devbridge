import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { withTimeout } from './timeoutGuard.js'
import { SessionConflictError, InvalidProjectPathError } from './turnSessions.js'
import { extractText, serializeHistoryWithImages, parseImageUrl } from './historySerializer.js'

// A model/alias name becomes a `--model <value>` argv element, which Node's
// spawn() rejects synchronously if it contains a NUL byte (ERR_INVALID_ARG_VALUE).
// Restricting the charset up front means that failure mode is a clean 400
// instead of ever reaching the process-spawn layer.
const MODEL_PATTERN = /^[\w.\-:]+$/

// The CLI's own --effort flag only accepts these five levels; OpenAI's
// reasoning_effort also allows "none"/"minimal", which have no CLI
// equivalent to map onto.
const CLI_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const OPENAI_ONLY_EFFORT_LEVELS = new Set(['none', 'minimal'])

// A tool's name becomes an mcp__client-tools__<name> entry passed to the
// CLI's own --allowedTools flag, whose values the CLI parses for its own
// scoped-permission syntax (e.g. "Bash(git *)", or comma/space-separated
// lists per its --help text) — not just opaque argv strings. An
// unrestricted name could smuggle in an extra permission rule (e.g.
// unlocking the real Bash tool unattended, since --permission-prompts
// none approves anything it's told to). Restricting to OpenAI's own
// function-name charset closes that off entirely.
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

// OpenAI's own limit on how many stop sequences a single request may give.
const STOP_MAX_COUNT = 4

// Text parts anywhere; image parts on user messages only (the one place the
// underlying model accepts them).
function unsupportedPartError(role, contentArray) {
  for (const part of contentArray) {
    if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') continue
    if (part !== null && typeof part === 'object' && part.type === 'image_url') {
      if (role !== 'user') return 'image_url content parts are only supported on user messages'
      if (!parseImageUrl(part.image_url?.url)) {
        return 'image_url.url must be an http(s) URL or a base64 data URI of type image/png, image/jpeg, image/gif or image/webp'
      }
      continue
    }
    return 'message content must be a string or an array of {type: "text"} and {type: "image_url"} parts — other content types (audio, files) are not supported'
  }
  return null
}

// serializeHistory assumes every message has the shape OpenAI's own API
// guarantees (an object; tool_calls entries with a real function.name/
// arguments). A malformed message — a bare null in the array, a tool_calls
// entry missing its function — would otherwise throw inside serializeHistory,
// which Express 4 doesn't catch for an async handler: that's an unhandled
// rejection that takes the whole server down, not just this one request.
// Checking shape up front turns that into a clean 400. This also catches
// non-text content parts (e.g. an image) before they're silently dropped —
// the spec's anti-goal is a 400 there, never a best-effort loss of information.
function validateMessageShapes(messages) {
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return 'each message must be an object'
    }
    const { role, content, tool_calls: toolCalls, tool_call_id: toolCallId } = message

    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        if (
          tc === null || typeof tc !== 'object' ||
          typeof tc.id !== 'string' ||
          tc.function === null || typeof tc.function !== 'object' ||
          typeof tc.function.name !== 'string' ||
          typeof tc.function.arguments !== 'string'
        ) {
          return 'each tool_calls entry must be {id, function: {name, arguments}}'
        }
      }
    } else if (toolCalls !== undefined) {
      return 'tool_calls must be an array'
    }

    if (role === 'tool' && (typeof toolCallId !== 'string' || toolCallId.length === 0)) {
      return 'a tool message must have a string tool_call_id'
    }

    if (Array.isArray(content)) {
      const partError = unsupportedPartError(role, content)
      if (partError) return partError
    }
  }
  return null
}

const JSON_OBJECT_INSTRUCTION =
  'Respond with a single valid JSON object and nothing else: no prose before or after it, and no markdown code fence around it.'

// The model sometimes wraps JSON in a ```json fence despite being told not
// to; a client's JSON.parse rejects that, so one wrapping fence is removed.
export function stripJsonFence(text) {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text ?? '')
  return match ? match[1].trim() : text
}

export function validateRequest(body, sessionId, projectPath) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { error: 'sessionId, when given, must be a non-empty string (X-Session-Id header or body field)' }
  }
  if (typeof projectPath !== 'string' || projectPath.length === 0) {
    return { error: 'projectPath is required, as the X-Project-Path header or a body field' }
  }
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return { error: 'a non-empty messages array with a last message of text content is required' }
  }

  const shapeError = validateMessageShapes(body.messages)
  if (shapeError) {
    return { error: shapeError }
  }

  const { content, images } = serializeHistoryWithImages(body.messages)
  if (content.length === 0) {
    return { error: 'the message history must serialize to non-empty content' }
  }

  if (body.model !== undefined && (typeof body.model !== 'string' || !MODEL_PATTERN.test(body.model))) {
    return { error: 'model must contain only letters, numbers, dots, hyphens, underscores, or colons' }
  }

  // tools: a client-declared tool is bridged through a per-request MCP stub
  // server and intercepted before the CLI would ever dispatch to it — see
  // mcpBridge.js/claudeCliRunner.js. functions/function_call (the
  // deprecated aliases) are out of scope and stay rejected outright.
  if (Array.isArray(body.tools)) {
    const seenNames = new Set()
    for (const tool of body.tools) {
      if (tool?.type !== 'function' || typeof tool.function?.name !== 'string' || tool.function.name.length === 0) {
        return { error: 'each tools entry must be {type: "function", function: {name, ...}}' }
      }
      if (!TOOL_NAME_PATTERN.test(tool.function.name)) {
        return { error: 'tools[].function.name must match ^[A-Za-z0-9_-]{1,64}$ (OpenAI\'s own function-name charset)' }
      }
      if (seenNames.has(tool.function.name)) {
        return { error: 'tools[].function.name values must be unique' }
      }
      seenNames.add(tool.function.name)
    }
    // JSON.stringify escapes a literal NUL byte as the 6-character sequence
    // \u0000 rather than preserving the raw byte, so detecting it means
    // checking for that escaped form, not a literal '\0' in the output.
    if (JSON.stringify(body.tools).includes('\\u0000')) {
      return { error: 'tools must not contain a NUL byte' }
    }
  }

  // tool_choice: "auto"/"none" map directly onto whether the MCP bridge is
  // built at all. "required" and a forced named tool have no CLI flag that
  // actually forces a call — there's no equivalent of a hard guarantee here
  // — so both become a best-effort system-prompt instruction instead (see
  // claudeCliRunner.js's requireToolUse/forcedToolName), not a silent
  // no-op and not a 400. Both still need at least one tool to require.
  let requireToolUse = false
  let forcedToolName
  if (body.tool_choice === undefined || body.tool_choice === 'auto' || body.tool_choice === 'none') {
    // no-op
  } else if (body.tool_choice === 'required') {
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      return { error: 'tool_choice "required" needs a non-empty tools array' }
    }
    requireToolUse = true
  } else if (body.tool_choice?.type === 'function' && typeof body.tool_choice.function?.name === 'string') {
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      return { error: 'tool_choice naming a function needs a non-empty tools array' }
    }
    forcedToolName = body.tool_choice.function.name
    if (!body.tools.some((t) => t.function?.name === forcedToolName)) {
      return { error: 'tool_choice names a tool not present in tools' }
    }
    requireToolUse = true
  } else {
    return { error: 'tool_choice must be "auto", "none", "required", or {type: "function", function: {name}}' }
  }

  // stop: checked against the accumulated output text as it's generated
  // (see claudeCliRunner.js) — there's no CLI flag for this either, only a
  // runner-side text match, truncating the response at the first hit.
  let stopSequences
  if (body.stop !== undefined) {
    const rawStop = typeof body.stop === 'string' ? [body.stop] : body.stop
    if (
      !Array.isArray(rawStop) ||
      rawStop.length === 0 ||
      rawStop.length > STOP_MAX_COUNT ||
      rawStop.some((s) => typeof s !== 'string' || s.length === 0)
    ) {
      return { error: `stop must be a non-empty string or an array of 1-${STOP_MAX_COUNT} non-empty strings` }
    }
    if (rawStop.some((s) => s.includes('\0'))) {
      return { error: 'stop must not contain a NUL byte' }
    }
    stopSequences = rawStop
  }

  if (Array.isArray(body.functions) && body.functions.length > 0) {
    return { error: 'functions is not supported (deprecated alias of tools)' }
  }
  if (body.function_call !== undefined && body.function_call !== 'none') {
    return { error: 'function_call is not supported (deprecated alias of tool_choice)' }
  }

  // The CLI produces exactly one response per turn; silently returning a
  // single choice to a client that asked for and loops over several would
  // be a silent capability gap rather than a clear error.
  if (typeof body.n === 'number' && body.n > 1) {
    return { error: 'n greater than 1 is not supported: the CLI produces exactly one response per turn' }
  }

  // logprobs: the CLI exposes no token-level probabilities. Returning the
  // response's always-null logprobs field to a client that explicitly asked
  // for real data would silently misrepresent what happened, the same risk
  // as the tools gap above — worth a clear 400 instead.
  if (body.logprobs === true) {
    return { error: 'logprobs is not supported: the CLI has no token-level log probabilities to return' }
  }

  // modalities: the CLI only ever produces text. Requesting "audio" (or any
  // non-"text" modality) and silently getting text back instead would be a
  // silent capability gap rather than a clear error.
  if (Array.isArray(body.modalities) && body.modalities.some((m) => m !== 'text')) {
    return { error: 'modalities must be ["text"]: the CLI only produces text output' }
  }

  const systemParts = body.messages
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => extractText(m.content))
    .filter((t) => t)
  const systemPrompt = systemParts.length > 0 ? systemParts.join('\n\n') : undefined
  if (systemPrompt?.includes('\0')) {
    return { error: 'system message content must not contain a NUL byte' }
  }

  // OpenAI's "none"/"minimal" have no CLI level of their own. Newer OpenAI
  // SDKs and agent frameworks send them by default, so rejecting them fails
  // otherwise-valid requests; the CLI's lowest level is the closest match.
  let effort
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== null) {
    const requested = OPENAI_ONLY_EFFORT_LEVELS.has(body.reasoning_effort) ? 'low' : body.reasoning_effort
    if (typeof requested !== 'string' || !CLI_EFFORT_LEVELS.has(requested)) {
      return { error: `reasoning_effort must be one of none, minimal, ${[...CLI_EFFORT_LEVELS].join(', ')}`, param: 'reasoning_effort' }
    }
    effort = requested
  }

  // response_format: "text" (default) is a no-op. "json_schema" maps onto
  // the CLI's own --json-schema flag, which is enforced. "json_object" is
  // an instruction plus a clean-up (see JSON_OBJECT_INSTRUCTION): it has no
  // schema to enforce, and forcing a schema-less object through
  // --json-schema made the model return `{}` or turn numbers and arrays
  // into strings.
  let jsonSchema
  let jsonObject = false
  if (body.response_format !== undefined) {
    const type = body.response_format?.type
    if (type === undefined || type === 'text') {
      // no-op
    } else if (type === 'json_object') {
      jsonObject = true
    } else if (type === 'json_schema') {
      const schema = body.response_format.json_schema?.schema
      if (schema === undefined || schema === null || typeof schema !== 'object') {
        return { error: 'response_format.json_schema.schema is required and must be an object' }
      }
      jsonSchema = schema
    } else {
      return { error: 'response_format.type must be one of text, json_object, json_schema' }
    }
  }
  if (jsonSchema && JSON.stringify(jsonSchema).includes('\0')) {
    return { error: 'response_format.json_schema must not contain a NUL byte' }
  }

  const activeTools = body.tool_choice === 'none' || !Array.isArray(body.tools) || body.tools.length === 0 ? null : body.tools

  // max_tokens (and its newer name) caps one response's output, reasoning
  // included, exactly as on the real API.
  let maxOutputTokens
  const requestedMax = body.max_completion_tokens ?? body.max_tokens
  if (requestedMax !== undefined && requestedMax !== null) {
    if (!Number.isInteger(requestedMax) || requestedMax < 1) {
      return { error: 'max_tokens / max_completion_tokens must be a positive integer', param: body.max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens' }
    }
    maxOutputTokens = requestedMax
  }

  const extraInstruction = jsonObject ? JSON_OBJECT_INSTRUCTION : undefined

  return { content, images, systemPrompt, extraInstruction, maxOutputTokens, effort, jsonSchema, jsonObject, tools: activeTools, requireToolUse, forcedToolName, stopSequences }
}

// Claude Code's own usage accounting splits input tokens into a fresh
// portion and two cache tiers (cache_read/cache_creation); all three were
// still tokens of context the turn paid for, so prompt_tokens is their sum
// rather than just input_tokens, which would under-report real cost on any
// turn after the first in a session.
export function mapUsage(usage) {
  const promptTokens = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0)
  const completionTokens = usage?.output_tokens ?? 0
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: usage?.cache_read_input_tokens ?? 0 },
  }
}

// `tool_calls` only when the turn actually produced client tool calls. The
// CLI also reports stop_reason "tool_use" when it ends a --json-schema turn
// on its own internal StructuredOutput tool; that is a finished answer, and
// a client told "tool_calls" would go looking for calls that don't exist.
export function mapFinishReason(result) {
  if (result.stopReason === 'max_tokens') return 'length'
  if (result.stopReason === 'tool_use' && result.toolCalls?.length) return 'tool_calls'
  return 'stop'
}

// The CLI names why a turn failed on its `assistant` event (`error`) and
// gives the upstream HTTP status on its result line (`api_error_status`).
// Mapping those onto the statuses OpenAI documents is what lets a client
// tell "sign in again" from "wrong model name" from "slow down" — all of
// which used to arrive as the same 500.
const ERROR_KINDS = {
  authentication_failed: { status: 401, type: 'authentication_error', code: 'not_signed_in', noRetry: true },
  model_not_found: { status: 404, type: 'invalid_request_error', code: 'model_not_found', param: 'model', noRetry: true },
  rate_limit: { status: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  billing_error: { status: 429, type: 'insufficient_quota', code: 'insufficient_quota', noRetry: true },
  overloaded: { status: 503, type: 'server_error', code: 'overloaded' },
  invalid_request: { status: 400, type: 'invalid_request_error', noRetry: true },
}
const KIND_BY_UPSTREAM_STATUS = { 400: 'invalid_request', 413: 'invalid_request', 401: 'authentication_failed', 403: 'authentication_failed', 404: 'model_not_found', 429: 'rate_limit', 503: 'overloaded', 529: 'overloaded' }

function secondsUntil(resetsAt, now = Date.now()) {
  if (typeof resetsAt !== 'number') return undefined
  const seconds = Math.ceil(resetsAt - now / 1000)
  return seconds > 0 ? seconds : undefined
}

export function classifyTurnError(result, rateLimit) {
  const text = result.text || 'the assistant turn ended in an error'
  const kindName = ERROR_KINDS[result.errorKind] ? result.errorKind : KIND_BY_UPSTREAM_STATUS[result.apiErrorStatus]
  const kind = ERROR_KINDS[kindName]
  if (!kind) {
    // Not retried: the turn may already have done work, and nothing says a
    // second attempt would end differently.
    const code = result.errorKind ?? (result.subtype && result.subtype !== 'success' ? result.subtype : null)
    return { status: 500, message: text, type: 'assistant_error', code, param: null, noRetry: true }
  }
  const failure = { status: kind.status, message: text, type: kind.type, code: kind.code ?? null, param: kind.param ?? null, noRetry: Boolean(kind.noRetry) }
  if (kindName === 'authentication_failed') {
    failure.message = `${text} — DevBridge has no signed-in Claude session: open the DevBridge dashboard and click Sign In.`
  }
  if (kindName === 'rate_limit') {
    failure.retryAfter = secondsUntil(rateLimit?.resetsAt)
  }
  return failure
}

function invalid(message, param = null) {
  return { status: 400, message, type: 'invalid_request_error', code: null, param, noRetry: true }
}

// One shared path from "an OpenAI-chat-shaped body" to "a finished turn",
// used by every endpoint (chat completions, Responses, Anthropic Messages).
// Each route only translates its own wire format to and from this; request
// validation, the one-turn-per-session lock, timeouts, error classification
// and dashboard bookkeeping all live here so the endpoints cannot drift.
export function createChatTurns({ sessions, runner, timeoutMs, events, maxAnonymousSessions = 50, maxNamedSessions = 50 }) {
  const busySessions = new Set()
  // Least recently used first. A session record only feeds the dashboard,
  // but holds its latest conversation text, so neither kind may pile up.
  const anonymousSessionIds = new Set()
  const namedSessionIds = new Set()
  let latestRateLimit = null

  function pruneSessions(ids, max) {
    for (const id of ids) {
      if (ids.size <= max) return
      if (busySessions.has(id)) continue
      ids.delete(id)
      sessions.remove?.(id)
    }
  }

  function begin({ sessionId: givenSessionId, projectPath: givenProjectPath, body }) {
    // No stock OpenAI client sends a session id, so a missing one gets a
    // generated id of its own: the request works with zero setup, and never
    // shares (or waits on) another caller's one-turn-at-a-time lock.
    const anonymous = givenSessionId === undefined || givenSessionId === null || givenSessionId === ''
    const sessionId = anonymous ? `anon-${randomUUID()}` : givenSessionId
    // Nothing touches the filesystem, so a fixed, always-present directory
    // is a safe default; an explicitly given path (even a bad one) wins.
    const projectPath = givenProjectPath || os.tmpdir()

    const validation = validateRequest(body, sessionId, projectPath)
    if (validation.error) return { failure: invalid(validation.error, validation.param ?? null) }

    try {
      sessions.ensure(sessionId, projectPath)
    } catch (err) {
      if (err instanceof SessionConflictError) return { failure: { status: 409, message: err.message, type: 'session_conflict', code: null, param: null, noRetry: true } }
      if (err instanceof InvalidProjectPathError) return { failure: { status: 400, message: err.message, type: 'invalid_project_path', code: null, param: null, noRetry: true } }
      return { failure: { status: 500, message: 'internal error', type: 'server_error', code: null, param: null } }
    }

    if (busySessions.has(sessionId)) {
      return { failure: { status: 503, message: 'a turn is already in progress for this session', type: 'session_busy', code: null, param: null, retryAfter: 1 } }
    }
    busySessions.add(sessionId)
    const recentIds = anonymous ? anonymousSessionIds : namedSessionIds
    recentIds.delete(sessionId)
    recentIds.add(sessionId)

    const { model } = body
    const { content, images, systemPrompt, extraInstruction, maxOutputTokens, effort, jsonSchema, jsonObject, tools, requireToolUse, forcedToolName, stopSequences } = validation
    // Structured answers are delivered whole, once the turn has ended:
    // json_schema output never arrives as text deltas at all (see below),
    // and json_object output may need a code fence removed first.
    const wholeText = Boolean(jsonSchema) || jsonObject
    sessions.recordRequestStart(sessionId, { model: model ?? null, messageCount: body.messages.length, lastUserMessage: content })
    const publishDelta = (text) => events.publish({ type: 'session:delta', sessionId, text })

    // Resolves to { result } or { failure }; never rejects. Calls
    // runner.runTurn synchronously, before its first await, so a streaming
    // route can commit its response headers right after calling this.
    async function run({ res, onDelta, onToolCallDelta } = {}) {
      const { promise: rawPromise, kill } = runner.runTurn({
        content,
        images,
        projectPath,
        model,
        systemPrompt,
        extraInstruction,
        maxOutputTokens,
        effort,
        jsonSchema,
        tools,
        requireToolUse,
        forcedToolName,
        stopSequences,
        // A json_schema turn's answer never arrives as text deltas: the CLI
        // delivers it through its internal StructuredOutput tool, and any
        // text it does stream is prose around that call. Forwarding those
        // deltas would give the client prose (or nothing) instead of JSON,
        // so the validated result is delivered once, when the turn ends.
        onDelta: wholeText
          ? undefined
          : (text) => {
              onDelta?.(text)
              publishDelta(text)
            },
        onToolCallDelta,
        onRateLimit: (rateLimit) => {
          latestRateLimit = { ...rateLimit, observedAt: Date.now() }
          events.publish({ type: 'limits:update', rateLimit: latestRateLimit })
        },
      })
      // The lock is released once the underlying process has actually
      // exited (success, failure, or killed) — not merely once this
      // request's response has finished — so a client retry can't race a
      // still-exiting process for the same session.
      rawPromise.catch(() => {}).finally(() => {
        busySessions.delete(sessionId)
        pruneSessions(anonymousSessionIds, maxAnonymousSessions)
        pruneSessions(namedSessionIds, maxNamedSessions)
      })
      res?.on('close', kill)

      try {
        const result = await withTimeout(rawPromise, kill, timeoutMs)
        sessions.setClaudeSessionId(sessionId, result.claudeSessionId)
        if (result.isError) {
          const failure = classifyTurnError(result, latestRateLimit)
          sessions.recordError(sessionId, { message: failure.message, code: failure.code ?? result.subtype })
          return { failure }
        }
        if (jsonObject) result.text = stripJsonFence(result.text)
        if (wholeText && result.text) publishDelta(result.text)
        sessions.recordResult(sessionId, { content: result.text, finishReason: mapFinishReason(result), usage: mapUsage(result.usage) })
        return { result }
      } catch (err) {
        if (err.message === 'timeout') {
          sessions.recordError(sessionId, { message: 'timed out waiting for a response', code: 'timeout' })
          return { failure: { status: 504, message: 'timed out waiting for a response', type: 'timeout', code: null, param: null } }
        }
        sessions.recordError(sessionId, { message: err.message, code: 'server_error' })
        return { failure: { status: 500, message: err.message, type: 'server_error', code: null, param: null } }
      } finally {
        res?.off('close', kill)
      }
    }

    return { turn: { sessionId, model, wholeText, run } }
  }

  return { begin, rateLimit: () => latestRateLimit }
}
