import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'session-dashboard',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const NOW = Date.parse('2026-11-28T10:00:00Z')

const LOGIN = JSON.stringify({
  cachedUsageUtilization: {
    utilization: {
      five_hour: { utilization: 40, resets_at: '2026-11-28T12:15:00Z' },
      seven_day: { utilization: 10, resets_at: '2026-12-01T10:00:00Z' },
      limits: [
        { kind: 'weekly_scoped', percent: 43, resets_at: '2026-12-01T10:00:00Z', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
      ],
    },
  },
})

/** Stands in for the engine: every call the mod makes on `$`. */
function engine(on: On, rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]) {
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? '/cfg' : '/home/u' }))
  on('fs.read', () => ({ value: LOGIN }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: 340000, window: 1000000, percent: 34 }, rateLimits, cost: { usd: 0.42 } },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  let now = NOW
  on('clock.now', () => ({ value: (now += 1) }))
  on('clock.every', () => ({ value: undefined }))
}

async function bandText($: Parameters<TestBody>[0]): Promise<string | undefined> {
  const ui = await $.ui.mount(BAND)
  const text = (await ui.find({ type: 'Text', text: /tool/ }))?.text
  await ui.unmount()

  return text
}

test('the band is one short row of what is used', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 24 }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/a/b/c.ts' })

  expect(await bandText($)).toBe('5h 24%  ctx 34%  │  ~$0.42 · 1 tool')
})

test('before a live reading the band falls back to the cached limits', async ($, on) => {
  engine(on, [])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(await bandText($)).toBe('5h 40%  7d 10%  ctx 34%  │  ~$0.42 · 0 tool')
})

test('a window whose reset time has passed shows as unused again', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 90, resetsAt: '2026-11-28T09:00:00Z' }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(await bandText($)).toBe('5h 0%  ctx 34%  │  ~$0.42 · 0 tool')
})

test('a new prompt counts tool calls from zero again', async ($, on) => {
  engine(on, [{ kind: 'five_hour', percentUsed: 24 }])

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({ tool: 'Bash', command: 'pwd' })
  expect(await bandText($)).toMatch(/· 2 tool$/)

  await $.prompt.submit({ text: 'next', wait: false, origin: { kind: 'composer' } })
  expect(await bandText($)).toMatch(/· 0 tool$/)
})

test('no pane is opened and no /dash command is registered', async ($, on) => {
  engine(on, [])
  let opened = 0
  let commands = 0
  on('ui.open', () => ((opened += 1), { value: { isPlaced: true } }))
  on('command.register', () => ((commands += 1), { value: { command: 'x' } }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(opened).toBe(0)
  expect(commands).toBe(0)
})
