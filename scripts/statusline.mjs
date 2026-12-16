#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  buildDashboardSnapshot,
  hasActiveWatcher,
  hasLiveQuota,
  resolveStateDir,
  triggerBackgroundUsageRefresh,
  writeCliState,
} from './core.mjs'
import { renderBand, renderCompact, renderPane, renderSplitDashboard } from './render.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

function parseArg(argv, flag, fallback) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback
}

export function renderStatusLineFromPayload(
  cliPayload,
  {
    mode = 'band',
    stateDir,
    ansi = true,
    now = Date.now(),
    persist = true,
    triggerRefresh = false,
    checkWatcherPid = true,
  } = {},
) {
  const dir = resolveStateDir(stateDir)
  const conversationId = cliPayload?.conversation_id || cliPayload?.session_id || 'default'
  const cwd = cliPayload?.workspace?.current_dir || cliPayload?.cwd || ''

  if (persist && cliPayload && typeof cliPayload === 'object') {
    try {
      writeCliState(dir, conversationId, cliPayload, now)
    } catch {
      // keep status line resilient even if disk write fails
    }
  }

  if (triggerRefresh && !hasLiveQuota(cliPayload?.quota)) {
    triggerBackgroundUsageRefresh(dir, SCRIPT_DIR)
  }

  const snapshot = buildDashboardSnapshot({
    stateDir: dir,
    conversationId,
    cwd: cwd || undefined,
    cliPayload,
    now,
    allowDiscovery: false,
    includeFlow: false,
    includeSetup: false,
    includeSessions: false,
  })

  const termWidth = Number(cliPayload?.terminal_width) || 100
  const width = Math.max(24, termWidth - 2)

  let effectiveMode = mode
  if (mode === 'auto') {
    const docked = hasActiveWatcher(dir, {
      conversationId,
      cwd,
      now,
      checkPid: checkWatcherPid,
    })
    effectiveMode = docked ? 'band' : 'dashboard'
  }

  if (effectiveMode === 'dashboard') {
    return renderSplitDashboard(snapshot, { width, ansi })
  }
  if (effectiveMode === 'full') {
    return renderPane(snapshot, { width: Math.min(width, 64), ansi })
  }
  if (effectiveMode === 'compact') {
    return renderCompact(snapshot, { width, ansi })
  }
  return renderBand(snapshot, { width, ansi })
}

function main() {
  const mode = parseArg(process.argv, '--mode', process.env.SESSION_DASHBOARD_MODE || 'auto')
  const stateDir = parseArg(process.argv, '--data-dir', undefined)
  const noAnsi = process.argv.includes('--no-ansi')

  let raw = ''
  try {
    raw = fs.readFileSync(0, 'utf8')
  } catch {
    raw = ''
  }

  let cliPayload = null
  try {
    cliPayload = raw.trim() ? JSON.parse(raw) : null
  } catch {
    cliPayload = null
  }

  const out = renderStatusLineFromPayload(cliPayload, {
    mode,
    stateDir,
    ansi: !noAnsi,
    triggerRefresh: true,
  })
  process.stdout.write(out + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
