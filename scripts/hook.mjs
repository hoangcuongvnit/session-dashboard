#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  MAX_CALLS,
  detailOf,
  emptyFlow,
  emptySession,
  formatModelName,
  invalidateGitCache,
  mapTerminationReason,
  parseTranscript,
  readSession,
  rememberActiveStateDir,
  resolveStateDir,
  triggerBackgroundUsageRefresh,
  writeSession,
} from './core.mjs'
import { openTmuxDashboardPane } from './dock.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

const GIT_MUTATING_TOOLS = new Set([
  'run_command',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'Bash',
  'Edit',
  'Write',
  'NotebookEdit',
])

function withoutKey(obj, key) {
  const next = { ...obj }
  delete next[key]
  return next
}

export function handleHookEvent(payload, { stateDir, now = Date.now(), triggerRefresh = false } = {}) {
  const event = String(payload?.hookEventName || '')
  const dir = resolveStateDir(stateDir)
  rememberActiveStateDir(dir)

  const conversationId = String(payload?.conversationId || 'default')
  const session = readSession(dir, conversationId) ?? emptySession(conversationId)

  if (typeof payload?.cwd === 'string' && payload.cwd) {
    session.cwd = payload.cwd
  } else if (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) {
    session.cwd = payload.workspacePaths[0]
  }
  if (Array.isArray(payload?.workspacePaths) && payload.workspacePaths.length > 0) {
    session.workspacePaths = payload.workspacePaths
  }
  if (typeof payload?.transcriptPath === 'string' && payload.transcriptPath) {
    session.transcriptPath = payload.transcriptPath
  }
  if (typeof payload?.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath) {
    session.artifactDirectoryPath = payload.artifactDirectoryPath
  }
  if (typeof payload?.modelName === 'string' && payload.modelName && payload.modelName !== 'auto') {
    session.modelId = payload.modelName
    session.model = formatModelName(payload.modelName)
  } else if (typeof payload?.modelName === 'string' && payload.modelName && !session.model) {
    session.modelId = payload.modelName
    session.model = formatModelName(payload.modelName)
  }
  if (typeof payload?.lastUserInput === 'string' && payload.lastUserInput) {
    session.turn.lastUserInput = payload.lastUserInput.replace(/\s+/g, ' ').trim().slice(0, 120)
  }

  const flow = session.flow

  switch (event) {
    case 'SessionStart': {
      flow.hasSessionStart = true
      flow.hooks.sessionStart += 1
      if (triggerRefresh) {
        triggerBackgroundUsageRefresh(dir, SCRIPT_DIR)
        try {
          openTmuxDashboardPane({
            scriptDir: SCRIPT_DIR,
            stateDir: dir,
            conversationId,
            cwd: session.cwd,
          })
        } catch {
          // auto-dock is best-effort and must never fail SessionStart
        }
      }
      break
    }

    case 'PreInvocation': {
      const invocationNum = Number(payload?.invocationNum ?? 0)
      if (invocationNum === 0) {
        const prevSessionStart = flow.hasSessionStart
        const prevStartHooks = flow.hooks.sessionStart
        session.turn = {
          n: (session.turn?.n || 0) + 1,
          startedAt: now,
          isRunning: true,
          lastUserInput: session.turn?.lastUserInput || '',
        }
        session.calls = []
        session.flow = {
          ...emptyFlow(),
          hasSessionStart: prevSessionStart,
          hasPrompt: true,
          model: 1,
          isModelOn: true,
          hooks: {
            ...emptyFlow().hooks,
            sessionStart: prevStartHooks,
            preInvocation: 1,
          },
        }
        if (triggerRefresh) triggerBackgroundUsageRefresh(dir, SCRIPT_DIR)
      } else {
        session.turn.isRunning = true
        if (!session.turn.startedAt) session.turn.startedAt = now
        if (!session.turn.n) session.turn.n = 1
        flow.hasPrompt = true
        flow.model += 1
        flow.isModelOn = true
        flow.phase = null
        flow.done = null
        flow.hooks.preInvocation += 1
      }
      break
    }

    case 'PreToolUse': {
      const toolCall = payload?.toolCall ?? {}
      const toolName = String(toolCall.name || 'tool')
      const callId = String(toolCall.id || `step-${payload?.stepIdx ?? Date.now()}-${session.calls.length}`)
      const detail = detailOf(toolCall.args, toolName)

      session.turn.isRunning = true
      if (!session.turn.n) {
        session.turn.n = 1
        session.turn.startedAt = now
      }
      session.calls = [
        ...session.calls,
        { id: callId, tool: toolName, detail, status: 'runs', startedAt: now },
      ].slice(-MAX_CALLS)

      flow.hasPrompt = true
      flow.isModelOn = false
      flow.phase = 'call'
      flow.phases.call = true
      flow.gate += 1
      flow.tool += 1
      flow.open = { ...flow.open, [callId]: 'tool' }
      flow.hooks.preToolUse += 1
      if (toolName === 'invoke_subagent') {
        flow.agent += 1
        flow.agentOn += 1
      }
      break
    }

    case 'PostToolUse': {
      const toolCall = payload?.toolCall ?? {}
      const toolName = String(toolCall.name || 'tool')
      const callId = String(toolCall.id || '')
      const hasError = typeof payload?.error === 'string' && payload.error.length > 0
      const status = hasError ? 'error' : 'ok'

      let matchedId = callId
      let updated = false
      session.calls = session.calls.map(call => {
        if (!updated && callId && call.id === callId) {
          updated = true
          return { ...call, status, ms: Math.max(0, now - (call.startedAt || now)) }
        }
        return call
      })
      if (!updated) {
        for (let i = session.calls.length - 1; i >= 0; i--) {
          const c = session.calls[i]
          if (c.status === 'runs' && c.tool === toolName) {
            matchedId = c.id
            session.calls[i] = { ...c, status, ms: Math.max(0, now - (c.startedAt || now)) }
            updated = true
            break
          }
        }
      }

      if (matchedId) flow.open = withoutKey(flow.open, matchedId)
      if (hasError) flow.failed += 1
      flow.hooks.postToolUse += 1
      if (toolName === 'invoke_subagent') {
        flow.agentOn = Math.max(0, flow.agentOn - 1)
      }
      if (GIT_MUTATING_TOOLS.has(toolName) && session.cwd) {
        invalidateGitCache(session.cwd, dir)
      }
      break
    }

    case 'PostInvocation': {
      flow.isModelOn = false
      flow.phase = null
      flow.hooks.postInvocation += 1
      if (session.transcriptPath) {
        const tr = parseTranscript(session.transcriptPath)
        if (tr) {
          if (tr.model) {
            session.modelId = tr.model
            session.model = formatModelName(tr.model)
          }
          flow.phases.think = flow.phases.think || tr.lastTurnPhases.think
          flow.phases.write = flow.phases.write || tr.lastTurnPhases.write
          flow.phases.call = flow.phases.call || tr.lastTurnPhases.call
        }
      }
      break
    }

    case 'Stop': {
      const mapped = mapTerminationReason(payload?.terminationReason)
      const hasError = typeof payload?.error === 'string' && payload.error.length > 0
      const ms = session.turn.startedAt ? Math.max(0, now - session.turn.startedAt) : 0
      session.turn.isRunning = false
      flow.isModelOn = false
      flow.phase = null
      flow.agentOn = 0
      flow.open = {}
      flow.hooks.stop += 1
      flow.done = {
        reason: hasError && mapped.isGood ? 'error' : mapped.label,
        ms,
        isGood: mapped.isGood && !hasError,
      }
      if (session.transcriptPath) {
        const tr = parseTranscript(session.transcriptPath)
        if (tr) {
          if (tr.model) {
            session.modelId = tr.model
            session.model = formatModelName(tr.model)
          }
          flow.phases.think = flow.phases.think || tr.lastTurnPhases.think
          flow.phases.write = flow.phases.write || tr.lastTurnPhases.write
          flow.phases.call = flow.phases.call || tr.lastTurnPhases.call
        }
      }
      if (session.cwd) invalidateGitCache(session.cwd, dir)
      break
    }

    default:
      break
  }

  session.updatedAt = now
  writeSession(dir, session)

  // PreToolUse requires a decision field; "allow" safely delegates to the next hook / default policy.
  if (event === 'PreToolUse') {
    return { decision: 'allow' }
  }
  return {}
}

function main() {
  let raw = ''
  try {
    raw = fs.readFileSync(0, 'utf8')
  } catch {
    process.stdout.write('{}\n')
    return
  }

  let payload = {}
  try {
    payload = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    process.stdout.write('{}\n')
    return
  }

  try {
    const response = handleHookEvent(payload, { triggerRefresh: true })
    process.stdout.write(JSON.stringify(response) + '\n')
  } catch {
    const fallback = payload?.hookEventName === 'PreToolUse' ? { decision: 'allow' } : {}
    process.stdout.write(JSON.stringify(fallback) + '\n')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
