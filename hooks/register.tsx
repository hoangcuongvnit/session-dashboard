import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Account, CallStatus, GitInfo, Flow, Limit, Setup, ToolCall, TurnInfo, Usage } from '../types'

const PANE = 'dashboard'
const MAX_CALLS = 200
const GIT_EVERY_MS = 5000
/** The login record holds the account and the usage figures Claude Code caches. */
const ACCOUNT_EVERY_MS = 30_000
/** A safety net under `session.measure`, which reports each change as it happens. */
const USAGE_EVERY_MS = 15_000
/** Redraws the pane so the reset countdowns keep counting. */
const TICK_EVERY_MS = 30_000
const BAR_MIN = 3
const BAR_MAX = 22
/** What the session has loaded changes rarely: a prompt rereads it, and this timer under it. */
const SETUP_EVERY_MS = 60_000
const PANE_ROWS = 30
/** Rows the flow diagram always takes: its rule and eight rows of nodes. */
const FLOW_ROWS = 9
/** The column of the flow diagram's return rail. */
const FLOW_RAIL = 46
/** The dock width asked for: room for a label, a bar, a figure and a note. */
const PANE_COLUMNS = 52
/** Width of the label gutter every row starts with, so values line up. */
const GUTTER = 6
/** The mark that leads the git row's branch name. */
const GIT_BRANCH_ICON = '⎇'
/** How many meters share one row of the usage section. */
const METER_COLUMNS = 2

// Bump a shape tag when that value's fields change: old stored values are dropped.
const calls = atom({ plugin: 'session-dashboard', key: 'calls' } as const, [], { shape: 'calls-1' })
const git = atom({ plugin: 'session-dashboard', key: 'git' } as const, null)
const usage = atom({ plugin: 'session-dashboard', key: 'usage' } as const, null, { shape: 'usage-2' })
const account = atom({ plugin: 'session-dashboard', key: 'account' } as const, null)
const model = atom({ plugin: 'session-dashboard', key: 'model' } as const, '')
const turnTools = atom({ plugin: 'session-dashboard', key: 'turnTools' } as const, 0)
const tick = atom({ plugin: 'session-dashboard', key: 'tick' } as const, 0)
const EMPTY_FLOW: Flow = {
  hasPrompt: false,
  hasContext: false,
  model: 0,
  isModelOn: false,
  phase: null,
  phases: { think: false, write: false, call: false },
  gate: 0,
  judge: 0,
  judgeOn: 0,
  tool: 0,
  denied: 0,
  failed: 0,
  open: {},
  agent: 0,
  agentOn: 0,
  compact: 0,
  isCompactOn: false,
  hooks: { submit: 0, pre: 0, post: 0, subStart: 0, subStop: 0, preCompact: 0, stop: 0 },
  done: null,
}
const flowState = atom({ plugin: 'session-dashboard', key: 'flow' } as const, EMPTY_FLOW, { shape: 'flow-2' })
const setup = atom({ plugin: 'session-dashboard', key: 'setup' } as const, null, { shape: 'setup-1' })
const turn = atom({ plugin: 'session-dashboard', key: 'turn' } as const, { n: 0, startedAt: 0, isRunning: false })

// ───────────────────────── helpers ─────────────────────────

const DETAIL_KEYS = ['command', 'file_path', 'pattern', 'url', 'skill', 'query', 'description', 'prompt']

function detailOf(e: unknown): string {
  const input = e as Record<string, unknown>
  for (const key of DETAIL_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.length > 0) {
      return value.replace(/\s+/g, ' ').trim()
    }
  }

  return ''
}

function shortPath(path: string): string {
  const parts = path.split('/')

  return parts.length > 3 ? '…/' + parts.slice(-2).join('/') : path
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M'
  if (n >= 1000) return Math.round(n / 1000) + 'k'

  return String(n)
}

/** A thin meter: a heavy line for what is used, a light one for what is left. */
function meterParts(fraction: number, width: number): { full: string; empty: string } {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * width)

  return { full: '━'.repeat(filled), empty: '─'.repeat(width - filled) }
}

/** Colour by how much is used: little green, getting high yellow, nearly out red. */
function usedColor(percentUsed: number): string {
  return percentUsed < 50 ? 'green' : percentUsed < 80 ? 'yellow' : 'red'
}

/** Time until a window resets, compact: `2h30m`, `4d3h`, `45m`. */
function untilReset(resetsAt: string | undefined, now: number): string {
  if (resetsAt === undefined) return ''
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return '0m'
  const minutes = Math.round(ms / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return `${days}d${hours > 0 ? hours + 'h' : ''}`
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}m`

  return `${mins}m`
}

const LIMIT_LABEL: Record<string, string> = {
  five_hour: '5h',
  seven_day: '7d',
  spend_limit: '$',
}

const PLAN_LABEL: Record<string, string> = {
  claude_pro: 'Claude Pro',
  claude_max: 'Claude Max',
  claude_team: 'Claude Team',
  claude_enterprise: 'Claude Enterprise',
}

function planLabel(type: string | undefined, tier: string | undefined): string | undefined {
  if (type === undefined) return undefined
  const base = PLAN_LABEL[type] ?? type
  const multiple = /(\d+)x/.exec(tier ?? '')?.[1]

  return multiple !== undefined ? `${base} ${multiple}x` : base
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

// ───────────────────────── data sources ─────────────────────────

function parseGit(stdout: string): GitInfo {
  const lines = stdout.split('\n').filter(line => line.length > 0)
  const head = lines[0]?.startsWith('## ') ? lines.shift()!.slice(3) : ''
  const branch = head.split('...')[0]?.replace(/^No commits yet on /, '') || '?'
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0)
  const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0)

  return { isRepo: true, branch, ahead, behind, files: lines }
}

async function refreshGit($: EngineInterface): Promise<void> {
  let next: GitInfo
  try {
    const ran = await $.process.run(['git', 'status', '--porcelain=v1', '--branch'], { timeoutMs: 5000 })
    next = ran.exitCode === 0 ? parseGit(ran.stdout) : { isRepo: false, branch: '', ahead: 0, behind: 0, files: [] }
  } catch {
    next = { isRepo: false, branch: '', ahead: 0, behind: 0, files: [] }
  }
  const prev = await read($, git)
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    await update($, git, () => next)
  }
}

/** The login record Claude Code keeps: `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`. */
async function readLoginRecord($: EngineInterface): Promise<Record<string, unknown> | undefined> {
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = await $.env.get('HOME')
  const path = configDir !== undefined ? `${configDir}/.claude.json` : home !== undefined ? `${home}/.claude.json` : undefined
  if (path === undefined) return undefined
  try {
    return JSON.parse(await $.fs.read(path)) as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * Five-hour / seven-day figures Claude Code cached in the login record, and when
 * it fetched them; plus the weekly limits scoped to one model (such as Fable),
 * which only that record carries.
 */
function cachedLimits(record: Record<string, unknown> | undefined): { limits: Limit[]; scoped: Limit[]; fetchedAt: number } {
  const cache = record?.cachedUsageUtilization as { fetchedAtMs?: unknown; utilization?: Record<string, unknown> } | undefined
  const limits: Limit[] = []
  for (const kind of ['five_hour', 'seven_day']) {
    const window = cache?.utilization?.[kind] as { utilization?: unknown; resets_at?: unknown } | null | undefined
    if (window && typeof window.utilization === 'number') {
      limits.push({ kind, percentUsed: window.utilization, resetsAt: asString(window.resets_at), isCached: true })
    }
  }

  const scoped: Limit[] = []
  const listed = cache?.utilization?.limits
  for (const one of (Array.isArray(listed) ? listed : []) as (Record<string, unknown> | null)[]) {
    const scope = one?.scope as { model?: { display_name?: unknown } | null } | null | undefined
    const name = asString(scope?.model?.display_name)
    if (one?.kind === 'weekly_scoped' && name !== undefined && typeof one.percent === 'number') {
      scoped.push({
        kind: 'weekly_scoped',
        label: name.toLowerCase().replace(/\s+/g, '').slice(0, GUTTER - 1),
        percentUsed: one.percent,
        resetsAt: asString(one.resets_at),
        isCached: true,
      })
    }
  }

  return { limits, scoped, fetchedAt: typeof cache?.fetchedAtMs === 'number' ? cache.fetchedAtMs : 0 }
}

let lastRecord: Record<string, unknown> | undefined

/** The main loop's model, as `/model` shows it; read again often, since `/model` can change it mid-session. */
async function refreshModel($: EngineInterface): Promise<void> {
  try {
    const next = await $.session.model()
    if ((await read($, model)) !== next) {
      await update($, model, () => next)
    }
  } catch {
    // keep the last known model
  }
}

async function refreshAccount($: EngineInterface): Promise<void> {
  lastRecord = await readLoginRecord($)
  const oauth = (lastRecord?.oauthAccount ?? {}) as Record<string, unknown>

  let kind = 'unknown'
  let email: string | undefined
  try {
    const id = await $.session.identity()
    kind = id.kind ?? kind
    email = id.email
  } catch {
    // identity can be refused by policy; the login record still names the account.
  }

  const next: Account = {
    kind,
    name: asString(oauth.displayName) ?? asString(oauth.fullName),
    email: email ?? asString(oauth.emailAddress),
    plan: planLabel(asString(oauth.organizationType), asString(oauth.organizationRateLimitTier)),
    org: asString(oauth.organizationName),
  }
  const prev = await read($, account)
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    await update($, account, () => next)
  }
  await refreshUsage($)
}

type Figures = {
  context: { percent?: number; tokens?: number; window: number }
  rateLimits: readonly { kind: string; percentUsed: number; resetsAt?: string }[]
  cost?: { usd: number }
}

/** When this session last had its own reading of the limits confirmed or changed. */
let liveAt = 0
let liveKey = ''

/**
 * Stores the figures the pane and band draw. The limits come from whichever
 * reading is newer: this session's last API response, or the figures Claude
 * Code fetched for the account and cached (which also count other sessions).
 */
async function applyUsage($: EngineInterface, figures: Figures, isConfirmed = false): Promise<void> {
  const now = await $.clock.now()
  const live: Limit[] = figures.rateLimits.map(one => ({
    kind: one.kind,
    percentUsed: one.percentUsed,
    resetsAt: one.resetsAt,
    isCached: false,
  }))
  const key = JSON.stringify(live)
  if (live.length > 0 && (key !== liveKey || isConfirmed)) {
    liveKey = key
    liveAt = now
  }
  const cached = cachedLimits(lastRecord)
  const limits = live.length > 0 && liveAt >= cached.fetchedAt ? live : cached.limits.length > 0 ? cached.limits : live
  const next: Usage = {
    percent: figures.context.percent,
    tokens: figures.context.tokens,
    window: figures.context.window,
    usd: figures.cost?.usd,
    limits: [...limits, ...cached.scoped],
  }
  const prev = await read($, usage)
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    await update($, usage, () => next)
  }
}

async function refreshUsage($: EngineInterface, isConfirmed = false): Promise<void> {
  try {
    await applyUsage($, await $.session.usage(), isConfirmed)
  } catch {
    // Usage is decoration: a failed read leaves the last figures standing.
  }
}

// ───────────────────────── setup ─────────────────────────

/** How many settings hooks a `hooks` settings value holds, and the events they stand on. */
function countHooks(value: unknown): { hooks: number; hookEvents: string[] } {
  let hooks = 0
  const hookEvents: string[] = []
  if (value !== null && typeof value === 'object') {
    for (const [event, entries] of Object.entries(value as Record<string, unknown>)) {
      let here = 0
      for (const entry of Array.isArray(entries) ? entries : []) {
        const inner = (entry as { hooks?: unknown } | null)?.hooks
        here += Array.isArray(inner) ? inner.length : 0
      }
      if (here > 0) hookEvents.push(event)
      hooks += here
    }
  }

  return { hooks, hookEvents }
}

/**
 * Reads where the session runs and what it has loaded. Each source is read on
 * its own: one that fails leaves its last figures standing.
 */
async function refreshSetup($: EngineInterface): Promise<void> {
  const prev = await read($, setup)
  const next: Setup = { ...(prev ?? { cwd: '' }) }
  try {
    next.cwd = await $.session.cwd()
    next.home = await $.env.get('HOME')
  } catch {
    // keep the last known folder
  }
  try {
    // `summary` is estimated locally: no token-count request is sent for it.
    const breakdown = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
    if (breakdown !== undefined) {
      next.mcpTools = breakdown.mcpTools.length
      next.mcpServers = new Set(breakdown.mcpTools.map(tool => tool.serverName)).size
      next.agents = breakdown.agents.length
      next.skills = breakdown.skills?.totalSkills ?? 0
      next.commands = breakdown.slashCommands?.totalCommands
    }
  } catch {
    // keep the last counts
  }
  if (next.mcpTools === undefined) {
    try {
      // No breakdown: count the MCP tools the model has, by the server in `mcp__<server>__<tool>`.
      const tools = (await $.tool.list()).filter(tool => tool.mcp)
      next.mcpTools = tools.length
      next.mcpServers = new Set(tools.map(tool => tool.name.split('__')[1] ?? tool.name)).size
    } catch {
      // keep the last counts
    }
  }
  try {
    Object.assign(next, countHooks(await $.settings.read({ key: 'hooks' })))
  } catch {
    // keep the last count
  }
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    await update($, setup, () => next)
  }
}

// ───────────────────────── lifecycle flow ─────────────────────────

/**
 * Moves the flow diagram's state. It never throws: the diagram is decoration,
 * and no model request or tool call may fail over it.
 */
async function flowSet($: EngineInterface, change: (flow: Flow) => Flow): Promise<void> {
  try {
    await update($, flowState, change)
  } catch {
    // decoration only
  }
}

/** Counts one firing of a classic hook point; not awaited, so the hook point never waits on the drawing. */
function hookFired($: EngineInterface, name: keyof Flow['hooks']): void {
  void flowSet($, f => ({ ...f, hooks: { ...f.hooks, [name]: f.hooks[name] + 1 } }))
}

const PHASE_OF: Record<string, 'think' | 'write' | 'call' | undefined> = {
  thinking: 'think',
  text: 'write',
  tool: 'call',
  input: 'call',
}

function without(open: Flow['open'], id: string): Flow['open'] {
  const { [id]: _gone, ...rest } = open

  return rest
}

// ───────────────────────── hooks ─────────────────────────

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'dash',
      description: 'Open the Dashboard pane (account, limits, flow, folder, git, tool calls)',
    })
    void $.ui.open({ id: PANE, title: 'Dashboard', rows: PANE_ROWS, columns: PANE_COLUMNS })
    void refreshGit($)
    void refreshAccount($)
    void refreshModel($)
    void refreshSetup($)
    $.clock.every(SETUP_EVERY_MS, () => void refreshSetup($))
    $.clock.every(GIT_EVERY_MS, () => void refreshGit($))
    $.clock.every(GIT_EVERY_MS, () => void refreshModel($))
    $.clock.every(ACCOUNT_EVERY_MS, () => void refreshAccount($))
    $.clock.every(USAGE_EVERY_MS, () => void refreshUsage($))
    $.clock.every(TICK_EVERY_MS, () => void update($, tick, n => n + 1))

    return next(e)
  })

  on('command.run', { command: 'dash' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: 'Dashboard', rows: PANE_ROWS, columns: PANE_COLUMNS })
    void refreshGit($)
    void refreshAccount($)
    void refreshSetup($)

    return { text: opened.isPlaced ? 'Dashboard opened.' : `Dashboard not shown: ${opened.reason}` }
  }).catch(() => ({ text: 'Could not open the Dashboard.' }))

  on('prompt.submit', async ($, e, next) => {
    await update($, turnTools, () => 0)
    // The tool list is the current turn's: a new prompt starts it empty.
    await update($, calls, () => [])
    // A new turn: the flow diagram starts over, with the prompt received.
    const startedAt = await $.clock.now()
    await update($, turn, t => ({ n: t.n + 1, startedAt, isRunning: true }))
    await flowSet($, () => ({ ...EMPTY_FLOW, hasPrompt: true }))
    // Every prompt starts from fresh figures: the login record (account, cached
    // limits), the session's usage, and git. Not awaited, so the prompt never waits.
    void refreshAccount($)
    void refreshGit($)
    void refreshModel($)
    void refreshSetup($)
    void update($, tick, n => n + 1)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const startedAt = await $.clock.now()
    const call: ToolCall = { id: e.tool_use_id, tool: e.tool, detail: detailOf(e), status: 'runs', startedAt }
    await update($, calls, list => [...list, call].slice(-MAX_CALLS))
    await update($, turnTools, n => n + 1)
    // The call enters the permission gate; `tool.run` moves it on once it may run.
    await flowSet($, f => ({ ...f, gate: f.gate + 1, open: { ...f.open, [e.tool_use_id]: 'gate' } }))

    const ran = await next(e)

    const status: CallStatus = ran.deny !== undefined ? 'denied' : ran.isError === true ? 'error' : 'ok'
    await flowSet($, f => ({
      ...f,
      open: without(f.open, e.tool_use_id),
      denied: f.denied + (status === 'denied' ? 1 : 0),
      failed: f.failed + (status === 'error' ? 1 : 0),
    }))
    const ms = (await $.clock.now()) - startedAt
    await update($, calls, list => list.map(one => (one.id === call.id ? { ...one, status, ms } : one)))
    void refreshUsage($)
    if (e.tool === 'Bash' || e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
      void refreshGit($)
    }

    return ran
  }).catch(($, e, next) => next(e))

  // Permission is settled once the tool actually runs: the call leaves the gate.
  on('tool.run', async ($, e, next) => {
    await flowSet($, f => ({ ...f, tool: f.tool + 1, open: { ...f.open, [e.tool_use_id]: 'tool' } }))

    return next(e)
  }).catch(($, e, next) => next(e))

  // Each model request of the main loop lights the model node, and the kind of
  // chunk arriving says which phase it is in. Subagents' requests pass untouched.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      return yield* next(e)
    }
    await flowSet($, f => ({ ...f, model: f.model + 1, isModelOn: true, phase: null }))
    let phase: 'think' | 'write' | 'call' | null = null
    try {
      const stream = next(e)
      for (;;) {
        const item = await stream.next()
        if (item.done === true) {
          return item.value
        }
        const now = PHASE_OF[item.value.kind]
        if (now !== undefined && now !== phase) {
          phase = now
          // one write per change of phase, never one per chunk
          void flowSet($, f => ({ ...f, phase: now, phases: { ...f.phases, [now]: true } }))
        }
        yield item.value
      }
    } finally {
      await flowSet($, f => ({ ...f, isModelOn: false, phase: null }))
    }
  })

  // The system prompt and context being put together for a request.
  on('prompt.compose', async ($, e, next) => {
    void flowSet($, f => (f.hasContext ? f : { ...f, hasContext: true }))

    return next(e)
  }).catch(($, e, next) => next(e))

  // Auto mode asking its classifier whether a call may run.
  on('tool.judge', async ($, e, next) => {
    await flowSet($, f => ({ ...f, judge: f.judge + 1, judgeOn: f.judgeOn + 1 }))
    try {
      return await next(e)
    } finally {
      await flowSet($, f => ({ ...f, judgeOn: Math.max(0, f.judgeOn - 1) }))
    }
  }).catch(($, e, next) => next(e))

  // The classic hook points. The harness raises each one whether or not a
  // settings hook is configured for it, so the diagram shows where they sit.
  on('classic.UserPromptSubmit', ($, e, next) => (hookFired($, 'submit'), next(e))).catch(($, e, next) => next(e))
  on('classic.PreToolUse', ($, e, next) => (hookFired($, 'pre'), next(e))).catch(($, e, next) => next(e))
  on('classic.PostToolUse', ($, e, next) => (hookFired($, 'post'), next(e))).catch(($, e, next) => next(e))
  on('classic.PostToolUseFailure', ($, e, next) => (hookFired($, 'post'), next(e))).catch(($, e, next) => next(e))
  on('classic.SubagentStart', ($, e, next) => (hookFired($, 'subStart'), next(e))).catch(($, e, next) => next(e))
  on('classic.SubagentStop', ($, e, next) => (hookFired($, 'subStop'), next(e))).catch(($, e, next) => next(e))
  on('classic.PreCompact', ($, e, next) => (hookFired($, 'preCompact'), next(e))).catch(($, e, next) => next(e))
  on('classic.Stop', ($, e, next) => (hookFired($, 'stop'), next(e))).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    await flowSet($, f => ({ ...f, agent: f.agent + 1, agentOn: f.agentOn + 1 }))
    try {
      return await next(e)
    } finally {
      await flowSet($, f => ({ ...f, agentOn: Math.max(0, f.agentOn - 1) }))
    }
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    await flowSet($, f => ({ ...f, compact: f.compact + 1, isCompactOn: true }))
    try {
      return await next(e)
    } finally {
      await flowSet($, f => ({ ...f, isCompactOn: false }))
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      const REASON: Record<string, string> = { answer: 'answered', aborted: 'interrupted', refusal: 'refused', error: 'API error' }
      // The turn is over: nothing is in flight any more, and the end node says how it ended.
      await flowSet($, f => ({
        ...f,
        isModelOn: false,
        phase: null,
        isCompactOn: false,
        agentOn: 0,
        judgeOn: 0,
        open: {},
        done: { reason: REASON[e.reason] ?? e.reason, ms: e.durationMs, isGood: e.reason === 'answer' },
      }))
      try {
        await update($, turn, t => ({ ...t, isRunning: false }))
      } catch {
        // decoration only
      }
    }

    // A response just arrived: this session's reading is as fresh as it gets.
    void refreshUsage($, true)
    void refreshGit($)

    return next(e)
  })

  // The engine raises this whenever the context fill, a limit or the cost moves.
  on('session.measure', async ($, e, next) => {
    void applyUsage($, e, e.changed.includes('rateLimits')).catch(() => undefined)

    return next(e)
  })

  // ── the pane ──
  // A label gutter on the left, values aligned on the right of it. Every row is
  // ONE Text (coloured spans nested inside), truncated: exactly one line tall,
  // nothing laid out side by side.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const width = Math.max(24, e.props.bodyColumns)
    const rows = Math.max(6, e.props.scroll?.bodyRows ?? PANE_ROWS)
    const now = await $.clock.now()
    const who = await read($, account)
    const modelName = await read($, model)
    const u = await read($, usage)
    const info = await read($, git)
    const list = await read($, calls)
    await read($, tick) // redraw on the tick, so the countdowns below stay current
    const flow: Flow = await read($, flowState)
    const turnInfo: TurnInfo = await read($, turn)
    const loaded: Setup | null = await read($, setup)
    const top: JSX.Element[] = []
    const row = (...spans: (JSX.Element | string | false | undefined)[]) => <Text wrap="truncate">{spans}</Text>
    const label = (text: string) => <Text dimColor>{text.padEnd(GUTTER)}</Text>
    // Every section opens the same way: its title in colour, a rule across the
    // pane, and the section's one-line summary at the right edge.
    const section = (title: string, summary: string, summaryColor?: string) => {
      const fill = Math.max(1, width - title.length - 2 - (summary === '' ? -1 : summary.length))
      return row(
        <Text bold color="cyan">{title}</Text>,
        <Text dimColor>{' ' + '─'.repeat(fill) + (summary === '' ? '' : ' ')}</Text>,
        summary !== '' && <Text color={summaryColor} dimColor={summaryColor === undefined}>{summary}</Text>,
      )
    }

    // header: name, plan badge, email pushed to the right edge
    if (who !== null) {
      const name = who.name ?? who.kind
      const badge = who.plan ? ` ${who.plan.replace(/^Claude /, '')} ` : ''
      const leftLength = name.length + (badge ? badge.length + 2 : 0)
      const email = who.email ?? ''
      const gap = width - leftLength - email.length
      top.push(
        row(
          <Text bold>{name}</Text>,
          badge !== '' && '  ',
          badge !== '' && <Text inverse color="cyan">{badge}</Text>,
          email !== '' && gap >= 2 && <Text dimColor>{' '.repeat(gap)}{email}</Text>,
        ),
      )
    }

    // meters, two to a row: label · bar · % used · note (the time until the reset, or the tokens)
    const meters: { name: string; used: number; note: string }[] = []
    for (const limit of u?.limits ?? []) {
      // A window whose reset time has passed is unused again, whatever the last reading said.
      const hasReset = limit.resetsAt !== undefined && Date.parse(limit.resetsAt) <= now
      const reset = untilReset(limit.resetsAt, now)
      meters.push({
        name: limit.label ?? LIMIT_LABEL[limit.kind] ?? limit.kind,
        used: hasReset ? 0 : Math.min(100, Math.max(0, Math.round(limit.percentUsed))),
        note: hasReset ? 'reset' : reset === '' ? '' : `${reset}${limit.isCached ? '*' : ''}`,
      })
    }
    if (u?.percent !== undefined) {
      meters.push({ name: 'ctx', used: u.percent, note: `${formatTokens(u.tokens ?? 0)}/${formatTokens(u.window)}` })
    }
    // one empty row sets each section apart from the one above it
    const gap = row(' ')
    if (meters.length > 0) top.push(gap, section('USAGE', '% used'))
    // Each column is as wide as its longest label and note; the bars share what
    // is left. A pane too narrow for both keeps the notes, then the bars.
    const columns = Math.min(METER_COLUMNS, meters.length)
    const inColumn = (c: number) => meters.filter((_, i) => i % columns === c)
    const labelWidth = (c: number) => (c === 0 ? GUTTER : Math.max(...inColumn(c).map(m => m.name.length)) + 1)
    const noteWidth = (c: number) => Math.max(...inColumn(c).map(m => m.note.length))
    const fixed = (hasNotes: boolean) => {
      let sum = (columns - 1) * 2
      for (let c = 0; c < columns; c++) sum += labelWidth(c) + 4 + (hasNotes && noteWidth(c) > 0 ? 1 + noteWidth(c) : 0)

      return sum
    }
    const barFor = (hasNotes: boolean) => Math.min(BAR_MAX, Math.floor((width - fixed(hasNotes)) / Math.max(1, columns)) - 1)
    const hasNotes = fixed(true) <= width && (barFor(true) >= BAR_MIN || barFor(false) < BAR_MIN)
    const barWidth = barFor(hasNotes) >= BAR_MIN ? barFor(hasNotes) : 0
    for (let at = 0; at < meters.length; at += columns) {
      const cells = meters.slice(at, at + columns)
      const spans: (JSX.Element | string)[] = []
      cells.forEach((m, c) => {
        const { full, empty } = meterParts(m.used / 100, barWidth)
        const isLast = c === cells.length - 1
        const note = hasNotes && noteWidth(c) > 0 ? ' ' + (isLast ? m.note : m.note.padEnd(noteWidth(c))) : ''
        spans.push(
          <Text dimColor>{m.name.padEnd(labelWidth(c))}</Text>,
          <Text color={usedColor(m.used)}>{full}</Text>,
          <Text dimColor>{empty + (barWidth > 0 ? ' ' : '')}</Text>,
          <Text bold>{`${m.used}%`.padStart(4)}</Text>,
          <Text dimColor>{(isLast ? note.trimEnd() : note) + (isLast ? '' : '  ')}</Text>,
        )
      })
      top.push(row(...spans))
    }

    // info: one section for where the session runs and what it has loaded. The
    // folder rides on the rule; under it one row for git and one row of counts.
    // A row is a run of facts joined by dots: one that does not fit is left out, never cut in half.
    type Fact = { text: string; color?: string; isBold?: boolean; isDim?: boolean; lead?: string }
    const facts = (all: Fact[]) => {
      const spans: JSX.Element[] = []
      let used = 0
      for (const one of all) {
        const length = (one.lead?.length ?? 0) + one.text.length + (spans.length > 0 ? 3 : 0)
        if (used + length > width) break
        used += length
        if (spans.length > 0) spans.push(<Text dimColor>{' · '}</Text>)
        if (one.lead !== undefined) spans.push(<Text bold>{one.lead}</Text>)
        spans.push(<Text color={one.color} bold={one.isBold} dimColor={one.isDim}>{one.text}</Text>)
      }

      return row(...spans)
    }
    const infoRows: JSX.Element[] = []
    if (loaded !== null || info !== null) {
      let dir = ''
      if (loaded !== null) {
        const home = loaded.home
        const folder = home !== undefined && home !== '/' && (loaded.cwd === home || loaded.cwd.startsWith(home + '/')) ? '~' + loaded.cwd.slice(home.length) : loaded.cwd
        // A long path keeps its end, the part that tells one project from another.
        const room = Math.max(4, width - 7)
        dir = folder.length > room ? '…' + folder.slice(folder.length - room + 1) : folder
      }
      infoRows.push(gap, section('INFO', dir))
      if (info !== null) {
        if (!info.isRepo) {
          infoRows.push(facts([{ text: 'not a git repo', isDim: true }]))
        } else {
          const sync = `${info.ahead > 0 ? ` ↑${info.ahead}` : ''}${info.behind > 0 ? ` ↓${info.behind}` : ''}`
          // Counts by kind of change, not the file names: the row stays one line however many files changed.
          // Each kind leads with its mark, plain characters every terminal font has, and two spaces so the mark stands apart.
          const kinds: { icon: string; name: string; color: string; count: number }[] = [
            { icon: '±', name: 'modified', color: 'yellow', count: 0 },
            { icon: '+', name: 'added', color: 'green', count: 0 },
            { icon: '−', name: 'deleted', color: 'red', count: 0 },
            { icon: '→', name: 'renamed', color: 'cyan', count: 0 },
            { icon: '?', name: 'untracked', color: 'magenta', count: 0 },
            { icon: '!', name: 'conflict', color: 'red', count: 0 },
          ]
          for (const line of info.files) {
            const code = line.slice(0, 2)
            const at = code === '??' ? 4 : /U|AA|DD/.test(code) ? 5 : code.includes('R') ? 3 : code.includes('D') ? 2 : code.includes('A') ? 1 : 0
            kinds[at]!.count += 1
          }
          infoRows.push(
            facts([
              { text: `${GIT_BRANCH_ICON}  ${info.branch}${sync}`, isBold: true, color: sync !== '' ? 'yellow' : undefined },
              ...(info.files.length === 0
                ? [{ text: '✓ clean', color: 'green' }]
                : kinds.filter(kind => kind.count > 0).map(kind => ({ text: `${kind.icon}  ${kind.count} ${kind.name}`, color: kind.color }))),
            ]),
          )
        }
      }
      if (loaded !== null) {
        const count = (n: number | undefined, one: string, many = one + 's'): Fact[] =>
          n === undefined ? [] : [{ lead: n > 0 ? String(n) : undefined, text: n > 0 ? ` ${n === 1 ? one : many}` : `0 ${many}`, isDim: true }]
        // most telling first
        infoRows.push(
          facts([
            ...count(loaded.mcpServers, 'mcp', 'mcp'),
            ...count(loaded.skills, 'skill'),
            ...count(loaded.hooks, 'hook'),
            ...count(loaded.agents, 'agent'),
            ...count(loaded.mcpTools, 'tool'),
          ]),
        )
      }
    }

    const totals = `${list.length} call${list.length === 1 ? '' : 's'}${u?.usd !== undefined ? ` · ~$${u.usd.toFixed(2)}` : ''}`
    const rule = section('TOOLS', totals)

    // The sections above have a fixed height; the tool list at the bottom takes what is left.
    const callRoom = Math.max(1, rows - top.length - 1 - FLOW_ROWS - infoRows.length - 2)
    const shown = list.slice(-callRoom)

    // ── flow: a fixed diagram of the harness's stages; only the marks and counts change ──
    // Circles are stages, diamonds are hook points.
    // One trunk runs from the prompt down to the end of the turn; every link
    // takes the colour of the stage it leads to, so the path taken reads as one line.
    //   prompt ── ◇ UserPromptSubmit ── context
    //   └┬ model ←───────────────────────────┐
    //    ├─ think ── write ── tool use       │
    //    ├─ ◇ PreToolUse ── permit ── auto   │
    //    │  └─ tool ── ◇ PostToolUse ────────┤
    //    ├─ ◇ SubStart ── agent ── ◇ SubStop ┤
    //    ├─ ◇ PreCompact ── compact ─────────┘
    //    └─ ◇ Stop ── done
    // Hooks carry no count (the stage beside each one does), which keeps every row inside the rail.
    // Three colours, one meaning each: green is done, cyan is where the harness is
    // right now (drawn as a filled block, the only one in the diagram), red is failed.
    // Everything not reached yet is dim. Shape tells stage (circle) from hook (diamond).
    type Piece = { text: string; color?: string; isDim?: boolean; isBold?: boolean; isInverse?: boolean }
    const inGate = Object.values(flow.open).filter(at => at === 'gate').length
    const inTool = Object.values(flow.open).filter(at => at === 'tool').length
    const times = (count: number) => (count > 1 ? ` ×${count}` : '')
    const node = (name: string, isOn: boolean, count: number, isSeen = count > 0, isBad = false): Piece => {
      if (isOn) return { text: ` ${name}${times(count)} `, color: 'cyan', isBold: true, isInverse: true }
      if (isBad) return { text: `✗ ${name}${times(count)}`, color: 'red' }
      if (isSeen) return { text: `✓ ${name}${times(count)}`, color: 'green' }

      return { text: `○ ${name}`, isDim: true }
    }
    const hook = (name: string, count: number): Piece =>
      count > 0 ? { text: `◆ ${name}`, color: 'green' } : { text: `◇ ${name}`, isDim: true }
    const dim = (text: string): Piece => ({ text, isDim: true })
    // a link drawn in the colour of the stage it reaches
    const chain = (...stages: Piece[]): Piece[] =>
      stages.flatMap((stage, i) => (i === 0 ? [stage] : [{ text: ' ── ', color: stage.isInverse ? 'cyan' : stage.color, isDim: stage.isDim }, stage]))
    const isIdle = !turnInfo.isRunning
    const tool = node('tool', inTool > 0, flow.tool, flow.tool > 0, flow.failed > 0 && inTool === 0)
    const permit = node('permit', inGate > 0 && flow.judgeOn === 0, flow.gate, flow.gate > 0, flow.denied > 0 && inGate === 0)
    const lines: { pieces: Piece[]; rail: string; fill: string }[] = [
      {
        pieces: chain(node('prompt', false, 0, flow.hasPrompt), hook('UserPromptSubmit', flow.hooks.submit), node('context', false, 0, flow.hasContext)),
        rail: '',
        fill: ' ',
      },
      {
        pieces: [
          dim('└┬ '),
          node('model', flow.isModelOn, flow.model),
          // which model the main loop runs, in yellow so it stands out; kept short so the rail never moves
          ...(modelName !== '' ? [{ text: ` ${modelName.length > 18 ? modelName.slice(0, 17) + '…' : modelName}`, color: 'yellow', isBold: true }] : []),
          dim(' ←'),
        ],
        rail: '┐',
        fill: '─',
      },
      {
        pieces: [
          dim(' ├─ '),
          ...chain(
            node('think', flow.phase === 'think', 0, flow.phases.think),
            node('write', flow.phase === 'write', 0, flow.phases.write),
            node('tool use', flow.phase === 'call', 0, flow.phases.call),
          ),
        ],
        rail: '│',
        fill: ' ',
      },
      {
        pieces: [
          dim(' ├─ '),
          ...chain(
            hook('PreToolUse', flow.hooks.pre),
            flow.denied > 0 ? { ...permit, text: `${permit.text} !${flow.denied}` } : permit,
            node('auto', flow.judgeOn > 0, flow.judge),
          ),
        ],
        rail: '│',
        fill: ' ',
      },
      {
        pieces: [
          dim(' │  └─ '),
          ...chain(flow.failed > 0 ? { ...tool, text: `${tool.text} ✗${flow.failed}` } : tool, hook('PostToolUse', flow.hooks.post)),
          dim(' '),
        ],
        rail: '┤',
        fill: '─',
      },
      {
        pieces: [
          dim(' ├─ '),
          ...chain(hook('SubStart', flow.hooks.subStart), node('agent', flow.agentOn > 0, flow.agent), hook('SubStop', flow.hooks.subStop)),
          dim(' '),
        ],
        rail: '┤',
        fill: '─',
      },
      {
        pieces: [dim(' ├─ '), ...chain(hook('PreCompact', flow.hooks.preCompact), node('compact', flow.isCompactOn, flow.compact)), dim(' ')],
        rail: '┘',
        fill: '─',
      },
    ]
    const lengthOf = (pieces: Piece[]) => pieces.reduce((sum, piece) => sum + piece.text.length, 0)
    // The return rail sits in one fixed column, so nothing shifts as marks and counts change.
    const railAt = Math.min(width - 1, FLOW_RAIL)
    const paint = (piece: Piece) => (
      <Text color={piece.color} dimColor={piece.isDim} bold={piece.isBold} inverse={piece.isInverse}>{piece.text}</Text>
    )
    const flowRows = lines.map(line =>
      row(
        ...line.pieces.map(paint),
        line.rail !== '' && <Text dimColor>{line.fill.repeat(Math.max(0, railAt - lengthOf(line.pieces))) + line.rail}</Text>,
      ),
    )
    const doneNode = flow.done === null ? node('done', false, 0) : node('done', false, 1, true, !flow.done.isGood)
    flowRows.push(
      row(
        paint(dim(' └─ ')),
        ...chain(hook('Stop', flow.hooks.stop), doneNode).map(paint),
        flow.done !== null && <Text dimColor>{`  ${flow.done.reason} · ${(flow.done.ms / 1000).toFixed(1)}s`}</Text>,
      ),
    )
    // The rule says in words where the turn is, the same stage the filled block marks.
    const where = flow.isCompactOn
      ? 'compacting'
      : flow.agentOn > 0
        ? 'agent running'
        : inTool > 0
          ? 'tool running'
          : flow.judgeOn > 0
            ? 'auto check'
            : inGate > 0
              ? 'permit'
              : flow.isModelOn
                ? `model${flow.phase === null ? '' : ` ${flow.phase === 'call' ? 'tool use' : flow.phase}`}`
                : 'running'
    const state = isIdle ? (flow.done === null ? 'idle' : flow.done.isGood ? 'done' : 'failed') : where
    const stateColor = !isIdle ? 'cyan' : flow.done === null ? undefined : flow.done.isGood ? 'green' : 'red'
    const flowRule = section('FLOW', `turn ${turnInfo.n} · ${state}`, stateColor)

    const nameWidth = Math.min(10, Math.max(4, ...shown.map(call => call.tool.length)))
    const mark: Record<CallStatus, string> = { runs: '●', ok: '✓', error: '✗', denied: '!' }
    const markColor: Record<CallStatus, string | undefined> = { runs: 'yellow', ok: 'green', error: 'red', denied: 'red' }

    return (
      <Box flexDirection="column">
        {top}
        {gap}
        {flowRule}
        {flowRows}
        {infoRows}
        {gap}
        {rule}
        {shown.length === 0 && row(<Text dimColor>no tool calls yet</Text>)}
        {shown.map(call => {
          const tool = call.tool.length > nameWidth ? call.tool.slice(0, nameWidth - 1) + '…' : call.tool.padEnd(nameWidth)
          const time = call.ms === undefined ? '' : `${(call.ms / 1000).toFixed(1)}s`
          const detail = call.detail.startsWith('/') ? shortPath(call.detail) : call.detail
          const isBad = call.status === 'error' || call.status === 'denied'

          return row(
            <Text color={markColor[call.status]}>{mark[call.status]}</Text>,
            <Text color={isBad ? 'red' : undefined}>{` ${tool}`}</Text>,
            <Text dimColor>{` ${time.padStart(6)}  ${detail}`}</Text>,
          )
        })}
      </Box>
    )
  })

  // ── the band: one quiet row; every percentage is what is USED, as in the pane ──
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const u = await read($, usage)
    const tools = await read($, turnTools)

    const spans: (JSX.Element | string)[] = []
    const figure = (name: string, used: number) => {
      if (spans.length > 0) spans.push('  ')
      spans.push(`${name} `, <Text color={usedColor(used)}>{used}%</Text>)
    }
    const now = await $.clock.now()
    await read($, tick)
    for (const limit of u?.limits ?? []) {
      if (limit.label !== undefined) continue // a limit scoped to one model is the pane's to show
      const hasReset = limit.resetsAt !== undefined && Date.parse(limit.resetsAt) <= now
      figure(LIMIT_LABEL[limit.kind] ?? limit.kind, hasReset ? 0 : Math.min(100, Math.max(0, Math.round(limit.percentUsed))))
    }
    if (u?.percent !== undefined) figure('ctx', u.percent)
    const tail = [u?.usd !== undefined ? `~$${u.usd.toFixed(2)}` : '', `${tools} tool`].filter(Boolean).join(' · ')

    return (
      <Box>
        <Text dimColor wrap="truncate">
          {spans}
          {spans.length > 0 ? '  │  ' : ''}
          {tail}
        </Text>
      </Box>
    )
  })
}
