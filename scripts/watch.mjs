#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

import {
  buildDashboardSnapshot,
  collectGitAsync,
  isProcessAlive,
  refreshUsageCacheAsync,
  registerWatcher,
  resolveStateDir,
  unregisterWatcher,
} from './core.mjs'
import { markDockDismissed } from './dock.mjs'
import { GIT_BRANCH_ICON, padVisible, renderPane, renderSplitDashboard, visibleLength } from './render.mjs'

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

const stateDir = resolveStateDir(parseArg('--data-dir', undefined))
const idleIntervalMs = Math.max(500, Number(parseArg('--interval', '2000')) || 2000)
const explicitCwd = parseArg('--cwd', undefined)
const docked = process.argv.includes('--docked')
const watchPid = Number(parseArg('--watch-pid', '0')) || 0
let layoutMode = parseArg('--layout', 'auto') // auto | pane | split
let selectedConversationId = parseArg('--conversation', undefined)

let cachedUsage = null
let cachedGit = null
let lastUsageRefresh = 0
let lastGitRefresh = 0
let lastHeartbeat = 0
let isRefreshingUsage = false
let isDrawing = false
let pendingRedraw = false
let lastConversationId = selectedConversationId || ''
let lastCwd = explicitCwd || process.cwd()
let tickTimer = null
let parentTimer = null
let debounceTimer = null
const fsWatchers = []
let cleanedUp = false

function refreshUsage(force = false) {
  if (isRefreshingUsage) return
  if (!force && Date.now() - lastUsageRefresh < 45_000) return
  isRefreshingUsage = true
  refreshUsageCacheAsync(stateDir, { force })
    .then(data => {
      if (data) cachedUsage = data
      lastUsageRefresh = Date.now()
      scheduleRedraw(false)
    })
    .finally(() => {
      isRefreshingUsage = false
    })
}

function heartbeat(force = false) {
  const now = Date.now()
  if (!force && now - lastHeartbeat < 4_000) return
  lastHeartbeat = now
  registerWatcher(stateDir, {
    pid: process.pid,
    conversationId: selectedConversationId || lastConversationId,
    cwd: lastCwd,
    docked,
    now,
  })
}

function scheduleNextTick() {
  if (tickTimer) clearTimeout(tickTimer)
  tickTimer = setTimeout(() => {
    void draw(false)
  }, idleIntervalMs)
}

function scheduleRedraw(force = false) {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void draw(force)
  }, 35)
}

function renderTitleBar(snapshot, width) {
  const active = Boolean(snapshot.turn?.isRunning)
  const dot = active ? '\x1b[36m●\x1b[0m' : '\x1b[32m●\x1b[0m'
  const branchTag =
    snapshot.git?.isRepo && snapshot.git.branch ? `${GIT_BRANCH_ICON} ${snapshot.git.branch}` : snapshot.model || ''
  const left = `${dot} \x1b[1mDashboard\x1b[0m${branchTag ? ` \x1b[2m· ${branchTag}\x1b[0m` : ''}`
  const count = snapshot.sessions?.length || 0
  const idx = Math.max(0, (snapshot.sessions || []).findIndex(s => s.conversationId === snapshot.conversationId))
  const right = count > 1 ? `\x1b[2msession ${idx + 1}/${count}\x1b[0m` : ''
  const gap = Math.max(1, width - visibleLength(left) - visibleLength(right))
  return `${left}${' '.repeat(gap)}${right}`
}

function renderFooterBar(snapshot, width) {
  const sessCount = snapshot.sessions?.length || 0
  const parts = ['[r] refresh']
  if (sessCount > 1) parts.push(`[s] session (${sessCount})`)
  if (width >= 96) parts.push(`[l] ${layoutMode}`)
  parts.push('[q] quit')
  const text = parts.join('  ')
  const clipped = text.length > width ? text.slice(0, width) : text
  return `\x1b[2m${clipped}\x1b[0m`
}

async function draw(force = false) {
  if (cleanedUp) return
  if (isDrawing) {
    pendingRedraw = true
    return
  }
  isDrawing = true

  try {
    const termCols = Math.max(28, process.stdout.columns || 54)
    const termRows = Math.max(14, process.stdout.rows || 32)
    const padX = termCols >= 34 ? 1 : 0
    const innerWidth = Math.max(24, termCols - padX * 2)
    // Reserve: 1 title bar + 1 rule + 1 blank + 1 footer = 4 rows
    const bodyRows = Math.max(10, termRows - 4)
    const now = Date.now()

    const pre = buildDashboardSnapshot({
      stateDir,
      conversationId: selectedConversationId,
      cwd: explicitCwd,
      cachedUsage: cachedUsage ?? undefined,
      now,
      includeFlow: false,
      includeSetup: false,
      includeSessions: false,
    })

    const cwd = pre.cwd || explicitCwd || process.cwd()
    lastConversationId = selectedConversationId || pre.conversationId || ''
    lastCwd = cwd
    heartbeat(force)

    if (force || !cachedGit || now - lastGitRefresh >= 4000) {
      cachedGit = await collectGitAsync(cwd, stateDir, { force, now })
      lastGitRefresh = now
    }
    if (force || !cachedUsage) refreshUsage(force)

    const snapshot = buildDashboardSnapshot({
      stateDir,
      conversationId: selectedConversationId || pre.conversationId,
      cwd,
      git: cachedGit,
      cachedUsage: cachedUsage ?? undefined,
      now: Date.now(),
      includeFlow: false,
      includeSetup: false,
      includeSessions: true,
    })

    const useSplit =
      layoutMode === 'split' || (layoutMode === 'auto' && !docked && innerWidth >= 92)
    const body = useSplit
      ? renderSplitDashboard(snapshot, { width: innerWidth, ansi: true })
      : renderPane(snapshot, { width: innerWidth, ansi: true })

    const margin = ' '.repeat(padX)
    const title = renderTitleBar(snapshot, innerWidth)
    const divider = `\x1b[2m${'─'.repeat(innerWidth)}\x1b[0m`
    const footer = renderFooterBar(snapshot, innerWidth)

    const bodyLines = body.split('\n').slice(0, bodyRows)
    while (bodyLines.length < bodyRows) bodyLines.push('')

    const frameLines = [
      `${margin}${title}`,
      `${margin}${divider}`,
      ...bodyLines.map(line => `${margin}${padVisible(line, innerWidth)}`),
      `${margin}${divider}`,
      `${margin}${footer}`,
    ].slice(0, termRows)

    // Synchronized flicker-free redraw (DEC mode 2026 + per-line clear)
    const payload =
      '\x1b[?2026h\x1b[H' +
      frameLines.map(l => `${l}\x1b[K`).join('\n') +
      '\x1b[J\x1b[?2026l'
    process.stdout.write(payload)

    scheduleNextTick()
  } finally {
    isDrawing = false
    if (pendingRedraw && !cleanedUp) {
      pendingRedraw = false
      scheduleRedraw(false)
    }
  }
}

function setupFileWatchers() {
  for (const sub of ['sessions', 'cache']) {
    const dir = path.join(stateDir, sub)
    try {
      fs.mkdirSync(dir, { recursive: true })
      const w = fs.watch(dir, { persistent: false }, () => {
        scheduleRedraw(false)
      })
      w.on('error', () => {
        // ignore watcher errors on exotic filesystems
      })
      fsWatchers.push(w)
    } catch {
      // fallback to polling timer
    }
  }
}

function cleanup({ userDismissed = false } = {}) {
  if (cleanedUp) return
  cleanedUp = true
  if (tickTimer) clearTimeout(tickTimer)
  if (parentTimer) clearInterval(parentTimer)
  if (debounceTimer) clearTimeout(debounceTimer)
  for (const w of fsWatchers) {
    try {
      w.close()
    } catch {
      // ignore
    }
  }
  unregisterWatcher(stateDir, process.pid)
  if (userDismissed && docked && lastConversationId) {
    markDockDismissed(stateDir, lastConversationId)
  }
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false)
    } catch {
      // ignore
    }
  }
  process.stdout.write('\x1b[?25h\x1b[?1049l')
  process.exit(0)
}

process.stdout.write('\x1b[?1049h\x1b[?25l')
process.on('SIGINT', () => cleanup({ userDismissed: true }))
process.on('SIGTERM', () => cleanup({ userDismissed: false }))
process.on('SIGHUP', () => cleanup({ userDismissed: false }))
process.stdout.on('resize', () => scheduleRedraw(false))

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', key => {
    if (key === 'q' || key === '\x03') {
      cleanup({ userDismissed: true })
    } else if (key === 'r') {
      void draw(true)
    } else if (key === 'l') {
      const order = ['auto', 'pane', 'split']
      layoutMode = order[(order.indexOf(layoutMode) + 1) % order.length]
      void draw(false)
    } else if (key === 's') {
      const snap = buildDashboardSnapshot({ stateDir })
      const ids = snap.sessions.map(s => s.conversationId)
      if (ids.length > 1) {
        const curIdx = ids.indexOf(selectedConversationId || snap.conversationId)
        selectedConversationId = ids[(curIdx + 1) % ids.length]
        void draw(false)
      }
    }
  })
}

if (watchPid > 0) {
  parentTimer = setInterval(() => {
    if (!isProcessAlive(watchPid)) {
      cleanup({ userDismissed: false })
    }
  }, 500)
  parentTimer.unref()
}

heartbeat(true)
setupFileWatchers()
refreshUsage(true)
void draw(true)
