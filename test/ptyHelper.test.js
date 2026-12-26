import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensurePtyHelperExecutable } from '../src/ptyHelper.js'

describe('ensurePtyHelperExecutable', () => {
  function packageWithHelper(mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-pty-'))
    const helper = path.join(dir, 'prebuilds', 'darwin-arm64', 'spawn-helper')
    fs.mkdirSync(path.dirname(helper), { recursive: true })
    fs.writeFileSync(helper, '', { mode })
    return { dir, helper }
  }

  it('makes the bundled helper executable when the package shipped it without the bit', () => {
    const { dir, helper } = packageWithHelper(0o644)
    ensurePtyHelperExecutable(dir, 'darwin-arm64')
    expect(fs.statSync(helper).mode & 0o777).toBe(0o755)
  })

  it('does nothing on a platform with no bundled helper', () => {
    const { dir, helper } = packageWithHelper(0o644)
    expect(() => ensurePtyHelperExecutable(dir, 'linux-x64')).not.toThrow()
    expect(fs.statSync(helper).mode & 0o777).toBe(0o644)
  })
})
