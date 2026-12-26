import { describe, it, expect, vi, afterEach } from 'vitest'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createLoginSession, writeFileAtomically } from '../src/loginSession.js'

function fakePty() {
  const dataHandlers = []
  const exitHandlers = []
  return {
    write: vi.fn(),
    kill: vi.fn(),
    onData(cb) { dataHandlers.push(cb); return { dispose: vi.fn() } },
    onExit(cb) { exitHandlers.push(cb) },
    emitData(chunk) { for (const cb of dataHandlers) cb(chunk) },
    emitExit() { for (const cb of exitHandlers) cb() },
  }
}

function fakeSpawnFactory() {
  const ptys = []
  const spawnFn = vi.fn(() => {
    const pty = fakePty()
    ptys.push(pty)
    return pty
  })
  return { spawnFn, ptys }
}

// A fixed path (not a real mkdtemp call) keeps tests deterministic and
// free of real filesystem side effects, and lets two separately-created
// sessions in the same test agree on "the same directory" where needed.
// readFileSync/writeFileSync share one in-memory store so a later read
// sees an earlier write — real enough to test ensureCwdTrusted and
// removeCwdTrust acting on the same backing "file" in sequence.
function fakeFsFactory({ loginCwd = '/tmp/devbridge-login-test', initialConfig = { projects: {} } } = {}) {
  let stored = JSON.stringify(initialConfig)
  return {
    mkdtempSync: vi.fn(() => loginCwd),
    realpathSync: vi.fn((p) => p),
    chmodSync: vi.fn(),
    rmSync: vi.fn(),
    readFileSync: vi.fn(() => stored),
    writeFileSync: vi.fn((_path, content) => { stored = content }),
  }
}

// start() resolves once the PTY signals readiness (the alt-screen marker)
// and a short settle window passes — drive both, then hand back the PTY
// that was just spawned for the test to inspect/drive further.
async function startAndSignalReady(session, ptys, onOutput = vi.fn()) {
  const startPromise = session.start(onOutput)
  const pty = ptys[ptys.length - 1]
  pty.emitData('\u001b[?1049h')
  await vi.advanceTimersByTimeAsync(50)
  await startPromise
  return pty
}

describe('createLoginSession', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('spawns the CLI and types /login once the PTY signals readiness', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    const pty = await startAndSignalReady(session, ptys)
    expect(spawnFn).toHaveBeenCalledTimes(1)
    expect(pty.write).toHaveBeenCalledWith('/login\r')
  })

  it('spawns outside any real project directory (never the server process\'s own cwd)', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    await startAndSignalReady(session, ptys)
    const [, , options] = spawnFn.mock.calls[0]
    expect(options.cwd).not.toBe(process.cwd())
  })

  describe('private login directory (never the shared, world-writable os.tmpdir())', () => {
    it('spawns in a freshly created directory under os.tmpdir(), not os.tmpdir() itself', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFs })
      await startAndSignalReady(session, ptys)

      const [, , options] = spawnFn.mock.calls[0]
      expect(options.cwd).not.toBe(os.tmpdir())
      expect(fakeFs.mkdtempSync).toHaveBeenCalledTimes(1)
      expect(fakeFs.mkdtempSync.mock.calls[0][0]).toContain(os.tmpdir())
      expect(options.cwd).toBe(fakeFs.mkdtempSync.mock.results[0].value)
    })

    it('locks the login directory down to 0700', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFs })
      await startAndSignalReady(session, ptys)
      expect(fakeFs.chmodSync).toHaveBeenCalledWith(fakeFs.mkdtempSync.mock.results[0].value, 0o700)
    })

    it('removes the login directory and its trust entry on dispose()', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      await startAndSignalReady(session, ptys)
      const loginCwd = fakeFs.mkdtempSync.mock.results[0].value

      session.dispose()
      expect(fakeFs.rmSync).toHaveBeenCalledWith(loginCwd, { recursive: true, force: true })
      const lastWrite = fakeFs.writeFileSync.mock.calls.at(-1)
      expect(JSON.parse(lastWrite[1]).projects[loginCwd]).toBeUndefined()
    })

    // Confirmed against the real CLI: it saves its state file once more
    // while exiting, which puts back the entry dispose() just removed.
    it('removes the trust entry again if the CLI writes it back while being killed', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      const pty = await startAndSignalReady(session, ptys)
      const loginCwd = fakeFs.mkdtempSync.mock.results[0].value

      session.dispose()
      fakeFs.writeFileSync('/data/.claude/.claude.json', JSON.stringify({ projects: { [loginCwd]: { hasTrustDialogAccepted: true } } }))
      pty.emitExit()
      expect(JSON.parse(fakeFs.readFileSync()).projects).toEqual({})
    })

    it('removes the login directory and its trust entry when the PTY exits on its own', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      const pty = await startAndSignalReady(session, ptys)
      const loginCwd = fakeFs.mkdtempSync.mock.results[0].value

      pty.emitExit()
      expect(fakeFs.rmSync).toHaveBeenCalledWith(loginCwd, { recursive: true, force: true })
      const lastWrite = fakeFs.writeFileSync.mock.calls.at(-1)
      expect(JSON.parse(lastWrite[1]).projects[loginCwd]).toBeUndefined()
    })
  })

  describe('pre-trusting the login cwd (skips the interactive workspace-trust dialog)', () => {
    // --dangerously-skip-permissions can't be used: the CLI refuses it
    // outright when running as root, which this container always does.
    // Pre-registering the login cwd as already-trusted in .claude.json
    // (the same field the CLI itself writes when a human accepts the
    // dialog) has the same effect without that restriction.
    it('marks the login cwd trusted in .claude.json before spawning', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      await startAndSignalReady(session, ptys)

      const loginCwd = fakeFs.mkdtempSync.mock.results[0].value
      expect(fakeFs.writeFileSync).toHaveBeenCalledTimes(1)
      const [writtenPath, writtenContent] = fakeFs.writeFileSync.mock.calls[0]
      expect(writtenPath).toBe('/data/.claude/.claude.json')
      expect(JSON.parse(writtenContent).projects[loginCwd].hasTrustDialogAccepted).toBe(true)
    })

    // Confirmed against the real CLI: macOS temp directories sit behind a
    // symlink (/var -> /private/var) and the CLI looks trust up by the
    // resolved path, so an entry under the unresolved one is ignored.
    it('trusts, spawns in and cleans up the resolved path when the temp directory is behind a symlink', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory({ loginCwd: '/var/tmp/devbridge-login-x' })
      fakeFs.realpathSync = vi.fn((p) => `/private${p}`)
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      await startAndSignalReady(session, ptys)

      const resolved = '/private/var/tmp/devbridge-login-x'
      expect(Object.keys(JSON.parse(fakeFs.writeFileSync.mock.calls[0][1]).projects)).toEqual([resolved])
      expect(spawnFn.mock.calls[0][2].cwd).toBe(resolved)
      session.dispose()
      expect(JSON.parse(fakeFs.writeFileSync.mock.calls.at(-1)[1]).projects).toEqual({})
    })

    it('does not rewrite the config when the login cwd is already trusted', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const loginCwd = '/tmp/devbridge-login-shared'
      const fakeFs = fakeFsFactory({ loginCwd, initialConfig: { projects: { [loginCwd]: { hasTrustDialogAccepted: true } } } })
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      await startAndSignalReady(session, ptys)
      expect(fakeFs.writeFileSync).not.toHaveBeenCalled()
    })

    it('still spawns when the config file does not exist yet (a container that has never logged in)', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      fakeFs.readFileSync = vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) })
      const session = createLoginSession(spawnFn, {
        readinessTimeoutMs: 1000, readinessSettleMs: 10, claudeStateFile: '/data/.claude/.claude.json', ...fakeFs,
      })
      await expect(startAndSignalReady(session, ptys)).resolves.toBeTruthy()
      expect(fakeFs.writeFileSync).not.toHaveBeenCalled()
    })

    it('still spawns without touching .claude.json when claudeStateFile is not given', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const fakeFs = fakeFsFactory()
      const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFs })
      await startAndSignalReady(session, ptys)
      expect(fakeFs.readFileSync).not.toHaveBeenCalled()
      expect(fakeFs.writeFileSync).not.toHaveBeenCalled()
      expect(spawnFn).toHaveBeenCalledTimes(1)
    })
  })

  it('forwards PTY output to the subscribed listener', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    const onOutput = vi.fn()
    const pty = await startAndSignalReady(session, ptys, onOutput)
    pty.emitData('visit https://example.com code ABC123')
    expect(onOutput).toHaveBeenCalledWith('visit https://example.com code ABC123')
  })

  it('reuses the same PTY on a second start() call instead of spawning again', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    await startAndSignalReady(session, ptys)
    await session.start(vi.fn())
    expect(spawnFn).toHaveBeenCalledTimes(1)
  })

  it('a second start() call also subscribes its listener to the existing PTY', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    const first = vi.fn()
    const pty = await startAndSignalReady(session, ptys, first)
    const second = vi.fn()
    await session.start(second)
    pty.emitData('more output')
    expect(first).toHaveBeenCalledWith('more output')
    expect(second).toHaveBeenCalledWith('more output')
  })

  it('input() writes to the active PTY', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    const pty = await startAndSignalReady(session, ptys)
    session.input('pasted-code\r')
    expect(pty.write).toHaveBeenCalledWith('pasted-code\r')
  })

  it('input() is a no-op when there is no active session', () => {
    const session = createLoginSession(vi.fn())
    expect(() => session.input('x')).not.toThrow()
  })

  it('dispose() kills the active PTY and allows a fresh start() to spawn a new one', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    const pty = await startAndSignalReady(session, ptys)
    session.dispose()
    expect(pty.kill).toHaveBeenCalledTimes(1)
    expect(session.isActive()).toBe(false)

    await startAndSignalReady(session, ptys)
    expect(spawnFn).toHaveBeenCalledTimes(2)
  })

  it('isActive() reflects whether a login session is currently running', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    expect(session.isActive()).toBe(false)
    await startAndSignalReady(session, ptys)
    expect(session.isActive()).toBe(true)
  })

  it('disposes itself automatically once the GC timeout elapses', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, gcTimeoutMs: 1000, ...fakeFsFactory() })
    const pty = await startAndSignalReady(session, ptys)
    expect(session.isActive()).toBe(true)
    await vi.advanceTimersByTimeAsync(1001)
    expect(session.isActive()).toBe(false)
    expect(pty.kill).toHaveBeenCalledTimes(1)
  })

  it('clears the GC timer when the PTY exits on its own', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, gcTimeoutMs: 1000, ...fakeFsFactory() })
    const pty = await startAndSignalReady(session, ptys)
    pty.emitExit()
    expect(session.isActive()).toBe(false)
    // No second kill() from the GC timer firing after the process already exited on its own.
    await vi.advanceTimersByTimeAsync(1001)
    expect(pty.kill).not.toHaveBeenCalled()
  })

  describe('detach() — bounded teardown instead of either extreme', () => {
    // Neither "kill on the instant any one connection drops" (killed a real,
    // already-succeeded login when the connection that started it closed —
    // see sessionStream.js) nor "never kill on disconnect" (leaves a truly
    // abandoned session alive, and attachable by another connection, for
    // the full 5-minute GC window) is right. A short grace period threads
    // the needle: a reload/reconnect survives, true abandonment is cleaned
    // up promptly.
    it('does nothing when there is no active session', () => {
      const session = createLoginSession(vi.fn())
      expect(() => session.detach(vi.fn())).not.toThrow()
    })

    it('does not dispose while other listeners remain attached', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, disconnectGraceMs: 1000, ...fakeFsFactory() })
      const first = vi.fn()
      const pty = await startAndSignalReady(session, ptys, first)
      const second = vi.fn()
      await session.start(second)

      session.detach(first)
      await vi.advanceTimersByTimeAsync(1001)
      expect(session.isActive()).toBe(true)
      expect(pty.kill).not.toHaveBeenCalled()
    })

    it('disposes after the grace period once the last listener detaches', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, disconnectGraceMs: 1000, ...fakeFsFactory() })
      const onOutput = vi.fn()
      const pty = await startAndSignalReady(session, ptys, onOutput)

      session.detach(onOutput)
      expect(session.isActive()).toBe(true) // not immediate
      await vi.advanceTimersByTimeAsync(1001)
      expect(session.isActive()).toBe(false)
      expect(pty.kill).toHaveBeenCalledTimes(1)
    })

    it('a reconnect within the grace period cancels the pending disposal', async () => {
      vi.useFakeTimers()
      const { spawnFn, ptys } = fakeSpawnFactory()
      const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, disconnectGraceMs: 1000, ...fakeFsFactory() })
      const onOutput = vi.fn()
      const pty = await startAndSignalReady(session, ptys, onOutput)

      session.detach(onOutput)
      await vi.advanceTimersByTimeAsync(500)
      await session.start(vi.fn()) // reconnect before the 1000ms grace period elapses

      await vi.advanceTimersByTimeAsync(600) // past the original deadline
      expect(session.isActive()).toBe(true)
      expect(pty.kill).not.toHaveBeenCalled()
    })
  })

  it('a listener that throws does not block delivery to the other listeners', async () => {
    vi.useFakeTimers()
    const { spawnFn, ptys } = fakeSpawnFactory()
    const session = createLoginSession(spawnFn, { readinessTimeoutMs: 1000, readinessSettleMs: 10, ...fakeFsFactory() })
    const broken = vi.fn(() => { throw new Error('socket closed') })
    const pty = await startAndSignalReady(session, ptys, broken)
    const healthy = vi.fn()
    await session.start(healthy)

    expect(() => pty.emitData('chunk')).not.toThrow()
    expect(healthy).toHaveBeenCalledWith('chunk')
  })
})

// Outside Docker the state file is the user's live ~/.claude.json, which
// other running Claude Code processes read at any moment.
describe('writeFileAtomically', () => {
  function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-atomic-'))
  }

  it('replaces the content, keeps the file private, and leaves no temp file behind', () => {
    const dir = tempDir()
    const file = path.join(dir, '.claude.json')
    fs.writeFileSync(file, 'old', { mode: 0o600 })
    const before = fs.statSync(file).ino
    writeFileAtomically(file, 'new')
    expect(fs.readFileSync(file, 'utf8')).toBe('new')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(file).ino).not.toBe(before)
    expect(fs.readdirSync(dir)).toEqual(['.claude.json'])
  })

  it('writes through a symlink instead of replacing it with a plain file', () => {
    const dir = tempDir()
    const target = path.join(dir, 'real.json')
    const link = path.join(dir, '.claude.json')
    fs.writeFileSync(target, 'old')
    fs.symlinkSync(target, link)
    writeFileAtomically(link, 'new')
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(target, 'utf8')).toBe('new')
  })
})
