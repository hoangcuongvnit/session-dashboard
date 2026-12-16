#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

import { refreshUsageCacheAsync, resolveStateDir } from './core.mjs'

function parseArg(flag) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined
}

const stateDir = resolveStateDir(parseArg('--data-dir'))
const lockPath = path.join(stateDir, 'cache', 'usage.lock')

try {
  await refreshUsageCacheAsync(stateDir, { force: true })
} finally {
  try {
    fs.unlinkSync(lockPath)
  } catch {
    // ignore
  }
}
