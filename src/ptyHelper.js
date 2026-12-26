import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const nodePtyDir = () => path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))

// node-pty 1.1.0 publishes its prebuilt macOS spawn-helper without the
// execute bit, so on a fresh install every PTY spawn (the dashboard's Sign
// In) fails with "posix_spawnp failed". Platforms that compile node-pty at
// install time have no prebuilt helper and nothing to repair.
export function ensurePtyHelperExecutable(packageDir = nodePtyDir(), platform = `${process.platform}-${process.arch}`) {
  const helper = path.join(packageDir, 'prebuilds', platform, 'spawn-helper')
  try {
    if ((fs.statSync(helper).mode & 0o111) !== 0o111) fs.chmodSync(helper, 0o755)
  } catch {
    // No bundled helper here, or an install this user cannot modify.
  }
}
