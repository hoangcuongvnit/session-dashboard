import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { sanitizeId } from './core.mjs'

export const DEFAULT_DOCK_WIDTH = 54
export const MIN_WINDOW_WIDTH_FOR_AUTO_DOCK = 108

export function isInsideTmux(env = process.env) {
  return Boolean(env?.TMUX && String(env.TMUX).trim().length > 0)
}

export function isTmuxAvailable() {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore', timeout: 1500 })
    return true
  } catch {
    return false
  }
}

function dismissedFilePath(stateDir, conversationId) {
  return path.join(stateDir, 'dismissed', `${sanitizeId(conversationId || 'default')}.flag`)
}

export function isDockDismissed(stateDir, conversationId) {
  if (!stateDir) return false
  try {
    return fs.existsSync(dismissedFilePath(stateDir, conversationId))
  } catch {
    return false
  }
}

export function markDockDismissed(stateDir, conversationId) {
  if (!stateDir) return
  try {
    const filePath = dismissedFilePath(stateDir, conversationId)
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, String(Date.now()) + '\n', 'utf8')
  } catch {
    // ignore
  }
}

export function clearDockDismissed(stateDir, conversationId) {
  if (!stateDir) return
  try {
    fs.unlinkSync(dismissedFilePath(stateDir, conversationId))
  } catch {
    // ignore
  }
}

export function getTmuxWindowWidth(env = process.env) {
  if (!isInsideTmux(env)) return 0
  try {
    const out = execFileSync('tmux', ['display-message', '-p', '#{window_width}'], {
      env,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return Number(out) || 0
  } catch {
    return 0
  }
}

export function findDashboardTmuxPane(env = process.env) {
  if (!isInsideTmux(env)) return null
  try {
    const out = execFileSync('tmux', ['list-panes', '-F', '#{pane_id}\t#{@session_dashboard}'], {
      env,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of out.split('\n')) {
      const [paneId, flag] = line.split('\t')
      if (paneId && flag === '1') return paneId.trim()
    }
    return null
  } catch {
    return null
  }
}

export function openTmuxDashboardPane({
  scriptDir,
  stateDir,
  conversationId = '',
  cwd = '',
  width = DEFAULT_DOCK_WIDTH,
  side = 'right',
  watchPid = 0,
  focus = false,
  force = false,
  env = process.env,
} = {}) {
  if (!isInsideTmux(env)) {
    return { opened: false, reason: 'not-in-tmux' }
  }
  if (!force && env?.SESSION_DASHBOARD_NO_DOCK === '1') {
    return { opened: false, reason: 'disabled-by-env' }
  }
  if (!force && stateDir && conversationId && isDockDismissed(stateDir, conversationId)) {
    return { opened: false, reason: 'dismissed' }
  }

  const existing = findDashboardTmuxPane(env)
  if (existing) {
    return { opened: true, alreadyOpen: true, paneId: existing }
  }

  const winWidth = getTmuxWindowWidth(env)
  const dockWidth = Math.max(36, Math.min(68, Number(width) || DEFAULT_DOCK_WIDTH))
  if (!force && winWidth > 0 && winWidth < Math.max(MIN_WINDOW_WIDTH_FOR_AUTO_DOCK, dockWidth + 52)) {
    return { opened: false, reason: 'window-too-narrow', windowWidth: winWidth }
  }

  const watchScript = path.join(scriptDir, 'watch.mjs')
  if (!fs.existsSync(watchScript)) {
    return { opened: false, reason: 'watch-script-missing' }
  }

  if (force && stateDir && conversationId) {
    clearDockDismissed(stateDir, conversationId)
  }

  const watchArgs = [process.execPath, watchScript, '--docked']
  if (stateDir) watchArgs.push('--data-dir', stateDir)
  if (conversationId) watchArgs.push('--conversation', conversationId)
  if (cwd) watchArgs.push('--cwd', cwd)
  if (watchPid && Number(watchPid) > 0) watchArgs.push('--watch-pid', String(watchPid))

  const tmuxArgs = ['split-window', '-h']
  if (side === 'left') tmuxArgs.push('-b')
  if (!focus) tmuxArgs.push('-d')
  tmuxArgs.push('-l', String(dockWidth))
  if (cwd && fs.existsSync(cwd)) tmuxArgs.push('-c', cwd)
  tmuxArgs.push('-P', '-F', '#{pane_id}', '--', ...watchArgs)

  try {
    const paneId = execFileSync('tmux', tmuxArgs, {
      env,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (paneId) {
      try {
        execFileSync('tmux', ['set-option', '-p', '-t', paneId, '@session_dashboard', '1'], {
          env,
          timeout: 1500,
          stdio: 'ignore',
        })
        execFileSync('tmux', ['select-pane', '-t', paneId, '-T', 'Dashboard'], {
          env,
          timeout: 1500,
          stdio: 'ignore',
        })
      } catch {
        // pane metadata is best-effort
      }
    }
    return { opened: true, alreadyOpen: false, paneId }
  } catch (err) {
    return { opened: false, reason: err instanceof Error ? err.message : 'tmux-split-failed' }
  }
}
