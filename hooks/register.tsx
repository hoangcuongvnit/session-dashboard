import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit, Usage } from '../types'

/** The login record holds the usage figures Claude Code caches for the account. */
const RECORD_EVERY_MS = 30_000
/** A safety net under `session.measure`, which reports each change as it happens. */
const USAGE_EVERY_MS = 15_000
/** Redraws the band so a window whose reset time passes drops back to 0%. */
const TICK_EVERY_MS = 30_000

// Bump a shape tag when that value's fields change: old stored values are dropped.
const usage = atom({ plugin: 'session-dashboard', key: 'usage' } as const, null, { shape: 'usage-2' })
const turnTools = atom({ plugin: 'session-dashboard', key: 'turnTools' } as const, 0)
const tick = atom({ plugin: 'session-dashboard', key: 'tick' } as const, 0)

const LIMIT_LABEL: Record<string, string> = {
  five_hour: '5h',
  seven_day: '7d',
  spend_limit: '$',
}

/** Colour by how much is used: little green, getting high yellow, nearly out red. */
function usedColor(percentUsed: number): string {
  return percentUsed < 50 ? 'green' : percentUsed < 80 ? 'yellow' : 'red'
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

// ───────────────────────── usage ─────────────────────────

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

/** Five-hour / seven-day figures Claude Code cached in the login record, and when it fetched them. */
function cachedLimits(record: Record<string, unknown> | undefined): { limits: Limit[]; fetchedAt: number } {
  const cache = record?.cachedUsageUtilization as { fetchedAtMs?: unknown; utilization?: Record<string, unknown> } | undefined
  const limits: Limit[] = []
  for (const kind of ['five_hour', 'seven_day']) {
    const window = cache?.utilization?.[kind] as { utilization?: unknown; resets_at?: unknown } | null | undefined
    if (window && typeof window.utilization === 'number') {
      limits.push({ kind, percentUsed: window.utilization, resetsAt: asString(window.resets_at), isCached: true })
    }
  }

  return { limits, fetchedAt: typeof cache?.fetchedAtMs === 'number' ? cache.fetchedAtMs : 0 }
}

let lastRecord: Record<string, unknown> | undefined

async function refreshRecord($: EngineInterface): Promise<void> {
  try {
    lastRecord = await readLoginRecord($)
  } catch {
    // keep the last record: the env or the file can be refused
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
 * Stores the figures the band draws. The limits come from whichever reading is
 * newer: this session's last API response, or the figures Claude Code fetched
 * for the account and cached (which also count other sessions).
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
    limits,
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

// ───────────────────────── hooks ─────────────────────────

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    void refreshRecord($)
    $.clock.every(RECORD_EVERY_MS, () => void refreshRecord($))
    $.clock.every(USAGE_EVERY_MS, () => void refreshUsage($))
    $.clock.every(TICK_EVERY_MS, () => void update($, tick, n => n + 1))

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // A new turn counts its tool calls from zero, and starts from fresh figures.
    await update($, turnTools, () => 0)
    void refreshRecord($)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    await update($, turnTools, n => n + 1)
    const ran = await next(e)
    void refreshUsage($)

    return ran
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    // A response just arrived: this session's reading is as fresh as it gets.
    void refreshUsage($, true)

    return next(e)
  })

  // The engine raises this whenever the context fill, a limit or the cost moves.
  on('session.measure', async ($, e, next) => {
    void applyUsage($, e, e.changed.includes('rateLimits')).catch(() => undefined)

    return next(e)
  })

  // ── the band: one quiet row above the prompt; every percentage is what is USED ──
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const u = await read($, usage)
    const tools = await read($, turnTools)
    await read($, tick) // redraw on the tick, so a passed reset shows as 0%

    const spans: (JSX.Element | string)[] = []
    const figure = (name: string, used: number) => {
      if (spans.length > 0) spans.push('  ')
      spans.push(`${name} `, <Text color={usedColor(used)}>{used}%</Text>)
    }
    const now = await $.clock.now()
    for (const limit of u?.limits ?? []) {
      // A window whose reset time has passed is unused again, whatever the last reading said.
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
