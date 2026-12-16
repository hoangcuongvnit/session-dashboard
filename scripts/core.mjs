import { createHash } from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MAX_CALLS = 200
export const GIT_TTL_MS = 5_000
export const USAGE_TTL_MS = 60_000
export const SETUP_TTL_MS = 30_000
export const WATCHER_TTL_MS = 15_000
export const GUTTER = 6

const DEFAULT_HOME_STATE_DIR = path.join(os.homedir(), '.gemini', 'session-dashboard')
const ACTIVE_DIR_POINTER = path.join(DEFAULT_HOME_STATE_DIR, 'active-dir')

export function emptyFlow() {
  return {
    hasSessionStart: false,
    hasPrompt: false,
    model: 0,
    isModelOn: false,
    phase: null,
    phases: { think: false, write: false, call: false },
    gate: 0,
    tool: 0,
    denied: 0,
    failed: 0,
    open: {},
    agent: 0,
    agentOn: 0,
    hooks: {
      sessionStart: 0,
      preInvocation: 0,
      preToolUse: 0,
      postToolUse: 0,
      postInvocation: 0,
      stop: 0,
    },
    done: null,
  }
}

export function emptySession(conversationId = 'default') {
  return {
    conversationId,
    cwd: '',
    workspacePaths: [],
    transcriptPath: '',
    artifactDirectoryPath: '',
    model: '',
    modelId: '',
    effort: '',
    account: null,
    turn: { n: 0, startedAt: 0, isRunning: false, lastUserInput: '' },
    flow: emptyFlow(),
    calls: [],
    cli: null,
    updatedAt: 0,
  }
}

// ───────────────────────── state dir & atomic I/O ─────────────────────────

function isUsablePath(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('${')
}

export function resolveStateDir(override) {
  if (isUsablePath(override)) return override
  if (isUsablePath(process.env.SESSION_DASHBOARD_STATE_DIR)) {
    return process.env.SESSION_DASHBOARD_STATE_DIR
  }
  if (isUsablePath(process.env.PLUGIN_DATA)) {
    return process.env.PLUGIN_DATA
  }
  try {
    const pointed = fs.readFileSync(ACTIVE_DIR_POINTER, 'utf8').trim()
    if (isUsablePath(pointed) && fs.existsSync(pointed)) return pointed
  } catch {
    // pointer absent or unreadable
  }
  const home = os.homedir()
  for (const candidate of [
    path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', 'session-dashboard'),
    path.join(home, '.gemini', 'antigravity', 'plugin_data', 'session-dashboard'),
  ]) {
    if (fs.existsSync(candidate)) return candidate
  }
  return DEFAULT_HOME_STATE_DIR
}

export function rememberActiveStateDir(stateDir) {
  if (!isUsablePath(stateDir)) return
  if (isUsablePath(process.env.SESSION_DASHBOARD_STATE_DIR)) return
  if (stateDir === DEFAULT_HOME_STATE_DIR) return
  try {
    fs.mkdirSync(DEFAULT_HOME_STATE_DIR, { recursive: true })
    const tmp = `${ACTIVE_DIR_POINTER}.tmp.${process.pid}`
    fs.writeFileSync(tmp, stateDir + '\n', 'utf8')
    fs.renameSync(tmp, ACTIVE_DIR_POINTER)
  } catch {
    // ignore in restricted sandboxes
  }
}

export function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // ignore cleanup failure
    }
    throw err
  }
}

export function sanitizeId(id) {
  if (typeof id !== 'string' || id.trim() === '') return 'default'
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

export function sessionFilePath(stateDir, conversationId) {
  return path.join(stateDir, 'sessions', `${sanitizeId(conversationId)}.json`)
}

export function cliStateFilePath(stateDir, conversationId) {
  return path.join(stateDir, 'sessions', `${sanitizeId(conversationId)}.cli.json`)
}

export function readCliState(stateDir, conversationId) {
  const raw = readJson(cliStateFilePath(stateDir, conversationId), null)
  return raw && typeof raw === 'object' ? raw : null
}

export function writeCliState(stateDir, conversationId, cliPayload, now = Date.now()) {
  if (!cliPayload || typeof cliPayload !== 'object') return null
  const id = String(conversationId || cliPayload.conversation_id || cliPayload.session_id || 'default')
  const prev = readCliState(stateDir, id)
  const modelRaw = cliPayload.model?.display_name || cliPayload.model?.id || ''
  const next = {
    conversationId: id,
    cwd: cliPayload.workspace?.current_dir || cliPayload.cwd || prev?.cwd || '',
    transcriptPath: cliPayload.transcript_path || prev?.transcriptPath || '',
    modelId: cliPayload.model?.id || prev?.modelId || '',
    model: modelRaw ? formatModelName(modelRaw) : prev?.model || '',
    effort: cliPayload.model?.effort || prev?.effort || '',
    account:
      cliPayload.email || cliPayload.plan_tier || prev?.account
        ? {
            ...(prev?.account ?? {}),
            email: cliPayload.email || prev?.account?.email,
            plan: cliPayload.plan_tier || prev?.account?.plan,
            product: cliPayload.product || prev?.account?.product || 'antigravity',
          }
        : null,
    cli: {
      agentState: cliPayload.agent_state || 'idle',
      cycleMode: cliPayload.cycle_mode || '',
      sandboxEnabled: Boolean(cliPayload.sandbox?.enabled),
      toolConfirmationPending: Boolean(cliPayload.tool_confirmation_pending),
      subagents: Array.isArray(cliPayload.subagents) ? cliPayload.subagents : [],
      artifactCount: Number(cliPayload.artifact_count) || 0,
      taskCount: Number(cliPayload.task_count) || 0,
      pendingInputCount: Number(cliPayload.pending_input_count) || 0,
      contextWindow: cliPayload.context_window || null,
      quota: cliPayload.quota || null,
      cost: cliPayload.cost || null,
      version: cliPayload.version || '',
      conversationTitle: cliPayload.conversation_title || '',
      updatedAt: now,
    },
    updatedAt: now,
  }
  writeJsonAtomic(cliStateFilePath(stateDir, id), next)
  if (id !== 'default') {
    const activePath = path.join(stateDir, 'active.json')
    const curActive = readJson(activePath, null)
    const activeChanged =
      !curActive ||
      curActive.conversationId !== id ||
      (next.cwd && curActive.cwd !== next.cwd) ||
      (next.transcriptPath && curActive.transcriptPath !== next.transcriptPath) ||
      now - (curActive.updatedAt || 0) >= 30_000
    if (activeChanged && (!curActive || curActive.conversationId === id || (curActive.updatedAt || 0) <= now)) {
      writeJsonAtomic(activePath, {
        conversationId: id,
        cwd: next.cwd || curActive?.cwd || '',
        transcriptPath: next.transcriptPath || curActive?.transcriptPath || '',
        updatedAt: now,
      })
    }
  }
  if (next.account && (next.account.email || next.account.plan)) {
    const accountPath = path.join(stateDir, 'account.json')
    const curAccount = readJson(accountPath, null)
    const accountChanged =
      !curAccount ||
      curAccount.email !== next.account.email ||
      curAccount.plan !== next.account.plan ||
      curAccount.product !== next.account.product
    if (accountChanged) {
      writeJsonAtomic(accountPath, {
        ...next.account,
        updatedAt: now,
      })
    }
  }
  return next
}

function mergeCliStateIntoSession(session, cliState) {
  if (!cliState || typeof cliState !== 'object') return session
  const next = { ...session }
  if (!next.cwd && cliState.cwd) next.cwd = cliState.cwd
  if (!next.transcriptPath && cliState.transcriptPath) next.transcriptPath = cliState.transcriptPath
  if (cliState.model && (!next.model || (cliState.updatedAt || 0) >= (next.updatedAt || 0))) {
    next.model = cliState.model
    if (cliState.modelId) next.modelId = cliState.modelId
  }
  if (cliState.effort) next.effort = cliState.effort
  if (cliState.account) {
    next.account = {
      ...(next.account ?? {}),
      ...cliState.account,
      email: cliState.account.email || next.account?.email,
      plan: cliState.account.plan || next.account?.plan,
    }
  }
  if (cliState.cli && (cliState.cli.updatedAt || 0) >= (next.cli?.updatedAt || 0)) {
    next.cli = cliState.cli
  }
  next.updatedAt = Math.max(next.updatedAt || 0, cliState.updatedAt || 0)
  return next
}

export function readSession(stateDir, conversationId) {
  const raw = readJson(sessionFilePath(stateDir, conversationId), null)
  const cliState = readCliState(stateDir, conversationId)
  if ((!raw || typeof raw !== 'object') && !cliState) return null
  const base = emptySession(conversationId)
  const session =
    raw && typeof raw === 'object'
      ? {
          ...base,
          ...raw,
          turn: { ...base.turn, ...(raw.turn ?? {}) },
          flow: {
            ...emptyFlow(),
            ...(raw.flow ?? {}),
            phases: { ...emptyFlow().phases, ...(raw.flow?.phases ?? {}) },
            hooks: { ...emptyFlow().hooks, ...(raw.flow?.hooks ?? {}) },
            open: { ...(raw.flow?.open ?? {}) },
          },
          calls: Array.isArray(raw.calls) ? raw.calls : [],
        }
      : base
  return mergeCliStateIntoSession(session, cliState)
}

export function writeSession(stateDir, session) {
  const id = session.conversationId || 'default'
  const next = { ...session, conversationId: id, updatedAt: session.updatedAt || Date.now() }
  writeJsonAtomic(sessionFilePath(stateDir, id), next)
  writeJsonAtomic(path.join(stateDir, 'active.json'), {
    conversationId: id,
    cwd: next.cwd || '',
    transcriptPath: next.transcriptPath || '',
    updatedAt: next.updatedAt,
  })
  if (next.account && (next.account.email || next.account.plan)) {
    writeJsonAtomic(path.join(stateDir, 'account.json'), {
      ...next.account,
      updatedAt: next.updatedAt,
    })
  }
  return next
}

export function listSessions(stateDir) {
  const dir = path.join(stateDir, 'sessions')
  let entries = []
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  const byId = new Map()
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const isCli = name.endsWith('.cli.json')
    const data = readJson(path.join(dir, name), null)
    if (!data || typeof data !== 'object' || !data.conversationId) continue
    const cid = data.conversationId
    const prev = byId.get(cid)
    if (isCli) {
      byId.set(cid, prev ? mergeCliStateIntoSession(prev, data) : mergeCliStateIntoSession(emptySession(cid), data))
    } else {
      byId.set(cid, prev ? mergeCliStateIntoSession(data, prev) : data)
    }
  }
  const sessions = [...byId.values()]
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return sessions
}

// ───────────────────────── watcher heartbeat registry ─────────────────────────

export function isProcessAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function watcherFilePath(stateDir, pid = process.pid) {
  return path.join(stateDir, 'watchers', `${pid}.json`)
}

export function registerWatcher(
  stateDir,
  { pid = process.pid, conversationId = '', cwd = '', docked = false, now = Date.now() } = {},
) {
  if (!stateDir) return
  try {
    writeJsonAtomic(watcherFilePath(stateDir, pid), {
      pid,
      conversationId: conversationId || '',
      cwd: cwd || '',
      docked: Boolean(docked),
      updatedAt: now,
    })
  } catch {
    // ignore watcher heartbeat failures
  }
}

export function unregisterWatcher(stateDir, pid = process.pid) {
  if (!stateDir) return
  try {
    fs.unlinkSync(watcherFilePath(stateDir, pid))
  } catch {
    // ignore missing file
  }
}

export function listActiveWatchers(stateDir, { now = Date.now(), checkPid = true } = {}) {
  if (!stateDir) return []
  const dir = path.join(stateDir, 'watchers')
  let entries = []
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  const active = []
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const full = path.join(dir, name)
    const data = readJson(full, null)
    const fresh = data && typeof data.updatedAt === 'number' && now - data.updatedAt <= WATCHER_TTL_MS
    const alive = data && (!checkPid || isProcessAlive(data.pid))
    if (fresh && alive) {
      active.push(data)
    } else {
      try {
        fs.unlinkSync(full)
      } catch {
        // ignore stale cleanup failure
      }
    }
  }
  return active
}

export function hasActiveWatcher(stateDir, { conversationId = '', cwd = '', now = Date.now(), checkPid = true } = {}) {
  const watchers = listActiveWatchers(stateDir, { now, checkPid })
  if (watchers.length === 0) return false
  return watchers.some(w => {
    if (w.conversationId && conversationId) return w.conversationId === conversationId
    if (w.cwd && cwd) return w.cwd === cwd
    return !w.conversationId
  })
}

export function resolveSession(stateDir, { conversationId, cwd } = {}) {
  if (conversationId) {
    const direct = readSession(stateDir, conversationId)
    if (direct) return direct
  }
  const active = readJson(path.join(stateDir, 'active.json'), null)
  if (active?.conversationId) {
    const found = readSession(stateDir, active.conversationId)
    if (found && (!cwd || !found.cwd || found.cwd === cwd)) return found
  }
  const all = listSessions(stateDir)
  if (cwd) {
    const matching = all.find(s => s.cwd === cwd)
    if (matching) return readSession(stateDir, matching.conversationId)
  }
  if (all.length > 0) {
    return readSession(stateDir, all[0].conversationId)
  }
  return null
}

// ───────────────────────── formatting helpers ─────────────────────────

const DETAIL_KEYS = [
  'CommandLine',
  'command',
  'Path',
  'TargetFile',
  'file_path',
  'filePath',
  'path',
  'DirectoryPath',
  'SearchPath',
  'Query',
  'query',
  'Pattern',
  'pattern',
  'Url',
  'url',
  'Role',
  'skill',
  'toolSummary',
  'Description',
  'description',
  'Prompt',
  'prompt',
]

export function unwrapString(value) {
  if (typeof value !== 'string') return ''
  let s = value
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') s = parsed
    } catch {
      // keep raw string
    }
  }
  return s.replace(/\s+/g, ' ').trim()
}

export function detailOf(args, toolName = '') {
  if (!args || typeof args !== 'object') return ''
  if (toolName === 'call_mcp_tool') {
    const server = unwrapString(args.ServerName ?? args.serverName ?? '')
    const tool = unwrapString(args.ToolName ?? args.toolName ?? '')
    if (server || tool) return [server, tool].filter(Boolean).join('/')
  }
  if (toolName === 'invoke_subagent') {
    const role = unwrapString(args.Role ?? args.role ?? '')
    const typeName = unwrapString(args.TypeName ?? args.typeName ?? '')
    if (role || typeName) return [role, typeName].filter(Boolean).join(' · ')
  }
  if (toolName === 'update_steps' && args.steps) {
    let steps = args.steps
    if (typeof steps === 'string') {
      try {
        steps = JSON.parse(steps)
      } catch {
        steps = null
      }
    }
    if (Array.isArray(steps)) {
      const active = steps.find(s => s?.status === 'in_progress') ?? steps[steps.length - 1]
      if (active?.title) return unwrapString(String(active.title))
    }
  }
  for (const key of DETAIL_KEYS) {
    const text = unwrapString(args[key])
    if (text.length > 0) return text
  }
  return ''
}

export function shortPath(filePath) {
  const parts = String(filePath).split('/')
  return parts.length > 3 ? '…/' + parts.slice(-2).join('/') : String(filePath)
}

export function tildePath(dirPath, home = os.homedir()) {
  if (!dirPath) return ''
  if (home && home !== '/' && (dirPath === home || dirPath.startsWith(home + '/'))) {
    return '~' + dirPath.slice(home.length)
  }
  return dirPath
}

export function formatTokens(n) {
  if (!Number.isFinite(n) || n < 0) return '0'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M'
  if (n >= 1_000) return Math.round(n / 1_000) + 'k'
  return String(Math.round(n))
}

export function meterParts(fraction, width) {
  const w = Math.max(0, width)
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * w)
  return { full: '━'.repeat(filled), empty: '─'.repeat(w - filled) }
}

export function usedColor(percentUsed) {
  return percentUsed < 50 ? 'green' : percentUsed < 80 ? 'yellow' : 'red'
}

export function untilReset(resetsAt, now = Date.now()) {
  if (!resetsAt) return ''
  const ms = typeof resetsAt === 'number' ? resetsAt - now : Date.parse(resetsAt) - now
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

const EFFORT_LABELS = {
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

export function formatModelName(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'auto') return trimmed
  if (trimmed.includes(' ')) return trimmed

  const lower = trimmed.toLowerCase()
  if (lower === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)'
  const orch = /^gemini-pro-orchestrator-([a-z0-9]+)$/.exec(lower)
  if (orch) {
    const tier = orch[1][0].toUpperCase() + orch[1].slice(1)
    return `Orchestrator (${tier})`
  }

  const claude = /^claude-([a-z]+)-(\d+)-(\d+)(?:-([a-z]+))?$/.exec(lower)
  if (claude) {
    const family = claude[1][0].toUpperCase() + claude[1].slice(1)
    const ver = `${claude[2]}.${claude[3]}`
    const eff = claude[4] ? ` (${EFFORT_LABELS[claude[4]] ?? claude[4]})` : ''
    return `Claude ${family} ${ver}${eff}`
  }

  const parts = trimmed.split('-')
  const last = parts[parts.length - 1]?.toLowerCase()
  let effort = ''
  if (parts.length > 2 && last && EFFORT_LABELS[last]) {
    effort = ` (${EFFORT_LABELS[last]})`
    parts.pop()
  }
  const title = parts
    .map(p => (/^\d+(\.\d+)?$/.test(p) ? p : p[0].toUpperCase() + p.slice(1)))
    .join(' ')
  return `${title}${effort}`
}

export function inferContextWindowSize(modelName = '') {
  const lower = String(modelName).toLowerCase()
  if (lower.includes('claude') || lower.includes('gpt')) return 200_000
  return 1_048_576
}

export function isThirdPartyModel(modelName = '') {
  const lower = String(modelName).toLowerCase()
  return lower.includes('claude') || lower.includes('gpt')
}

export function mapTerminationReason(reason) {
  const map = {
    NO_TOOL_CALL: { label: 'answered', isGood: true },
    INJECTED_RESPONSE: { label: 'answered', isGood: true },
    TERMINAL_STEP_TYPE: { label: 'completed', isGood: true },
    USER_CANCELED: { label: 'interrupted', isGood: false },
    ERROR: { label: 'error', isGood: false },
    MAX_INVOCATIONS: { label: 'max steps', isGood: false },
    MAX_FORCED_INVOCATIONS: { label: 'max retries', isGood: false },
    MAX_TOKEN_BUDGET_EXCEEDED: { label: 'token budget', isGood: false },
    TERMINAL_CUSTOM_HOOK: { label: 'hook stopped', isGood: false },
  }
  if (!reason) return { label: 'done', isGood: true }
  return map[reason] ?? { label: String(reason).toLowerCase().replace(/_/g, ' '), isGood: false }
}

// ───────────────────────── transcript parser ─────────────────────────

export function parseTranscript(transcriptPath) {
  if (!transcriptPath) return null
  let content = ''
  try {
    const stat = fs.statSync(transcriptPath)
    if (stat.size === 0) return null
    if (stat.size > 4 * 1024 * 1024) {
      const fd = fs.openSync(transcriptPath, 'r')
      try {
        const chunkSize = 2 * 1024 * 1024
        const buf = Buffer.alloc(chunkSize)
        fs.readSync(fd, buf, 0, chunkSize, stat.size - chunkSize)
        content = buf.toString('utf8')
        const firstNewline = content.indexOf('\n')
        if (firstNewline >= 0) content = content.slice(firstNewline + 1)
      } finally {
        fs.closeSync(fd)
      }
    } else {
      content = fs.readFileSync(transcriptPath, 'utf8')
    }
  } catch {
    return null
  }

  let turnCount = 0
  let model = ''
  let contextTokens = 0
  let lastOutputTokens = 0
  let totalInputTokens = 0
  let totalCacheReadTokens = 0
  let totalOutputTokens = 0
  let lastUserInput = ''
  let lastTurnPhases = { think: false, write: false, call: false }
  let lastTurnModelCalls = 0
  let lastTurnToolCalls = []
  let lastTurnSubagents = 0
  let lastTurnStartMs = 0

  for (const line of content.split('\n')) {
    if (!line || line[0] !== '{') continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      turnCount += 1
      lastTurnPhases = { think: false, write: false, call: false }
      lastTurnModelCalls = 0
      lastTurnToolCalls = []
      lastTurnSubagents = 0
      lastTurnStartMs = entry.created_at ? Date.parse(entry.created_at) || 0 : 0
      const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(String(entry.content ?? ''))
      lastUserInput = (match ? match[1] : String(entry.content ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120)
    } else if (entry.type === 'PLANNER_RESPONSE') {
      lastTurnModelCalls += 1
      if (typeof entry.model === 'string' && entry.model) model = entry.model
      const inp = Number(entry.input_tokens) || 0
      const cache = Number(entry.cache_read_tokens) || 0
      const out = Number(entry.output_tokens) || 0
      totalInputTokens += inp
      totalCacheReadTokens += cache
      totalOutputTokens += out
      if (inp + cache > 0) contextTokens = inp + cache
      lastOutputTokens = out
      if (typeof entry.thinking === 'string' && entry.thinking.length > 0) lastTurnPhases.think = true
      if (typeof entry.content === 'string' && entry.content.trim().length > 0) lastTurnPhases.write = true
      if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        lastTurnPhases.call = true
        for (let i = 0; i < entry.tool_calls.length; i++) {
          const tc = entry.tool_calls[i]
          const name = String(tc?.name || 'tool')
          if (name === 'invoke_subagent') lastTurnSubagents += 1
          lastTurnToolCalls.push({
            id: `tr-${entry.step_index ?? 0}-${i}`,
            tool: name,
            detail: detailOf(tc?.args, name),
            status: 'ok',
            startedAt: entry.created_at ? Date.parse(entry.created_at) || 0 : 0,
          })
        }
      }
    }
  }

  return {
    turnCount,
    model,
    contextTokens,
    lastOutputTokens,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    lastUserInput,
    lastTurnPhases,
    lastTurnModelCalls,
    lastTurnToolCalls: lastTurnToolCalls.slice(-MAX_CALLS),
    lastTurnSubagents,
    lastTurnStartMs,
  }
}

export function findLatestTranscript() {
  const home = os.homedir()
  const roots = [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
  ]
  let best = null
  for (const root of roots) {
    let dirs = []
    try {
      dirs = fs.readdirSync(root)
    } catch {
      continue
    }
    for (const id of dirs) {
      const candidate = path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const st = fs.statSync(candidate)
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { conversationId: id, transcriptPath: candidate, mtimeMs: st.mtimeMs }
        }
      } catch {
        // skip missing transcript
      }
    }
  }
  return best
}

// ───────────────────────── git collector ─────────────────────────

export function parseGit(stdout) {
  const lines = String(stdout)
    .split('\n')
    .filter(line => line.length > 0)
  const head = lines[0]?.startsWith('## ') ? lines.shift().slice(3) : ''
  const branch = head.split('...')[0]?.replace(/^No commits yet on /, '') || '?'
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0)
  const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0)
  return { isRepo: true, branch, ahead, behind, files: lines }
}

export function summarizeGitFiles(files = []) {
  const kinds = [
    { key: 'modified', icon: '±', name: 'modified', color: 'yellow', count: 0 },
    { key: 'added', icon: '+', name: 'added', color: 'green', count: 0 },
    { key: 'deleted', icon: '−', name: 'deleted', color: 'red', count: 0 },
    { key: 'renamed', icon: '→', name: 'renamed', color: 'cyan', count: 0 },
    { key: 'untracked', icon: '?', name: 'untracked', color: 'magenta', count: 0 },
    { key: 'conflict', icon: '!', name: 'conflict', color: 'red', count: 0 },
  ]
  for (const line of files) {
    const code = String(line).slice(0, 2)
    const idx =
      code === '??'
        ? 4
        : /U|AA|DD/.test(code)
          ? 5
          : code.includes('R')
            ? 3
            : code.includes('D')
              ? 2
              : code.includes('A')
                ? 1
                : 0
    kinds[idx].count += 1
  }
  return kinds
}

function hashKey(input) {
  return createHash('sha1').update(String(input)).digest('hex').slice(0, 12)
}

export function invalidateGitCache(cwd, stateDir) {
  if (!cwd || !stateDir) return
  const cachePath = path.join(stateDir, 'cache', `git-${hashKey(cwd)}.json`)
  try {
    fs.unlinkSync(cachePath)
  } catch {
    // ignore
  }
}

function resolveGitDir(startDir) {
  let dir = path.resolve(startDir)
  for (;;) {
    const dotGit = path.join(dir, '.git')
    try {
      const st = fs.statSync(dotGit)
      if (st.isDirectory()) return dotGit
      if (st.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8').trim()
        const match = /^gitdir:\s*(.+)$/i.exec(content)
        if (match) return path.resolve(dir, match[1].trim())
      }
    } catch {
      // not present at this level
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export function getGitHeadSignature(cwd) {
  if (!cwd) return ''
  const gitDir = resolveGitDir(cwd)
  if (!gitDir) return 'none'
  let head = ''
  let indexMtime = 0
  try {
    head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
  } catch {
    head = ''
  }
  try {
    indexMtime = Math.trunc(fs.statSync(path.join(gitDir, 'index')).mtimeMs)
  } catch {
    indexMtime = 0
  }
  return `${head}|${indexMtime}`
}

export function collectGitSync(cwd, stateDir, { force = false, now = Date.now() } = {}) {
  if (!cwd) return null
  const cachePath = stateDir ? path.join(stateDir, 'cache', `git-${hashKey(cwd)}.json`) : null
  const headSig = getGitHeadSignature(cwd)
  if (cachePath && !force) {
    const cached = readJson(cachePath, null)
    if (
      cached &&
      now - (cached.fetchedAt || 0) < GIT_TTL_MS &&
      cached.data &&
      (!cached.headSig || cached.headSig === headSig)
    ) {
      return cached.data
    }
  }
  let data
  if (headSig === 'none') {
    data = { isRepo: false, branch: '', ahead: 0, behind: 0, files: [] }
  } else {
    try {
      const stdout = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--branch'], {
        cwd,
        timeout: 2500,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      data = parseGit(stdout)
    } catch {
      data = { isRepo: false, branch: '', ahead: 0, behind: 0, files: [] }
    }
  }
  if (cachePath) {
    try {
      writeJsonAtomic(cachePath, { fetchedAt: now, headSig, data })
    } catch {
      // ignore cache write failure
    }
  }
  return data
}

export async function collectGitAsync(cwd, stateDir, { force = false, now = Date.now() } = {}) {
  if (!cwd) return null
  const cachePath = stateDir ? path.join(stateDir, 'cache', `git-${hashKey(cwd)}.json`) : null
  const headSig = getGitHeadSignature(cwd)
  if (cachePath && !force) {
    const cached = readJson(cachePath, null)
    if (
      cached &&
      now - (cached.fetchedAt || 0) < GIT_TTL_MS &&
      cached.data &&
      (!cached.headSig || cached.headSig === headSig)
    ) {
      return cached.data
    }
  }
  let data
  if (headSig === 'none') {
    data = { isRepo: false, branch: '', ahead: 0, behind: 0, files: [] }
  } else {
    try {
      const { stdout } = await execFileAsync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--branch'], {
        cwd,
        timeout: 2500,
        encoding: 'utf8',
      })
      data = parseGit(stdout)
    } catch {
      data = { isRepo: false, branch: '', ahead: 0, behind: 0, files: [] }
    }
  }
  if (cachePath) {
    try {
      writeJsonAtomic(cachePath, { fetchedAt: now, headSig, data })
    } catch {
      // ignore
    }
  }
  return data
}

// ───────────────────────── quota / usage collector ─────────────────────────

export function parseAgyUsageJson(payload, fetchedAt = Date.now()) {
  const groups = payload?.command?.data?.groups
  if (!Array.isArray(groups)) return { buckets: [], fetchedAt }
  const buckets = []
  for (const group of groups) {
    const groupName = String(group?.name ?? '')
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const rem = typeof bucket?.remaining_fraction === 'number' ? bucket.remaining_fraction : null
      if (rem === null) continue
      const percentUsed = Math.min(100, Math.max(0, Math.round((1 - rem) * 100)))
      buckets.push({
        id: String(bucket.id || `${groupName}-${bucket.window}`),
        group: groupName,
        window: String(bucket.window || ''),
        name: String(bucket.name || ''),
        percentUsed,
        remainingFraction: rem,
        resetsAt: typeof bucket.reset_time === 'string' && bucket.reset_time ? bucket.reset_time : undefined,
        description: typeof bucket.description === 'string' ? bucket.description : undefined,
        isCached: true,
      })
    }
  }
  return { buckets, fetchedAt }
}

export function readCachedUsage(stateDir) {
  if (!stateDir) return null
  return readJson(path.join(stateDir, 'cache', 'usage.json'), null)
}

export async function refreshUsageCacheAsync(stateDir, { force = false, now = Date.now() } = {}) {
  if (!stateDir) return null
  const cachePath = path.join(stateDir, 'cache', 'usage.json')
  const existing = readJson(cachePath, null)
  if (!force && existing && now - (existing.fetchedAt || 0) < USAGE_TTL_MS) {
    return existing
  }
  try {
    const { stdout } = await execFileAsync('agy', ['usage', '--json'], {
      timeout: 12_000,
      encoding: 'utf8',
    })
    const parsed = parseAgyUsageJson(JSON.parse(stdout), Date.now())
    if (parsed.buckets.length > 0) {
      writeJsonAtomic(cachePath, parsed)
      return parsed
    }
  } catch {
    // keep existing cache if agy usage fails or is unavailable
  }
  return existing
}

export function triggerBackgroundUsageRefresh(stateDir, scriptDir) {
  if (!stateDir || !scriptDir) return
  const existing = readCachedUsage(stateDir)
  if (existing && Date.now() - (existing.fetchedAt || 0) < USAGE_TTL_MS) return
  const lockPath = path.join(stateDir, 'cache', 'usage.lock')
  try {
    const st = fs.statSync(lockPath)
    if (Date.now() - st.mtimeMs < 20_000) return
  } catch {
    // no active lock
  }
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    fs.writeFileSync(lockPath, String(process.pid), 'utf8')
    const refreshScript = path.join(scriptDir, 'refresh-usage.mjs')
    if (!fs.existsSync(refreshScript)) return
    const child = spawn(process.execPath, [refreshScript, '--data-dir', stateDir], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
  } catch {
    // ignore background spawn failure
  }
}

export function hasLiveQuota(cliQuota) {
  if (!cliQuota || typeof cliQuota !== 'object') return false
  for (const entry of Object.values(cliQuota)) {
    if (entry && typeof entry === 'object' && !entry.disabled && typeof entry.remaining_fraction === 'number') {
      return true
    }
  }
  return false
}

export function normalizeQuotaLimits(cliQuota, cachedUsage, modelName = '') {
  const byId = new Map()
  for (const b of cachedUsage?.buckets ?? []) {
    byId.set(b.id, { ...b, isCached: true })
  }
  if (cliQuota && typeof cliQuota === 'object') {
    for (const [id, entry] of Object.entries(cliQuota)) {
      if (!entry || typeof entry !== 'object' || entry.disabled) continue
      if (typeof entry.remaining_fraction !== 'number') continue
      const existing = byId.get(id)
      byId.set(id, {
        id,
        group: existing?.group ?? (id.startsWith('3p') ? 'Claude and GPT models' : 'Gemini Models'),
        window: existing?.window ?? (id.includes('5h') ? '5h' : id.includes('week') ? 'weekly' : id),
        percentUsed: Math.min(100, Math.max(0, Math.round((1 - entry.remaining_fraction) * 100))),
        remainingFraction: entry.remaining_fraction,
        resetsAt:
          typeof entry.reset_time === 'string' && entry.reset_time
            ? entry.reset_time
            : existing?.resetsAt,
        isCached: false,
      })
    }
  }

  const thirdParty = isThirdPartyModel(modelName)
  const ordered = []
  const push = (id, label) => {
    const item = byId.get(id)
    if (!item) return
    ordered.push({ ...item, label })
    byId.delete(id)
  }

  if (thirdParty) {
    push('3p-5h', '5h')
    push('3p-weekly', '7d')
    push('gemini-5h', 'gem5h')
    push('gemini-weekly', 'gem7d')
  } else {
    push('gemini-5h', '5h')
    push('gemini-weekly', '7d')
    push('3p-5h', '3p5h')
    push('3p-weekly', '3p7d')
  }

  for (const rest of byId.values()) {
    ordered.push({
      ...rest,
      label: rest.id.replace(/[^a-z0-9]/gi, '').slice(0, GUTTER - 1) || 'lim',
    })
  }

  return ordered
}

// ───────────────────────── setup / customizations scanner ─────────────────────────

const FLAT_HOOK_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']
const GROUPED_HOOK_EVENTS = ['PreToolUse', 'PostToolUse']

export function countHooksConfig(doc) {
  let hooks = 0
  const events = new Set()
  if (!doc || typeof doc !== 'object') return { hooks: 0, hookEvents: [] }
  for (const spec of Object.values(doc)) {
    if (!spec || typeof spec !== 'object' || spec.enabled === false) continue
    for (const ev of FLAT_HOOK_EVENTS) {
      const list = spec[ev]
      if (Array.isArray(list) && list.length > 0) {
        hooks += list.length
        events.add(ev)
      }
    }
    for (const ev of GROUPED_HOOK_EVENTS) {
      const groups = spec[ev]
      if (!Array.isArray(groups)) continue
      for (const group of groups) {
        const inner = group?.hooks
        if (Array.isArray(inner) && inner.length > 0) {
          hooks += inner.length
          events.add(ev)
        }
      }
    }
  }
  return { hooks, hookEvents: [...events] }
}

function findRepoRoot(startDir) {
  let dir = path.resolve(startDir)
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return path.resolve(startDir)
    dir = parent
  }
}

function ancestorDirs(startDir) {
  const root = findRepoRoot(startDir)
  const dirs = []
  let dir = path.resolve(startDir)
  for (;;) {
    dirs.push(dir)
    if (dir === root) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dirs
}

function readDirSafe(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
}

function scanCustomRoot(rootDir, state, { namespace = '' } = {}) {
  // MCP servers
  const mcpDoc = readJson(path.join(rootDir, 'mcp_config.json'), null)
  if (mcpDoc?.mcpServers && typeof mcpDoc.mcpServers === 'object') {
    for (const [key, cfg] of Object.entries(mcpDoc.mcpServers)) {
      if (cfg && cfg.disabled === true) continue
      state.mcpServers.add(namespace ? `${namespace}_${key}` : key)
    }
  }
  // Hooks
  const hooksDoc = readJson(path.join(rootDir, 'hooks.json'), null)
  if (hooksDoc) {
    const counted = countHooksConfig(hooksDoc)
    state.hooks += counted.hooks
    for (const ev of counted.hookEvents) state.hookEvents.add(ev)
  }
  // Skills
  for (const entry of readDirSafe(path.join(rootDir, 'skills'))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const skillFile = path.join(rootDir, 'skills', entry.name, 'SKILL.md')
    if (fs.existsSync(skillFile)) {
      state.skills.add(fs.realpathSync.native ? safeRealpath(skillFile) : skillFile)
    }
  }
  // Agents
  for (const entry of readDirSafe(path.join(rootDir, 'agents'))) {
    const full = path.join(rootDir, 'agents', entry.name)
    if (entry.isFile() && entry.name.endsWith('.md')) {
      state.agents.add(safeRealpath(full))
    } else if (entry.isDirectory() && fs.existsSync(path.join(full, 'agent.md'))) {
      state.agents.add(safeRealpath(path.join(full, 'agent.md')))
    }
  }
  // Rules
  for (const entry of readDirSafe(path.join(rootDir, 'rules'))) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      state.rules.add(safeRealpath(path.join(rootDir, 'rules', entry.name)))
    }
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

export function collectSetupSync(cwd, stateDir, { force = false, now = Date.now(), home = os.homedir() } = {}) {
  const targetCwd = cwd || process.cwd()
  const cachePath = stateDir ? path.join(stateDir, 'cache', `setup-${hashKey(targetCwd)}.json`) : null
  if (cachePath && !force) {
    const cached = readJson(cachePath, null)
    if (cached && now - (cached.fetchedAt || 0) < SETUP_TTL_MS && cached.data) {
      return cached.data
    }
  }

  const acc = {
    mcpServers: new Set(),
    skills: new Set(),
    agents: new Set(),
    rules: new Set(),
    plugins: new Set(),
    hooks: 0,
    hookEvents: new Set(),
  }

  const globalConfigDir = path.join(home, '.gemini', 'config')
  const globalConfig = readJson(path.join(globalConfigDir, 'config.json'), {}) || {}
  const pluginPrefs = globalConfig.plugins && typeof globalConfig.plugins === 'object' ? globalConfig.plugins : {}

  // Global MCP configs in product dirs
  for (const mcpFile of [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    path.join(home, '.gemini', 'antigravity-ide', 'mcp_config.json'),
  ]) {
    const doc = readJson(mcpFile, null)
    if (doc?.mcpServers && typeof doc.mcpServers === 'object') {
      for (const [key, cfg] of Object.entries(doc.mcpServers)) {
        if (cfg && cfg.disabled === true) continue
        acc.mcpServers.add(key)
      }
    }
  }

  const customRoots = []
  for (const dir of ancestorDirs(targetCwd)) {
    for (const ruleFile of ['AGENTS.md', 'GEMINI.md']) {
      const candidate = path.join(dir, ruleFile)
      if (fs.existsSync(candidate)) acc.rules.add(safeRealpath(candidate))
    }
    for (const dot of ['.agents', '.agent', '_agents', '_agent']) {
      const candidate = path.join(dir, dot)
      if (fs.existsSync(candidate)) customRoots.push(candidate)
    }
  }
  if (fs.existsSync(globalConfigDir)) customRoots.push(globalConfigDir)

  const seenRoots = new Set()
  for (const rootDir of customRoots) {
    const realRoot = safeRealpath(rootDir)
    if (seenRoots.has(realRoot)) continue
    seenRoots.add(realRoot)
    scanCustomRoot(rootDir, acc)

    // Installed/workspace plugins
    for (const entry of readDirSafe(path.join(rootDir, 'plugins'))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const pluginDir = path.join(rootDir, 'plugins', entry.name)
      const manifest =
        readJson(path.join(pluginDir, '.antigravity-plugin', 'plugin.json'), null) ??
        readJson(path.join(pluginDir, 'plugin.json'), null) ??
        readJson(path.join(pluginDir, '.gemini-plugin', 'plugin.json'), null)
      if (!manifest) continue
      const pref = pluginPrefs[entry.name]
      const isEnabled = typeof pref?.enabled === 'boolean' ? pref.enabled : manifest.disabled !== true
      if (!isEnabled) continue
      const pluginKey = manifest.name || entry.name
      if (acc.plugins.has(pluginKey)) continue
      acc.plugins.add(pluginKey)
      scanCustomRoot(pluginDir, acc, { namespace: pluginKey })
    }
  }

  const data = {
    cwd: targetCwd,
    home,
    mcpServers: acc.mcpServers.size,
    skills: acc.skills.size,
    hooks: acc.hooks,
    hookEvents: [...acc.hookEvents],
    agents: acc.agents.size,
    rules: acc.rules.size,
    plugins: acc.plugins.size,
  }

  if (cachePath) {
    try {
      writeJsonAtomic(cachePath, { fetchedAt: now, data })
    } catch {
      // ignore
    }
  }
  return data
}

// ───────────────────────── unified snapshot builder ─────────────────────────

export function mergeCliPayloadIntoSession(session, cliPayload, now = Date.now()) {
  if (!cliPayload || typeof cliPayload !== 'object') return session
  const next = { ...session }
  if (cliPayload.conversation_id) next.conversationId = cliPayload.conversation_id
  if (cliPayload.workspace?.current_dir || cliPayload.cwd) {
    next.cwd = cliPayload.workspace?.current_dir || cliPayload.cwd
  }
  if (cliPayload.transcript_path) next.transcriptPath = cliPayload.transcript_path
  if (cliPayload.model?.display_name || cliPayload.model?.id) {
    next.modelId = cliPayload.model.id || next.modelId
    next.model = formatModelName(cliPayload.model.display_name || cliPayload.model.id)
    if (cliPayload.model.effort) next.effort = cliPayload.model.effort
  }
  if (cliPayload.email || cliPayload.plan_tier) {
    next.account = {
      ...(next.account ?? {}),
      email: cliPayload.email || next.account?.email,
      plan: cliPayload.plan_tier || next.account?.plan,
      product: cliPayload.product || next.account?.product || 'antigravity',
    }
  }
  next.cli = {
    agentState: cliPayload.agent_state || 'idle',
    cycleMode: cliPayload.cycle_mode || '',
    sandboxEnabled: Boolean(cliPayload.sandbox?.enabled),
    toolConfirmationPending: Boolean(cliPayload.tool_confirmation_pending),
    subagents: Array.isArray(cliPayload.subagents) ? cliPayload.subagents : [],
    artifactCount: Number(cliPayload.artifact_count) || 0,
    taskCount: Number(cliPayload.task_count) || 0,
    pendingInputCount: Number(cliPayload.pending_input_count) || 0,
    contextWindow: cliPayload.context_window || null,
    quota: cliPayload.quota || null,
    cost: cliPayload.cost || null,
    version: cliPayload.version || '',
    conversationTitle: cliPayload.conversation_title || '',
    updatedAt: now,
  }
  next.updatedAt = now
  return next
}

export function buildDashboardSnapshot({
  stateDir,
  conversationId,
  cwd,
  cliPayload = null,
  now = Date.now(),
  git: providedGit = undefined,
  setup: providedSetup = undefined,
  cachedUsage: providedUsage = undefined,
  allowDiscovery = true,
  includeFlow = false,
  includeSetup = false,
  includeSessions = true,
} = {}) {
  const dir = resolveStateDir(stateDir)
  let session = null
  if (includeFlow || !cliPayload) {
    session = resolveSession(dir, {
      conversationId: conversationId || cliPayload?.conversation_id,
      cwd: cwd || cliPayload?.workspace?.current_dir || cliPayload?.cwd,
    })
  } else {
    const cid = conversationId || cliPayload?.conversation_id || cliPayload?.session_id
    if (cid) {
      const cliOnly = readCliState(dir, cid)
      if (cliOnly) session = mergeCliStateIntoSession(emptySession(cid), cliOnly)
    }
  }

  if (!session) {
    session = emptySession(conversationId || cliPayload?.conversation_id || 'default')
    if (cwd) session.cwd = cwd
    if (allowDiscovery && !cliPayload?.transcript_path) {
      const latest = findLatestTranscript()
      if (latest) {
        session.conversationId = latest.conversationId
        session.transcriptPath = latest.transcriptPath
      }
    }
  }

  if (cliPayload) {
    session = mergeCliPayloadIntoSession(session, cliPayload, now)
  }

  const cliCtx = session.cli?.contextWindow
  const hasCliCtx = Boolean(cliCtx && typeof cliCtx.used_percentage === 'number' && (cliCtx.context_window_size || 0) > 0)
  const hasModel = Boolean(session.model || session.modelId)
  const needsTranscript = Boolean(session.transcriptPath) && (includeFlow || !hasCliCtx || !hasModel)
  const transcript = needsTranscript ? parseTranscript(session.transcriptPath) : null

  const effectiveCwd = session.cwd || cwd || process.cwd()
  const needsSavedAccount = !session.account?.email || !session.account?.plan
  const savedAccount = needsSavedAccount ? readJson(path.join(dir, 'account.json'), null) : null

  // Account
  const account = {
    product: session.account?.product || savedAccount?.product || 'antigravity',
    name: session.account?.name || 'Antigravity',
    email: session.account?.email || savedAccount?.email || undefined,
    plan: session.account?.plan || savedAccount?.plan || undefined,
    mode: session.cli?.cycleMode || undefined,
    sandbox: Boolean(session.cli?.sandboxEnabled),
  }

  // Model
  const rawModel = session.model || transcript?.model || session.modelId || ''
  const modelName = formatModelName(rawModel)

  // Quota & Context usage
  const cachedUsage = providedUsage !== undefined ? providedUsage : readCachedUsage(dir)
  const limits = normalizeQuotaLimits(session.cli?.quota, cachedUsage, modelName)

  let contextPercent
  let contextTokens
  let contextWindowSize
  if (hasCliCtx) {
    contextWindowSize = cliCtx.context_window_size
    const current = cliCtx.current_usage
    const curTokens = current
      ? (Number(current.input_tokens) || 0) +
        (Number(current.cache_read_input_tokens) || 0) +
        (Number(current.cache_creation_input_tokens) || 0)
      : 0
    contextTokens = curTokens > 0 ? curTokens : Math.round((cliCtx.used_percentage / 100) * contextWindowSize)
    contextPercent = Math.min(100, Math.max(0, Math.round(cliCtx.used_percentage)))
  } else if (transcript && transcript.contextTokens > 0) {
    contextWindowSize = inferContextWindowSize(modelName)
    contextTokens = transcript.contextTokens
    contextPercent = Math.min(100, Math.max(0, Math.round((contextTokens / contextWindowSize) * 100)))
  }

  const usage = {
    percent: contextPercent,
    tokens: contextTokens,
    window: contextWindowSize,
    usd: typeof session.cli?.cost?.total_usd === 'number' ? session.cli.cost.total_usd : undefined,
    totalInputTokens: cliCtx?.total_input_tokens ?? transcript?.totalInputTokens,
    totalOutputTokens: cliCtx?.total_output_tokens ?? transcript?.totalOutputTokens,
    limits,
    usageFetchedAt: cachedUsage?.fetchedAt || 0,
  }

  // Lightweight state (flow details only populated when explicitly requested)
  const cliState = session.cli?.agentState || ''
  const flow = includeFlow
    ? {
        ...emptyFlow(),
        ...session.flow,
        phases: {
          think: Boolean(session.flow?.phases?.think || transcript?.lastTurnPhases?.think),
          write: Boolean(session.flow?.phases?.write || transcript?.lastTurnPhases?.write),
          call: Boolean(session.flow?.phases?.call || transcript?.lastTurnPhases?.call),
        },
        hooks: { ...emptyFlow().hooks, ...(session.flow?.hooks ?? {}) },
        open: { ...(session.flow?.open ?? {}) },
      }
    : emptyFlow()

  if (includeFlow && transcript) {
    if (flow.model === 0 && transcript.lastTurnModelCalls > 0) {
      flow.model = transcript.lastTurnModelCalls
      flow.hasPrompt = true
    }
    if (flow.agent === 0 && transcript.lastTurnSubagents > 0) {
      flow.agent = transcript.lastTurnSubagents
    }
  }

  const cliSubagents = session.cli?.subagents ?? []
  const cliRunningSubagents = cliSubagents.filter(s => s.status === 'running').length
  if (includeFlow) {
    if (cliSubagents.length > flow.agent) flow.agent = cliSubagents.length
    if (cliRunningSubagents > flow.agentOn) flow.agentOn = cliRunningSubagents
  }

  const isPermitActive = Boolean(session.cli?.toolConfirmationPending || cliState === 'reviewing')
  const isModelWorking = Boolean(flow.isModelOn || cliState === 'working')
  const isToolWorking = Object.keys(flow.open).length > 0 || cliState === 'tool_use'
  const isTurnRunning = Boolean(
    (includeFlow && session.turn?.isRunning) || isModelWorking || isToolWorking || isPermitActive || flow.agentOn > 0,
  )

  const turn = {
    n: includeFlow ? Math.max(session.turn?.n || 0, transcript?.turnCount || 0) : 0,
    startedAt: includeFlow ? session.turn?.startedAt || transcript?.lastTurnStartMs || 0 : 0,
    isRunning: isTurnRunning,
    lastUserInput: includeFlow ? session.turn?.lastUserInput || transcript?.lastUserInput || '' : '',
    agentState: cliState || (isTurnRunning ? 'working' : 'idle'),
    permitActive: isPermitActive,
    autoActive: session.cli?.cycleMode === 'auto',
    sandboxActive: Boolean(session.cli?.sandboxEnabled),
    taskCount: session.cli?.taskCount || 0,
    artifactCount: session.cli?.artifactCount || 0,
    pendingInputCount: session.cli?.pendingInputCount || 0,
  }

  const calls = includeFlow
    ? session.calls && session.calls.length > 0
      ? session.calls
      : transcript?.lastTurnToolCalls?.length
        ? transcript.lastTurnToolCalls
        : []
    : []

  if (includeFlow && flow.tool === 0 && calls.length > 0) {
    flow.tool = calls.length
    flow.gate = Math.max(flow.gate, calls.length)
  }

  const git = providedGit !== undefined ? providedGit : collectGitSync(effectiveCwd, dir, { now })
  const setup =
    providedSetup !== undefined
      ? providedSetup
      : includeSetup
        ? collectSetupSync(effectiveCwd, dir, { now })
        : { cwd: effectiveCwd, home: os.homedir() }

  const sessions = includeSessions
    ? listSessions(dir).map(s => ({
        conversationId: s.conversationId,
        cwd: s.cwd,
        model: formatModelName(s.model || s.modelId || ''),
        turnCount: s.turn?.n || 0,
        isRunning: Boolean(s.turn?.isRunning),
        updatedAt: s.updatedAt || 0,
      }))
    : []

  return {
    now,
    conversationId: session.conversationId,
    conversationTitle: session.cli?.conversationTitle || '',
    cwd: effectiveCwd,
    account,
    model: modelName,
    usage,
    flow,
    turn,
    git,
    setup,
    calls,
    sessions,
  }
}
