import express from 'express'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import * as pty from 'node-pty'
import { loadConfig } from './config.js'
import { isMainModule } from './isMainModule.js'
import { ensurePtyHelperExecutable } from './ptyHelper.js'
import { createLoginSession } from './loginSession.js'
import { createTurnSessions } from './turnSessions.js'
import { createTurnEvents } from './turnEvents.js'
import { createClaudeCliRunner } from './claudeCliRunner.js'
import { createChatCompletionsRouter } from './routes/chatCompletions.js'
import { createChatTurns } from './chatTurn.js'
import { createModelsRouter } from './routes/models.js'
import { createResponsesRouter } from './routes/responses.js'
import { createMessagesRouter } from './routes/messages.js'
import { createSessionStreamHandler } from './ws/sessionStream.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const publicDir = path.join(__dirname, '..', 'public')
const dotenvPath = path.join(__dirname, '..', '.env')

// DNS rebinding lets an attacker-controlled domain resolve to 127.0.0.1, so
// Origin and Host can be attacker-controlled *together* — comparing them to
// each other (the previous approach) proves nothing. Both are instead
// checked independently against a fixed hostname allowlist: loopback plus
// whatever hostnames the operator explicitly named via TRUSTED_HOSTS (e.g. a
// gateway's hostname on a private docker-compose network) — never a
// wildcard, so the deny-by-default posture holds for everything else.
const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]', '::1']

function buildTrustedHostnames(additional = []) {
  return new Set([...LOOPBACK_HOSTNAMES, ...additional])
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return null
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']')
    return end === -1 ? null : hostHeader.slice(0, end + 1)
  }
  return hostHeader.split(':')[0]
}

function isTrustedHostHeader(hostHeader, trustedHostnames) {
  const hostname = hostnameOf(hostHeader)
  return hostname !== null && trustedHostnames.has(hostname)
}

function createSameOriginOnly(trustedHostnames) {
  return function sameOriginOnly(req, res, next) {
    if (!isTrustedHostHeader(req.headers.host, trustedHostnames)) {
      return res.status(403).json({ error: { message: 'forbidden host', type: 'forbidden' } })
    }
    const origin = req.headers.origin
    if (origin) {
      let originHost
      try {
        originHost = new URL(origin).host
      } catch {
        return res.status(403).json({ error: { message: 'forbidden origin', type: 'forbidden' } })
      }
      if (!isTrustedHostHeader(originHost, trustedHostnames)) {
        return res.status(403).json({ error: { message: 'forbidden origin', type: 'forbidden' } })
      }
    }
    next()
  }
}

function createIsAllowedOrigin(trustedHostnames) {
  return function isAllowedOrigin({ req }) {
    if (!isTrustedHostHeader(req.headers.host, trustedHostnames)) return false
    const origin = req.headers.origin
    if (!origin) return true
    try {
      return isTrustedHostHeader(new URL(origin).host, trustedHostnames)
    } catch {
      return false
    }
  }
}

// Anything under /v1 that no route claimed. Express's own fallback is an
// HTML page, which an OpenAI SDK surfaces verbatim as the error message.
function apiNotFound(req, res, next) {
  if (!req.path.startsWith('/v1/') && req.path !== '/v1') return next()
  res.status(404).json({
    error: { message: `Unknown endpoint: ${req.method} ${req.path}`, type: 'invalid_request_error', param: null, code: 'unknown_url' },
  })
}

// Failures raised before a route runs (a body that is too large or is not
// valid JSON) and anything a route let escape. Always the OpenAI error
// shape, never Express's HTML page with a stack trace and file paths in it.
function apiErrorHandler(bodyLimit) {
  return (err, _req, res, next) => {
    if (res.headersSent) return next(err)
    res.set('x-should-retry', 'false')
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        error: { message: `Request body is larger than the ${bodyLimit} limit (set BODY_LIMIT to raise it)`, type: 'invalid_request_error', param: null, code: 'request_too_large' },
      })
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: { message: 'Request body is not valid JSON', type: 'invalid_request_error', param: null, code: 'invalid_json' },
      })
    }
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500
    res.status(status).json({
      error: { message: status === 500 ? 'internal error' : String(err.message), type: status === 500 ? 'server_error' : 'invalid_request_error', param: null, code: null },
    })
  }
}

export function createApp({ turnSessions, runner, events, timeoutMs = 120000, trustedHosts = [], bodyLimit = '25mb', turns } = {}) {
  const app = express()
  app.use(createSameOriginOnly(buildTrustedHostnames(trustedHosts)))
  app.use(express.json({ limit: bodyLimit }))
  app.use(express.static(publicDir))

  // One instance for every endpoint, so the one-turn-per-session lock holds
  // across them rather than per route.
  turns ??= createChatTurns({ sessions: turnSessions, runner, timeoutMs, events })
  // The subscription's usage windows as last reported by the CLI (null
  // until the first turn has run): what the dashboard's usage panel shows.
  app.get('/api/limits', (_req, res) => res.json({ rate_limit: turns.rateLimit() }))
  app.use(createModelsRouter())
  app.use(createChatCompletionsRouter({ sessions: turnSessions, runner, timeoutMs, events, turns }))
  app.use(createResponsesRouter({ sessions: turnSessions, runner, timeoutMs, events, turns }))
  app.use(createMessagesRouter({ sessions: turnSessions, runner, timeoutMs, events, turns }))
  app.use(apiNotFound)
  app.use(apiErrorHandler(bodyLimit))
  return app
}

export function createServer(config, spawnFn) {
  const events = createTurnEvents()
  const turnSessions = createTurnSessions(undefined, events)
  const loginSession = createLoginSession(spawnFn, {
    readinessTimeoutMs: config.readinessTimeoutMs,
    readinessSettleMs: config.readinessSettleMs,
    claudeStateFile: config.claudeStateFile,
  })
  const runner = createClaudeCliRunner()
  const turns = createChatTurns({ sessions: turnSessions, runner, timeoutMs: config.execTimeoutMs ?? 120000, events })
  const app = createApp({
    turnSessions,
    runner,
    events,
    turns,
    timeoutMs: config.execTimeoutMs,
    trustedHosts: config.trustedHosts,
    bodyLimit: config.bodyLimit,
  })
  const httpServer = http.createServer(app)
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/api/session/stream',
    verifyClient: createIsAllowedOrigin(buildTrustedHostnames(config.trustedHosts)),
  })
  wss.on('connection', createSessionStreamHandler({ turnSessions, events, loginSession, limits: turns.rateLimit }))
  return { app, httpServer, wss }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  // Variables already set in the environment win over the file's.
  if (fs.existsSync(dotenvPath)) process.loadEnvFile(dotenvPath)
  ensurePtyHelperExecutable()
  const config = loadConfig()
  const { httpServer } = createServer(config, pty.spawn)
  httpServer.listen(config.port, config.host)
}
