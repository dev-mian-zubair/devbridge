import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

// Runs the real entry point from a copy of the project, so the install path
// and the .env next to it are the test's own.
describe('node src/server.js', () => {
  let child, install

  afterEach(() => {
    child?.kill('SIGKILL')
    fs.rmSync(install, { recursive: true, force: true })
  })

  async function start(dirName, { dotenv, env = {} }) {
    install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-startup-')))
    const root = path.join(install, dirName)
    for (const entry of ['src', 'public', 'package.json']) fs.cpSync(path.join(repo, entry), path.join(root, entry), { recursive: true })
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
    if (dotenv) fs.writeFileSync(path.join(root, '.env'), dotenv)
    const { PORT, HOST, ...inherited } = process.env
    child = spawn(process.execPath, ['src/server.js'], { cwd: root, env: { ...inherited, ...env }, stdio: 'ignore' })
  }

  async function reachable(port) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        return (await fetch(`http://127.0.0.1:${port}/v1/models`)).status === 200
      } catch {
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    return false
  }

  it('starts from an install path containing a space', async () => {
    const port = await freePort()
    await start('my projects', { env: { PORT: String(port) } })
    expect(await reachable(port)).toBe(true)
  }, 10000)

  it('reads settings from .env', async () => {
    const port = await freePort()
    await start('devbridge', { dotenv: `PORT=${port}\n` })
    expect(await reachable(port)).toBe(true)
  }, 10000)

  it('lets a variable set in the environment win over .env', async () => {
    const [port, dotenvPort] = [await freePort(), await freePort()]
    await start('devbridge', { dotenv: `PORT=${dotenvPort}\n`, env: { PORT: String(port) } })
    expect(await reachable(port)).toBe(true)
  }, 10000)
})
