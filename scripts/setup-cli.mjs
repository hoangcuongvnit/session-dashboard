#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readJson, writeJsonAtomic } from './core.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const STATUSLINE_SCRIPT = path.join(SCRIPT_DIR, 'statusline.mjs')
const WATCH_SCRIPT = path.join(SCRIPT_DIR, 'watch.mjs')
const LAUNCHER_SCRIPT = path.join(SCRIPT_DIR, 'agy-dash.mjs')
const SETTINGS_PATH = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')
const DEFAULT_BIN_DIR = path.join(os.homedir(), '.local', 'bin')

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

const VALID_MODES = new Set(['auto', 'dashboard', 'compact', 'band', 'full'])
const mode = parseArg('--mode', 'auto')
const settingsPath = parseArg('--settings', SETTINGS_PATH)
const binDir = parseArg('--bin-dir', DEFAULT_BIN_DIR)
const apply = process.argv.includes('--apply')
const remove = process.argv.includes('--remove')
const stack = process.argv.includes('--stack')
const installBin = process.argv.includes('--install-bin')

if (!VALID_MODES.has(mode)) {
  console.error(`Invalid --mode "${mode}". Use one of: auto, dashboard, compact, band, full`)
  process.exit(1)
}

function quoteShell(p) {
  return /\s/.test(p) ? `"${p}"` : p
}

function installLauncherShim(targetDir) {
  const binPath = path.join(targetDir, 'agy-dash')
  fs.mkdirSync(targetDir, { recursive: true })
  try {
    fs.chmodSync(LAUNCHER_SCRIPT, 0o755)
  } catch {
    // ignore chmod error
  }
  const shim = `#!/bin/sh\nexec node ${quoteShell(LAUNCHER_SCRIPT)} "$@"\n`
  fs.writeFileSync(binPath, shim, { mode: 0o755 })
  return binPath
}

function removeLauncherShim(targetDir) {
  const binPath = path.join(targetDir, 'agy-dash')
  try {
    const content = fs.readFileSync(binPath, 'utf8')
    if (content.includes('agy-dash.mjs')) {
      fs.unlinkSync(binPath)
      return binPath
    }
  } catch {
    // not present or not managed by us
  }
  return null
}

const command = `node ${quoteShell(STATUSLINE_SCRIPT)} --mode ${mode}`
const statusLineConfig = {
  type: 'command',
  command,
  enabled: true,
  ...(stack ? { stack_with_default: true } : {}),
}

if (remove) {
  const existing = readJson(settingsPath, {}) || {}
  delete existing.statusLine
  writeJsonAtomic(settingsPath, existing)
  console.log(`Removed statusLine from ${settingsPath}`)
  const removedBin = removeLauncherShim(binDir)
  if (removedBin) console.log(`Removed launcher shim ${removedBin}`)
  process.exit(0)
}

if (apply) {
  const existing = readJson(settingsPath, {}) || {}
  existing.statusLine = statusLineConfig
  writeJsonAtomic(settingsPath, existing)
  console.log(`Updated ${settingsPath} with statusLine (mode=${mode}):`)
  console.log(JSON.stringify({ statusLine: statusLineConfig }, null, 2))
  if (installBin) {
    const installed = installLauncherShim(binDir)
    console.log(`Installed side-by-side launcher: ${installed}`)
  }
  process.exit(0)
}

if (installBin) {
  const installed = installLauncherShim(binDir)
  console.log(`Installed side-by-side launcher: ${installed}`)
  process.exit(0)
}

console.log('# Add this block to ~/.gemini/antigravity-cli/settings.json (or re-run with --apply):')
console.log('# Modes: auto (2-col inline, shrinks to 1-line band when side pane is open), dashboard, compact, band, full')
console.log(JSON.stringify({ statusLine: statusLineConfig }, null, 2))
console.log('')
console.log('# Or enable inside an active agy session with:')
console.log(`/statusline ${command}`)
console.log('')
console.log('# Launch agy + live 54-col right-hand dashboard pane side-by-side (Claude CLI UI layout):')
console.log(`node ${quoteShell(LAUNCHER_SCRIPT)}`)
console.log('')
console.log('# Or install the \`agy-dash\` command into ~/.local/bin:')
console.log(`node ${quoteShell(path.join(SCRIPT_DIR, 'setup-cli.mjs'))} --apply --mode auto --install-bin`)
console.log('')
console.log('# Or run the standalone realtime dashboard pane manually:')
console.log(`node ${quoteShell(WATCH_SCRIPT)}`)
