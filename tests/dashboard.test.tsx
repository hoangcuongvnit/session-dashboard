import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'session-dashboard',
  component: 'Pane',
  requestId: 'dashboard',
  props: {
    title: 'Dashboard',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'session-dashboard',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const GIT = '## main...origin/main [ahead 2]\n M src/auth.ts\n?? test/login.ts\n'
const NOW = Date.parse('2026-11-28T10:00:00Z')

const LOGIN = JSON.stringify({
  oauthAccount: {
    displayName: 'Test User',
    emailAddress: 'test@example.com',
    organizationType: 'claude_max',
    organizationRateLimitTier: 'default_claude_max_5x',
  },
  cachedUsageUtilization: {
    utilization: {
      five_hour: { utilization: 40, resets_at: '2026-11-28T12:15:00Z' },
      seven_day: { utilization: 10, resets_at: '2026-12-01T10:00:00Z' },
      limits: [
        { kind: 'session', percent: 40, resets_at: '2026-11-28T12:15:00Z', scope: null },
        { kind: 'weekly_scoped', percent: 43, resets_at: '2026-12-01T10:00:00Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
      ],
    },
  },
})

/** The part of a context breakdown the setup section counts. */
const BREAKDOWN = {
  mcpTools: [
    { name: 'mcp__linear__create_issue', serverName: 'linear', tokens: 10, isLoaded: true },
    { name: 'mcp__linear__list_issues', serverName: 'linear', tokens: 10, isLoaded: false },
    { name: 'mcp__docs__search', serverName: 'docs', tokens: 10, isLoaded: true },
  ],
  agents: [{ agentType: 'reviewer', source: 'projectSettings', tokens: 5 }],
  skills: { totalSkills: 12, includedSkills: 12, tokens: 100, skillFrontmatter: [] },
  slashCommands: { totalCommands: 40, includedCommands: 40, tokens: 100 },
} as never

/** The merged `hooks` setting: two commands on PreToolUse, one on Stop. */
const HOOKS = {
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'a' }, { type: 'command', command: 'b' }] }],
  Stop: [{ hooks: [{ type: 'command', command: 'c' }] }],
}

/** Stands in for the engine: every call the mod makes on `$`. */
function engine(on: On, rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]) {
  on('command.register', () => ({ value: { command: 'dash' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: GIT, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? '/cfg' : '/home/u' }))
  on('fs.read', () => ({ value: LOGIN }))
  on('session.identity', () => ({ value: { kind: 'claude.ai', isVerified: false } }))
  on('session.usage', (_, e) => ({
    value: {
      startedAt: 0,
      context: { tokens: 340000, window: 1000000, percent: 34, ...(e?.breakdown !== undefined ? { breakdown: BREAKDOWN } : {}) },
      rateLimits,
      cost: { usd: 0.42 },
    },
  }))
  on('session.cwd', () => ({ value: '/home/u/Projects/session-dashboard' }))
  on('settings.read', () => ({ value: { hooks: HOOKS } }))
  on('session.model', () => ({ value: 'Fable 5.2' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  let now = NOW
  on('clock.now', () => ({ value: (now += 1) }))
  on('clock.every', () => ({ value: undefined }))
}

/** Each row of the pane is one Text; nested spans make up its shown text. */
async function rows(ui: { findAll: (q: { type: 'Text' }) => Promise<{ text?: string }[]> }): Promise<string[]> {
  return (await ui.findAll({ type: 'Text' })).map(one => one.text ?? '')
}

test('the pane lines its rows up behind a label gutter', async ($, on) => {
  engine(on, [
    { kind: 'five_hour', percentUsed: 24, resetsAt: '2026-11-28T12:30:00Z' },
    { kind: 'seven_day', percentUsed: 12.5, resetsAt: '2026-12-02T10:00:00Z' },
  ])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'git diff' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 48 }, surface })
    const shown = await rows(ui)
    expect(shown).toContain('Test User   Max 5x              test@example.com')
    // two meters to a row; the model's own weekly limit comes from the login's cached figures
    expect(shown).toContain('5h    ━─────  24% 2h30m  7d  ━─────  13% 4d')
    expect(shown).toContain('fable ━━━───  43% 3d*    ctx ━━────  34% 340k/1M')
    expect(shown.filter(line => /^(5h|7d|fable|ctx) .*%/.test(line))).toHaveLength(2)
    expect(shown).toContain('USAGE ' + '─'.repeat(35) + ' % used')
    expect(shown).toContain('⎇  main ↑2 · ±  1 modified · ?  1 untracked')
    expect(shown).toContain('TOOLS ' + '─'.repeat(26) + ' 1 call · ~$0.42')
    expect(shown.some(line => /^✓ Bash +\d+\.\ds  git diff$/.test(line))).toBe(true)
    for (const line of shown) expect(line.length).toBeLessThanOrEqual(48)
    await ui.unmount()
  }
})

test('a narrow pane shortens the bars, drops the notes and never overflows', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 24, resetsAt: '2026-11-28T12:30:00Z' }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 30 }, surface: 'terminal' })
  const shown = await rows(ui)
  expect(shown).toContain('5h    ━──  24%  fable ━──  43%')
  expect(shown).toContain('ctx   ━──  34%')
  expect(shown.filter(line => /^(5h|ctx) /.test(line)).every(line => line.length <= 30)).toBe(true)
  await ui.unmount()
})

test('before a live reading the pane falls back to the cached limits, marked *', async ($, on) => {
  engine(on, [])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const shown = await rows(ui)
  expect(shown.some(line => /^5h .* 40% 2h15m\* +7d .* 10% 3d\*$/.test(line))).toBe(true)
  expect(shown.some(line => /^fable .* 43% 3d\* +ctx .* 34% 340k\/1M$/.test(line))).toBe(true)
  await ui.unmount()
})

test('the band is one short row of what is used', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 24 }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/a/b/c.ts' })

  const ui = await $.ui.mount(BAND)
  expect((await ui.find({ type: 'Text', text: /ctx/ }))?.text).toBe('5h 24%  ctx 34%  │  ~$0.42 · 1 tool')
  await ui.unmount()
})

test('a window whose reset time has passed shows as unused again', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 90, resetsAt: '2026-11-28T09:00:00Z' }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await rows(ui)).some(line => /^5h .*   0% reset /.test(line))).toBe(true)
  await ui.unmount()
})

/** A whole row of the diagram, not one of the spans nested inside it. */
const isFlowRow = (line: string) => line.length > 12 && /^(. prompt ──|└┬ . model| [│├└])/.test(line)

test('the flow is a fixed diagram: the same rows before and after tool calls', async ($, on) => {
  engine(on, [])
  on('tool.run', () => ({ result: {} }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const props = { ...PANE.props, bodyColumns: 50 }

  const before = await $.ui.mount({ ...PANE, props, surface: 'terminal' })
  const idle = await rows(before)
  expect(idle.findIndex(line => line.startsWith('FLOW ─'))).toBeLessThan(idle.findIndex(line => line.startsWith('TOOLS ─')))
  const railed = (text: string, fill: string, end: string) => text + fill.repeat(46 - text.length) + end
  expect(idle.filter(isFlowRow)).toEqual([
    '○ prompt ── ◇ UserPromptSubmit ── ○ context',
    railed('└┬ ○ model Fable 5.2 ←', '─', '┐'),
    railed(' ├─ ○ think ── ○ write ── ○ tool use', ' ', '│'),
    railed(' ├─ ◇ PreToolUse ── ○ permit ── ○ auto', ' ', '│'),
    railed(' │  └─ ○ tool ── ◇ PostToolUse ', '─', '┤'),
    railed(' ├─ ◇ SubStart ── ○ agent ── ◇ SubStop ', '─', '┤'),
    railed(' ├─ ◇ PreCompact ── ○ compact ', '─', '┘'),
    ' └─ ◇ Stop ── ○ done',
  ])
  await before.unmount()

  await $.tool.call({ tool: 'Bash', command: 'git diff' })
  await $.tool.call({ tool: 'Bash', command: 'git status' })

  const after = await $.ui.mount({ ...PANE, props, surface: 'terminal' })
  const shown = await rows(after)
  expect(shown.some(line => /^ ├─ ◆ PreToolUse ── ✓ permit ×2 ── ○ auto +│$/.test(line))).toBe(true)
  expect(shown.some(line => /^ │ {2}└─ ✓ tool ×2 ── . PostToolUse ─+┤$/.test(line))).toBe(true)
  // exactly as tall as before, and the rail has not moved
  expect(shown.filter(isFlowRow)).toHaveLength(8)
  expect(shown).toContain(railed(' ├─ ◇ PreCompact ── ○ compact ', '─', '┘'))
  for (const line of shown) expect(line.length).toBeLessThanOrEqual(50)
  await after.unmount()
})

test('the flow names the model, and a new prompt empties the tool list', async ($, on) => {
  engine(on, [])
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'git diff' })

  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  let shown = await rows(ui)
  expect(shown.some(line => line.startsWith('model'))).toBe(false)
  expect(shown.some(line => /^└┬ . model Fable 5\.2 ←─+┐$/.test(line))).toBe(true)
  // the model's name is the one yellow text in the diagram
  const named = (await ui.findAll({ type: 'Text' })).filter(one => one.text === ' Fable 5.2')
  expect(named.map(one => one.props.color)).toEqual(['yellow'])
  expect(shown.some(line => /Bash/.test(line))).toBe(true)
  await ui.unmount()

  await $.prompt.submit({ text: 'next', wait: false, origin: { kind: 'composer' } })

  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  shown = await rows(ui)
  expect(shown.some(line => /Bash/.test(line))).toBe(false)
  expect(shown.some(line => /no tool calls yet/.test(line))).toBe(true)
  await ui.unmount()
})

test('the flow sits second, between the meters and the info section', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 24 }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const shown = await rows(ui)
  const at = (test: (line: string) => boolean) => shown.findIndex(test)
  const ctx = at(line => line.startsWith('ctx '))
  const flow = at(line => line.startsWith('FLOW ─'))
  const git = at(line => line.startsWith('INFO ─'))
  const tool = at(line => line.startsWith('TOOLS ─'))
  expect(ctx).toBeGreaterThan(-1)
  expect(flow).toBeGreaterThan(ctx)
  expect(git).toBeGreaterThan(flow)
  expect(tool).toBeGreaterThan(git)
  await ui.unmount()
})

test('one info section under the flow: the folder on its rule, a git row, a row of counts', async ($, on) => {
  engine(on, [])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 50 }, surface: 'terminal' })
  const shown = await rows(ui)
  const at = (start: string) => shown.findIndex(line => line.startsWith(start))
  expect(at('INFO ─')).toBeGreaterThan(at('FLOW ─'))
  expect(at('TOOLS ─')).toBeGreaterThan(at('INFO ─'))
  // git and setup no longer have sections of their own
  expect(shown.some(line => /^(GIT|SETUP) ─/.test(line))).toBe(false)
  expect(shown).toContain('INFO ' + '─'.repeat(16) + ' ~/Projects/session-dashboard')
  expect(shown).toContain('⎇  main ↑2 · ±  1 modified · ?  1 untracked')
  expect(shown).toContain('2 mcp · 12 skills · 3 hooks · 1 agent · 3 tools')
  for (const line of shown) expect(line.length).toBeLessThanOrEqual(50)
  await ui.unmount()

  // a narrow pane keeps the end of the folder and drops the facts that do not fit
  const narrow = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 30 }, surface: 'terminal' })
  const tight = await rows(narrow)
  expect(tight).toContain('INFO ─ …ects/session-dashboard')
  expect(tight).toContain('⎇  main ↑2 · ±  1 modified')
  expect(tight).toContain('2 mcp · 12 skills · 3 hooks')
  for (const line of tight.filter(line => /mcp|INFO|main/.test(line))) expect(line.length).toBeLessThanOrEqual(30)
  await narrow.unmount()
})
