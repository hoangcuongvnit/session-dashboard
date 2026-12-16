import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildDashboardSnapshot,
  countHooksConfig,
  detailOf,
  formatModelName,
  formatTokens,
  getGitHeadSignature,
  hasActiveWatcher,
  hasLiveQuota,
  listSessions,
  normalizeQuotaLimits,
  parseAgyUsageJson,
  parseGit,
  parseTranscript,
  readSession,
  registerWatcher,
  summarizeGitFiles,
  unregisterWatcher,
  untilReset,
  writeCliState,
} from './core.mjs'
import {
  clearDockDismissed,
  isDockDismissed,
  markDockDismissed,
  openTmuxDashboardPane,
} from './dock.mjs'
import { handleHookEvent } from './hook.mjs'
import { UI_MIME_TYPE, UI_RESOURCE_URI, createMcpHandler } from './mcp-server.mjs'
import {
  renderBand,
  renderCompact,
  renderPane,
  renderSplitDashboard,
  stripAnsi,
  visibleLength,
} from './render.mjs'
import { renderStatusLineFromPayload } from './statusline.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const NOW = Date.parse('2026-12-09T12:00:00Z')

function makeTempDir(prefix = 'session-dashboard-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

const SAMPLE_AGY_USAGE = {
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.88,
              reset_time: '2026-12-16T04:00:00Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.81,
              reset_time: '2026-12-09T14:30:00Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.57,
              reset_time: '2026-12-12T12:00:00Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
}

const SAMPLE_GIT = parseGit('## main...origin/main [ahead 2]\n M src/auth.ts\n?? test/login.ts\n')

const SAMPLE_SETUP = {
  cwd: '/home/u/Projects/session-dashboard',
  home: '/home/u',
  mcpServers: 3,
  skills: 12,
  hooks: 6,
  hookEvents: ['PreToolUse', 'PostToolUse', 'Stop'],
  agents: 1,
  rules: 2,
  plugins: 1,
}

test('formatting and parsing helpers normalize models, tokens, reset timers, and tool details', () => {
  assert.equal(formatModelName('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)')
  assert.equal(formatModelName('gemini-pro-orchestrator-neon'), 'Orchestrator (Neon)')
  assert.equal(formatModelName('gemini-pro-orchestrator'), 'Orchestrator (Carbon)')
  assert.equal(formatModelName('claude-opus-5-5-high'), 'Claude Opus 5.5 (High)')
  assert.equal(formatModelName('Gemini 4 Carbon (Medium)'), 'Gemini 4 Carbon (Medium)')

  assert.equal(formatTokens(512), '512')
  assert.equal(formatTokens(340_000), '340k')
  assert.equal(formatTokens(1_048_576), '1M')

  assert.equal(untilReset('2026-12-09T14:30:00Z', NOW), '2h30m')
  assert.equal(untilReset('2026-12-13T12:00:00Z', NOW), '4d')
  assert.equal(untilReset('2026-12-09T11:00:00Z', NOW), '0m')

  assert.equal(detailOf({ CommandLine: '"git diff"' }, 'run_command'), 'git diff')
  assert.equal(detailOf({ Path: '/a/b/c.ts' }, 'read_file'), '/a/b/c.ts')
  assert.equal(
    detailOf({ ServerName: 'docs', ToolName: 'search' }, 'call_mcp_tool'),
    'docs/search',
  )
  assert.equal(
    detailOf({ Role: 'Codebase Researcher', TypeName: 'research' }, 'invoke_subagent'),
    'Codebase Researcher · research',
  )

  const kinds = summarizeGitFiles(SAMPLE_GIT.files).filter(k => k.count > 0)
  assert.deepEqual(
    kinds.map(k => [k.name, k.count]),
    [
      ['modified', 1],
      ['untracked', 1],
    ],
  )

  const hooksCount = countHooksConfig({
    active: {
      SessionStart: [{ command: 'a' }],
      PreToolUse: [{ matcher: '*', hooks: [{ command: 'b' }, { command: 'c' }] }],
      Stop: [{ command: 'd' }],
    },
    disabled: {
      enabled: false,
      Stop: [{ command: 'ignored' }],
    },
  })
  assert.equal(hooksCount.hooks, 4)
  assert.deepEqual(hooksCount.hookEvents.sort(), ['PreToolUse', 'SessionStart', 'Stop'])
})

test('parseAgyUsageJson and normalizeQuotaLimits convert remaining fraction to percent used', () => {
  const parsed = parseAgyUsageJson(SAMPLE_AGY_USAGE, NOW)
  assert.equal(parsed.buckets.length, 4)

  const geminiOrder = normalizeQuotaLimits(null, parsed, 'Gemini 4 Neon (XHigh)')
  assert.deepEqual(
    geminiOrder.map(l => [l.label, l.percentUsed]),
    [
      ['5h', 19],
      ['7d', 12],
      ['3p5h', 0],
      ['3p7d', 43],
    ],
  )

  const claudeOrder = normalizeQuotaLimits(null, parsed, 'Claude Opus 5.5 (High)')
  assert.deepEqual(
    claudeOrder.map(l => [l.label, l.percentUsed]),
    [
      ['5h', 0],
      ['7d', 43],
      ['gem5h', 19],
      ['gem7d', 12],
    ],
  )
})

test('parseTranscript extracts context fill, phases, turn count, and tool calls', () => {
  const dir = makeTempDir()
  const transcriptPath = path.join(dir, 'transcript.jsonl')
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-09T11:55:00Z',
      content: '<USER_REQUEST>\nInspect project\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-09T11:55:01Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 2400,
      cache_read_tokens: 140_600,
      output_tokens: 520,
      thinking: 'Checking files first...',
      content: 'Let me check.',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"git status"' } },
        { name: 'invoke_subagent', args: { Role: 'Explorer', TypeName: 'research' } },
      ],
    }),
  ]
  fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8')

  const parsed = parseTranscript(transcriptPath)
  assert.equal(parsed.turnCount, 1)
  assert.equal(parsed.model, 'gemini-4-neon-xhigh')
  assert.equal(parsed.contextTokens, 143_000)
  assert.equal(parsed.lastOutputTokens, 520)
  assert.equal(parsed.lastUserInput, 'Inspect project')
  assert.deepEqual(parsed.lastTurnPhases, { think: true, write: true, call: true })
  assert.equal(parsed.lastTurnSubagents, 1)
  assert.equal(parsed.lastTurnToolCalls.length, 2)
  assert.equal(parsed.lastTurnToolCalls[0].detail, 'git status')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('hook lifecycle tracks full Antigravity flow, resets on new turn, and delegates PreToolUse safely', () => {
  const stateDir = makeTempDir()
  const cid = 'conv-001'
  const common = {
    conversationId: cid,
    cwd: '/home/u/Projects/session-dashboard',
    modelName: 'gemini-4-neon-xhigh',
  }

  assert.deepEqual(
    handleHookEvent({ ...common, hookEventName: 'SessionStart' }, { stateDir, now: NOW }),
    {},
  )
  assert.deepEqual(
    handleHookEvent({ ...common, hookEventName: 'PreInvocation', invocationNum: 0 }, { stateDir, now: NOW + 10 }),
    {},
  )
  // PreToolUse MUST safely delegate with { decision: 'allow' }
  assert.deepEqual(
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PreToolUse',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git diff' } },
      },
      { stateDir, now: NOW + 50 },
    ),
    { decision: 'allow' },
  )
  assert.deepEqual(
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git diff' } },
      },
      { stateDir, now: NOW + 450 },
    ),
    {},
  )
  assert.deepEqual(
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PreToolUse',
        toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      { stateDir, now: NOW + 500 },
    ),
    { decision: 'allow' },
  )
  assert.deepEqual(
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'npm test' } },
        error: 'exit status 1',
      },
      { stateDir, now: NOW + 900 },
    ),
    {},
  )
  assert.deepEqual(
    handleHookEvent({ ...common, hookEventName: 'PostInvocation', invocationNum: 0 }, { stateDir, now: NOW + 950 }),
    {},
  )
  assert.deepEqual(
    handleHookEvent(
      { ...common, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      { stateDir, now: NOW + 1510 },
    ),
    {},
  )

  const session = readSession(stateDir, cid)
  assert.equal(session.turn.n, 1)
  assert.equal(session.turn.isRunning, false)
  assert.equal(session.calls.length, 2)
  assert.equal(session.calls[0].status, 'ok')
  assert.equal(session.calls[0].ms, 400)
  assert.equal(session.calls[1].status, 'error')
  assert.equal(session.flow.tool, 2)
  assert.equal(session.flow.failed, 1)
  assert.equal(session.flow.done.reason, 'answered')
  assert.equal(session.flow.done.ms, 1500)
  assert.equal(session.flow.done.isGood, true)

  // New turn clears tool list and increments turn counter
  handleHookEvent({ ...common, hookEventName: 'PreInvocation', invocationNum: 0 }, { stateDir, now: NOW + 2000 })
  const nextTurn = readSession(stateDir, cid)
  assert.equal(nextTurn.turn.n, 2)
  assert.equal(nextTurn.calls.length, 0)
  assert.equal(nextTurn.flow.hasSessionStart, true)
  assert.equal(nextTurn.flow.isModelOn, true)

  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('renderPane shows Account, USAGE, and INFO/Branch only (no FLOW or TOOLS) within width bounds', () => {
  const stateDir = makeTempDir()
  const cid = 'conv-render'

  const cliPayload = {
    conversation_id: cid,
    cwd: SAMPLE_SETUP.cwd,
    email: 'dev@example.com',
    plan_tier: 'Pro',
    model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' },
    context_window: {
      total_input_tokens: 340_000,
      total_output_tokens: 12_000,
      context_window_size: 1_000_000,
      used_percentage: 34,
      current_usage: { input_tokens: 40_000, cache_read_input_tokens: 300_000 },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.76, reset_time: '2026-12-09T14:30:00Z' },
      'gemini-weekly': { remaining_fraction: 0.875, reset_time: '2026-12-13T12:00:00Z' },
    },
    cost: { total_usd: 0.42 },
    agent_state: 'idle',
    cycle_mode: 'auto',
  }

  const snap = buildDashboardSnapshot({
    stateDir,
    conversationId: cid,
    cliPayload,
    now: NOW + 1010,
    git: SAMPLE_GIT,
    setup: SAMPLE_SETUP,
    cachedUsage: parseAgyUsageJson(SAMPLE_AGY_USAGE, NOW),
    allowDiscovery: false,
    includeFlow: false,
    includeSetup: false,
    includeSessions: false,
  })

  const paneText = renderPane(snap, { width: 52, ansi: false })
  const lines = paneText.split('\n')
  const idx = prefix => lines.findIndex(l => l.startsWith(prefix))

  assert.ok(idx('USAGE ─') > 0)
  assert.ok(idx('INFO ─') > idx('USAGE ─'))
  assert.equal(idx('FLOW ─'), -1)
  assert.equal(idx('TOOLS ─'), -1)
  assert.doesNotMatch(paneText, /SessionStart|PreInvocation|PreToolUse/)

  // Header shows plan and email
  assert.match(lines[0], /Antigravity\s+Pro\s+auto\s+dev@example\.com/)
  // Meters show live 5h/7d and ctx
  assert.ok(lines.some(l => l.startsWith('5h ') && l.includes('24%') && l.includes('7d')))
  assert.ok(lines.some(l => l.startsWith('ctx ') && l.includes('34%') && l.includes('340k/1M')))
  // Info shows folder, git branch/changes, and model (no loaded counts or tools)
  assert.ok(lines.some(l => l.startsWith('INFO ─') && l.includes('~/Projects/session-dashboard')))
  assert.ok(lines.some(l => l.includes('⎇ main ↑2') && l.includes('modified') && l.includes('untracked')))
  assert.ok(lines.some(l => l.includes('Gemini 4 Neon (XHigh)') && l.includes('~$0.42')))

  for (const line of lines) {
    assert.ok(line.length <= 52, `Line exceeded width 52 (${line.length}): ${line}`)
  }

  // Narrow width (30 cols) never overflows and keeps branch visible via compact git markers
  const narrow = renderPane(snap, { width: 30, ansi: false }).split('\n')
  assert.ok(narrow.some(l => l.includes('⎇ main ↑2') && l.includes('±1') && l.includes('?1')))
  for (const line of narrow) {
    assert.ok(line.length <= 30, `Narrow line exceeded 30 (${line.length}): ${line}`)
  }

  // Band & compact modes: Usage + Branch + Info, no Flow / no tool counts
  const band = renderBand(snap, { width: 100, ansi: false })
  assert.match(band, /^5h 24%\s+7d 13%\s+ctx 34%\s+│\s+⎇ main ↑2 \*2 · Gemini 4 Neon \(XHigh\) · ~\$0\.42/)
  assert.doesNotMatch(band, /\btool(s)?\b|turn \d+/)

  const compact = renderCompact(snap, { width: 80, ansi: false }).split('\n')
  assert.equal(compact.length, 2)
  assert.match(compact[1], /^⎇ main ↑2 ±2 · Gemini 4 Neon \(XHigh\)/)
  assert.doesNotMatch(compact.join('\n'), /turn \d+|\bcall(s)?\b/)
  assert.ok(compact.every(l => l.length <= 80))

  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('expired quota reset time displays 0% reset', () => {
  const stateDir = makeTempDir()
  const snap = buildDashboardSnapshot({
    stateDir,
    conversationId: 'conv-reset',
    now: NOW,
    cliPayload: {
      conversation_id: 'conv-reset',
      quota: { 'gemini-5h': { remaining_fraction: 0.1, reset_time: '2026-12-09T11:00:00Z' } },
    },
    git: SAMPLE_GIT,
    setup: SAMPLE_SETUP,
    cachedUsage: { buckets: [], fetchedAt: NOW },
    allowDiscovery: false,
  })
  const pane = renderPane(snap, { width: 52, rows: 24, ansi: false })
  assert.match(pane, /5h .* 0% reset/)
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('statusLine ingests CLI JSON payload and persists telemetry', () => {
  const stateDir = makeTempDir()
  const payload = {
    conversation_id: 'conv-cli',
    cwd: process.cwd(),
    email: 'cli@example.com',
    plan_tier: 'Ultra',
    model: { id: 'gemini-4-carbon-medium', display_name: 'Gemini 4 Carbon (Medium)' },
    context_window: { context_window_size: 1_048_576, used_percentage: 15 },
    quota: { 'gemini-5h': { remaining_fraction: 0.8 } },
    cost: { total_usd: 0.12 },
    terminal_width: 96,
  }

  const out = renderStatusLineFromPayload(payload, {
    mode: 'band',
    stateDir,
    ansi: true,
    now: NOW,
  })
  const plain = stripAnsi(out)
  assert.match(plain, /5h 20%/)
  assert.match(plain, /ctx 15%/)
  assert.match(plain, /~\$0\.12/)

  const saved = readSession(stateDir, 'conv-cli')
  assert.equal(saved.account.email, 'cli@example.com')
  assert.equal(saved.account.plan, 'Ultra')

  // Also test subprocess invocation of hook.mjs
  const hookOut = execFileSync(process.execPath, [path.join(SCRIPT_DIR, 'hook.mjs')], {
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-cli',
      cwd: process.cwd(),
      toolCall: { id: 'sub1', name: 'read_file', args: { Path: '/tmp/a.txt' } },
    }),
    env: { ...process.env, SESSION_DASHBOARD_STATE_DIR: stateDir },
    encoding: 'utf8',
  })
  assert.deepEqual(JSON.parse(hookOut), { decision: 'allow' })

  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('MCP server exposes MCP App resource, aux_pane + global entrypoints, and plain-text + structured output', async () => {
  const stateDir = makeTempDir()
  const handle = createMcpHandler({ stateDir, skipExternalRefresh: true })

  const init = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
    },
  })
  assert.equal(init.result.serverInfo.name, 'session-dashboard')

  const resources = await handle({ jsonrpc: '2.0', id: 2, method: 'resources/list' })
  assert.equal(resources.result.resources.length, 1)
  assert.equal(resources.result.resources[0].uri, UI_RESOURCE_URI)
  assert.equal(resources.result.resources[0].mimeType, UI_MIME_TYPE)

  const readRes = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: UI_RESOURCE_URI },
  })
  assert.equal(readRes.result.contents[0].mimeType, UI_MIME_TYPE)
  assert.match(readRes.result.contents[0].text, /<!DOCTYPE html>/)
  assert.match(readRes.result.contents[0].text, /ui\/initialize/)
  assert.match(readRes.result.contents[0].text, /ui\/notifications\/initialized/)
  assert.doesNotMatch(readRes.result.contents[0].text, /id="flow-diagram"|id="tools-list"/)

  const tools = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
  assert.equal(tools.result.tools.length, 1)
  const dashTool = tools.result.tools[0]
  assert.equal(dashTool.name, 'session_dashboard')
  assert.equal(dashTool._meta.ui.resourceUri, UI_RESOURCE_URI)
  assert.deepEqual(dashTool._meta.ui.visibility, ['model', 'app'])
  assert.deepEqual(
    dashTool._meta['com.google.antigravity/ui'].entrypoints.map(e => e.type),
    ['aux_pane', 'global'],
  )

  const called = await handle({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'session_dashboard', arguments: { cwd: process.cwd() } },
  })
  assert.equal(called.result.content[0].type, 'text')
  assert.match(called.result.content[0].text, /INFO ─/)
  assert.doesNotMatch(called.result.content[0].text, /FLOW ─|TOOLS ─/)
  assert.ok(called.result.structuredContent)
  assert.ok(called.result.structuredContent.usage)

  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('renderSplitDashboard builds compact 4-line 2-column Usage+Info/Branch layout and degrades cleanly', () => {
  const stateDir = makeTempDir()
  const cid = 'conv-split'

  const snap = buildDashboardSnapshot({
    stateDir,
    conversationId: cid,
    cliPayload: {
      conversation_id: cid,
      cwd: SAMPLE_SETUP.cwd,
      email: 'dev@example.com',
      plan_tier: 'Pro',
      model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { context_window_size: 1_000_000, used_percentage: 28 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, reset_time: '2026-12-09T14:30:00Z' },
        'gemini-weekly': { remaining_fraction: 0.88, reset_time: '2026-12-13T12:00:00Z' },
      },
      cost: { total_usd: 0.15 },
      agent_state: 'tool_use',
      cycle_mode: 'auto',
    },
    now: NOW + 1420,
    git: SAMPLE_GIT,
    setup: SAMPLE_SETUP,
    cachedUsage: parseAgyUsageJson(SAMPLE_AGY_USAGE, NOW),
    allowDiscovery: false,
    includeFlow: false,
    includeSetup: false,
    includeSessions: false,
  })

  // Wide 2-column split dashboard (120 cols): compact 4 lines, Usage left | Info+Branch right
  const wideAnsi = renderSplitDashboard(snap, { width: 120, ansi: true })
  const wideLines = wideAnsi.split('\n').map(stripAnsi)
  assert.equal(wideLines.length, 4)
  // All rows share the exact same │ column index and never exceed width 120
  const dividerCols = new Set(wideLines.map(l => l.indexOf(' │ ')))
  assert.equal(dividerCols.size, 1)
  assert.ok([...dividerCols][0] > 50)
  for (const line of wideAnsi.split('\n')) {
    assert.ok(visibleLength(line) <= 120, `Split row exceeded 120: ${stripAnsi(line)}`)
  }
  const widePlain = wideLines.join('\n')
  assert.ok(wideLines[0].includes('USAGE ─') && wideLines[0].includes('INFO ─'))
  assert.match(widePlain, /⎇ main ↑2/)
  assert.match(widePlain, /Gemini 4 Neon \(XHigh\)/)
  assert.match(widePlain, /Pro · dev@example\.com/)
  assert.doesNotMatch(widePlain, /FLOW ─|TOOLS ─|SessionStart|PreToolUse/)

  // Medium width (80 cols) degrades to 2-line compact Usage + Branch/Model
  const med = stripAnsi(renderSplitDashboard(snap, { width: 80, ansi: true })).split('\n')
  assert.equal(med.length, 2)
  assert.match(med[1], /⎇ main ↑2/)
  assert.ok(med.every(l => l.length <= 80))

  // Narrow width (46 cols) degrades to 1-line band
  const narrow = stripAnsi(renderSplitDashboard(snap, { width: 46, ansi: true })).split('\n')
  assert.equal(narrow.length, 1)
  assert.ok(narrow[0].length <= 46)

  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('statusLine skips Flow/sessions overhead, detects live quota, and auto-mode adapts to active watcher', () => {
  const stateDir = makeTempDir()
  const cid = 'conv-auto'

  assert.equal(hasLiveQuota(null), false)
  assert.equal(hasLiveQuota({ 'gemini-5h': { disabled: true, remaining_fraction: 0.5 } }), false)
  assert.equal(hasLiveQuota({ 'gemini-5h': { remaining_fraction: 0.75 } }), true)
  assert.ok(getGitHeadSignature(process.cwd()).length > 0)

  const cliPayload = {
    conversation_id: cid,
    cwd: process.cwd(),
    email: 'auto@example.com',
    plan_tier: 'Pro',
    model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' },
    context_window: { context_window_size: 1_000_000, used_percentage: 18 },
    quota: { 'gemini-5h': { remaining_fraction: 0.75 } },
    cost: { total_usd: 0.25 },
    terminal_width: 124,
  }

  writeCliState(stateDir, cid, cliPayload, NOW + 50)
  const merged = readSession(stateDir, cid)
  assert.equal(merged.account.email, 'auto@example.com')
  assert.equal(listSessions(stateDir).length, 1)

  // No watcher active -> auto mode renders compact 2-column Usage + Info/Branch dashboard (<= 4 lines)
  const inlineOut = stripAnsi(
    renderStatusLineFromPayload(cliPayload, {
      mode: 'auto',
      stateDir,
      ansi: true,
      now: NOW + 100,
    }),
  )
  const inlineLines = inlineOut.split('\n')
  assert.ok(inlineLines.length >= 3 && inlineLines.length <= 4)
  assert.match(inlineOut, /USAGE ─/)
  assert.match(inlineOut, /INFO ─/)
  assert.doesNotMatch(inlineOut, /FLOW ─|TOOLS ─/)

  // Watcher active -> auto mode automatically collapses to 1-line band
  registerWatcher(stateDir, { pid: process.pid, conversationId: cid, cwd: process.cwd(), now: NOW + 100 })
  assert.equal(hasActiveWatcher(stateDir, { conversationId: cid, now: NOW + 200 }), true)
  const dockedOut = stripAnsi(
    renderStatusLineFromPayload(cliPayload, {
      mode: 'auto',
      stateDir,
      ansi: true,
      now: NOW + 200,
    }),
  )
  assert.equal(dockedOut.split('\n').length, 1)
  assert.match(dockedOut, /5h 25%.*ctx 18%/)

  // Watcher exits -> auto mode expands back to compact 2-column dashboard
  unregisterWatcher(stateDir, process.pid)
  assert.equal(hasActiveWatcher(stateDir, { conversationId: cid, now: NOW + 300 }), false)
  const restoredOut = stripAnsi(
    renderStatusLineFromPayload(cliPayload, {
      mode: 'auto',
      stateDir,
      ansi: true,
      now: NOW + 300,
    }),
  )
  assert.ok(restoredOut.split('\n').length >= 3 && restoredOut.split('\n').length <= 4)

  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('dock helpers manage dismissed state and safely no-op outside tmux', () => {
  const stateDir = makeTempDir()
  assert.deepEqual(
    openTmuxDashboardPane({ scriptDir: SCRIPT_DIR, stateDir, conversationId: 'c1', env: {} }),
    { opened: false, reason: 'not-in-tmux' },
  )
  assert.deepEqual(
    openTmuxDashboardPane({
      scriptDir: SCRIPT_DIR,
      stateDir,
      conversationId: 'c1',
      env: { TMUX: '/tmp/tmux-1000/default,1,0', SESSION_DASHBOARD_NO_DOCK: '1' },
    }),
    { opened: false, reason: 'disabled-by-env' },
  )
  assert.equal(isDockDismissed(stateDir, 'c1'), false)
  markDockDismissed(stateDir, 'c1')
  assert.equal(isDockDismissed(stateDir, 'c1'), true)
  assert.deepEqual(
    openTmuxDashboardPane({
      scriptDir: SCRIPT_DIR,
      stateDir,
      conversationId: 'c1',
      env: { TMUX: '/tmp/tmux-1000/default,1,0' },
    }),
    { opened: false, reason: 'dismissed' },
  )
  clearDockDismissed(stateDir, 'c1')
  assert.equal(isDockDismissed(stateDir, 'c1'), false)

  fs.rmSync(stateDir, { recursive: true, force: true })
})
