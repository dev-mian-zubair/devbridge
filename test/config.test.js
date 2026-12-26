import { describe, it, expect } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../src/config.js'

describe('loadConfig', () => {
  it('applies defaults when env vars are absent', () => {
    const cfg = loadConfig({})
    expect(cfg).toEqual({
      port: 3000,
      host: '127.0.0.1',
      claudeStateFile: path.join(os.homedir(), '.claude.json'),
      execTimeoutMs: 120000,
      readinessTimeoutMs: 5000,
      readinessSettleMs: 250,
      trustedHosts: [],
      bodyLimit: '25mb',
    })
  })

  it('overrides defaults from the given env object', () => {
    const cfg = loadConfig({
      PORT: '4000', HOST: '0.0.0.0', CLAUDE_CONFIG_DIR: '/x', EXEC_TIMEOUT_MS: '5000',
      READINESS_TIMEOUT_MS: '9000', READINESS_SETTLE_MS: '400', TRUSTED_HOSTS: 'litellm:4000,gateway', BODY_LIMIT: '2mb',
    })
    expect(cfg).toEqual({
      port: 4000,
      host: '0.0.0.0',
      claudeStateFile: '/x/.claude.json',
      execTimeoutMs: 5000,
      readinessTimeoutMs: 9000,
      readinessSettleMs: 400,
      trustedHosts: ['litellm:4000', 'gateway'],
      bodyLimit: '2mb',
    })
  })

  it('trims entries and drops empty ones from TRUSTED_HOSTS', () => {
    const cfg = loadConfig({ TRUSTED_HOSTS: ' litellm:4000 , , gateway ,' })
    expect(cfg.trustedHosts).toEqual(['litellm:4000', 'gateway'])
  })

  it('falls back to defaults when numeric env vars are not valid numbers', () => {
    const cfg = loadConfig({ PORT: 'abc', EXEC_TIMEOUT_MS: 'not-a-number' })
    expect(cfg.port).toBe(3000)
    expect(cfg.execTimeoutMs).toBe(120000)
  })
})
