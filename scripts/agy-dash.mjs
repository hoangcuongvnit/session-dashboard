#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveStateDir } from './core.mjs'
import {
  DEFAULT_DOCK_WIDTH,
  isInsideTmux,
  isTmuxAvailable,
  openTmuxDashboardPane,
} from './dock.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const WATCH_SCRIPT = path.join(SCRIPT_DIR, 'watch.mjs')

function printHelp() {
  console.log(`Usage: agy-dash [agy-dash options] [agy arguments...]

Launches Antigravity CLI (agy) side-by-side with a live docked Session Dashboard
pane (Claude CLI UI layout: chat on left, 54-col live dashboard on right).

Options (specific to agy-dash):
  --width <cols>    Dashboard pane width in columns (default: ${DEFAULT_DOCK_WIDTH})
  --side right|left Which side to dock the dashboard pane (default: right)
  --no-tmux         Run agy directly without splitting a tmux pane
  --dash-help       Show this help message

All other arguments are forwarded directly to \`agy\`.`)
}

function parseLauncherArgs(argv) {
  let width = DEFAULT_DOCK_WIDTH
  let side = 'right'
  let noTmux = false
  let showHelp = false
  const agyArgs = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      agyArgs.push(...argv.slice(i + 1))
      break
    }
    if (arg === '--dash-help') {
      showHelp = true
    } else if (arg === '--no-tmux') {
      noTmux = true
    } else if (arg === '--width' && argv[i + 1]) {
      width = Math.max(36, Math.min(72, Number(argv[++i]) || DEFAULT_DOCK_WIDTH))
    } else if (arg === '--side' && (argv[i + 1] === 'left' || argv[i + 1] === 'right')) {
      side = argv[++i]
    } else {
      agyArgs.push(arg)
    }
  }
  return { width, side, noTmux, showHelp, agyArgs }
}

function runAgyDirect(agyArgs, extraEnv = {}) {
  const child = spawn('agy', agyArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  })
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    process.exit(code ?? 0)
  })
  child.on('error', err => {
    console.error(`Failed to launch agy: ${err.message}`)
    process.exit(1)
  })
}

function runInsideExistingTmux({ width, side, agyArgs, stateDir, cwd }) {
  const res = openTmuxDashboardPane({
    scriptDir: SCRIPT_DIR,
    stateDir,
    cwd,
    width,
    side,
    watchPid: process.pid,
    focus: false,
    force: true,
  })
  const createdPaneId = res.opened && !res.alreadyOpen ? res.paneId : null

  const child = spawn('agy', agyArgs, {
    stdio: 'inherit',
    env: { ...process.env, SESSION_DASHBOARD_NO_DOCK: '1' },
  })
  child.on('exit', (code, signal) => {
    if (createdPaneId) {
      try {
        execFileSync('tmux', ['kill-pane', '-t', createdPaneId], { stdio: 'ignore', timeout: 1500 })
      } catch {
        // pane already closed
      }
    }
    if (signal) process.kill(process.pid, signal)
    process.exit(code ?? 0)
  })
  child.on('error', err => {
    if (createdPaneId) {
      try {
        execFileSync('tmux', ['kill-pane', '-t', createdPaneId], { stdio: 'ignore', timeout: 1500 })
      } catch {
        // ignore
      }
    }
    console.error(`Failed to launch agy: ${err.message}`)
    process.exit(1)
  })
}

function runInDedicatedTmuxSession({ width, side, agyArgs, stateDir, cwd }) {
  const sessionName = `agy-dash-${process.pid}`
  const cols = process.stdout.columns || 140
  const rows = process.stdout.rows || 40

  // Run agy inside a lightweight sh wrapper so exiting agy tears down the tmux session cleanly,
  // while closing the dashboard pane with [q] leaves agy running uninterrupted.
  const agyWrapper = [
    '/bin/sh',
    '-c',
    'SESSION_DASHBOARD_NO_DOCK=1 agy "$@"; rc=$?; tmux kill-session -t "$AGY_DASH_TMUX_SESSION" 2>/dev/null || true; exit "$rc"',
    'agy-dash',
    ...agyArgs,
  ]

  try {
    const agyPaneId = execFileSync(
      'tmux',
      [
        'new-session',
        '-d',
        '-s',
        sessionName,
        '-x',
        String(cols),
        '-y',
        String(rows),
        '-c',
        cwd,
        '-e',
        `AGY_DASH_TMUX_SESSION=${sessionName}`,
        '-P',
        '-F',
        '#{pane_id}',
        '--',
        ...agyWrapper,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()

    // Clean, unobtrusive Claude-CLI-like styling scoped strictly to this session
    const sessionOpts = [
      ['status', 'off'],
      ['mouse', 'on'],
      ['pane-border-style', 'fg=colour238'],
      ['pane-active-border-style', 'fg=colour39'],
      ['focus-events', 'on'],
    ]
    for (const [k, v] of sessionOpts) {
      try {
        execFileSync('tmux', ['set-option', '-t', sessionName, k, v], { stdio: 'ignore', timeout: 1500 })
      } catch {
        // ignore unsupported option on older tmux versions
      }
    }

    const watchCmd = [
      process.execPath,
      WATCH_SCRIPT,
      '--docked',
      '--data-dir',
      stateDir,
      '--cwd',
      cwd,
    ]
    const splitArgs = ['split-window', '-h']
    if (side === 'left') splitArgs.push('-b')
    splitArgs.push('-d', '-t', agyPaneId, '-l', String(width), '-c', cwd, '-P', '-F', '#{pane_id}', '--', ...watchCmd)

    const dashPaneId = execFileSync('tmux', splitArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()

    if (dashPaneId) {
      try {
        execFileSync('tmux', ['set-option', '-p', '-t', dashPaneId, '@session_dashboard', '1'], {
          stdio: 'ignore',
          timeout: 1500,
        })
        execFileSync('tmux', ['select-pane', '-t', dashPaneId, '-T', 'Dashboard'], {
          stdio: 'ignore',
          timeout: 1500,
        })
      } catch {
        // ignore metadata errors
      }
    }

    execFileSync('tmux', ['select-pane', '-t', agyPaneId], { stdio: 'ignore', timeout: 1500 })

    const attach = spawn('tmux', ['attach-session', '-t', sessionName], {
      stdio: 'inherit',
    })
    attach.on('exit', code => {
      process.exit(code ?? 0)
    })
  } catch (err) {
    try {
      execFileSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore', timeout: 1500 })
    } catch {
      // ignore
    }
    console.error(`Could not start tmux split session (${err.message}); falling back to agy directly.`)
    runAgyDirect(agyArgs)
  }
}

function main() {
  const { width, side, noTmux, showHelp, agyArgs } = parseLauncherArgs(process.argv.slice(2))
  if (showHelp) {
    printHelp()
    process.exit(0)
  }

  const cwd = process.cwd()
  const stateDir = resolveStateDir()

  if (noTmux || !isTmuxAvailable()) {
    runAgyDirect(agyArgs)
    return
  }

  if (isInsideTmux()) {
    runInsideExistingTmux({ width, side, agyArgs, stateDir, cwd })
    return
  }

  runInDedicatedTmuxSession({ width, side, agyArgs, stateDir, cwd })
}

main()
