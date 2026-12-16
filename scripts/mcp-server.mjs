#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  buildDashboardSnapshot,
  collectGitAsync,
  refreshUsageCacheAsync,
  rememberActiveStateDir,
  resolveStateDir,
} from './core.mjs'
import { openTmuxDashboardPane } from './dock.mjs'
import { renderPane } from './render.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const UI_RESOURCE_URI = 'ui://session-dashboard/dashboard.html'
export const UI_MIME_TYPE = 'text/html;profile=mcp-app'

function parseArg(argv, flag, fallback) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback
}

export function createMcpHandler({
  stateDir,
  htmlPath = path.join(SCRIPT_DIR, 'dashboard-ui.html'),
  skipExternalRefresh = false,
} = {}) {
  const dir = resolveStateDir(stateDir)
  rememberActiveStateDir(dir)

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const hasId = msg.id !== undefined && msg.id !== null
    const method = msg.method

    // Notifications require no response
    if (!hasId) return null

    const ok = result => ({ jsonrpc: '2.0', id: msg.id, result })
    const err = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } })

    try {
      switch (method) {
        case 'initialize': {
          const clientProto = typeof msg.params?.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : '2025-11-25'
          return ok({
            protocolVersion: clientProto,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: 'session-dashboard',
              version: '0.2.0',
            },
          })
        }

        case 'ping':
          return ok({})

        case 'resources/list':
          return ok({
            resources: [
              {
                uri: UI_RESOURCE_URI,
                name: 'Session Dashboard',
                description:
                  'Live session dashboard showing quota usage, context window, workspace info, active model, and git branch status.',
                mimeType: UI_MIME_TYPE,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          })

        case 'resources/read': {
          const uri = msg.params?.uri
          if (uri !== UI_RESOURCE_URI) {
            return err(-32002, `Unknown resource URI: ${String(uri)}`)
          }
          const html = fs.readFileSync(htmlPath, 'utf8')
          return ok({
            contents: [
              {
                uri: UI_RESOURCE_URI,
                mimeType: UI_MIME_TYPE,
                text: html,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          })
        }

        case 'tools/list':
          return ok({
            tools: [
              {
                name: 'session_dashboard',
                description:
                  'Open or refresh the live Session Dashboard showing quota usage (5h/7d), context window fill, workspace info, active model, and git branch status.',
                inputSchema: {
                  type: 'object',
                  properties: {
                    conversationId: {
                      type: 'string',
                      description: 'Optional conversation ID to inspect (defaults to the most recent active conversation).',
                    },
                    cwd: {
                      type: 'string',
                      description: 'Optional workspace directory to inspect git branch status for.',
                    },
                    refreshQuota: {
                      type: 'boolean',
                      description: 'When true, refreshes account quota usage from Antigravity before returning.',
                    },
                  },
                  additionalProperties: false,
                },
                _meta: {
                  ui: {
                    resourceUri: UI_RESOURCE_URI,
                    visibility: ['model', 'app'],
                  },
                  'com.google.antigravity/ui': {
                    entrypoints: [
                      { type: 'aux_pane', title: 'Session Dashboard' },
                      { type: 'global', title: 'Session Dashboard' },
                    ],
                  },
                },
              },
            ],
          })

        case 'tools/call': {
          const name = msg.params?.name
          const args = msg.params?.arguments ?? {}
          if (name !== 'session_dashboard') {
            return err(-32602, `Unknown tool: ${String(name)}`)
          }

          const forceQuota = Boolean(args.refreshQuota)
          const pre = buildDashboardSnapshot({
            stateDir: dir,
            conversationId: args.conversationId,
            cwd: args.cwd,
            includeFlow: false,
            includeSetup: false,
            includeSessions: false,
          })
          const targetCwd = args.cwd || pre.cwd || process.cwd()

          const [usageCache, git] = await Promise.all([
            skipExternalRefresh
              ? Promise.resolve(undefined)
              : refreshUsageCacheAsync(dir, { force: forceQuota }),
            collectGitAsync(targetCwd, dir, { force: forceQuota }),
          ])

          const snapshot = buildDashboardSnapshot({
            stateDir: dir,
            conversationId: args.conversationId || pre.conversationId,
            cwd: targetCwd,
            git,
            cachedUsage: usageCache ?? undefined,
            includeFlow: false,
            includeSetup: false,
            includeSessions: true,
          })

          if (!skipExternalRefresh) {
            try {
              openTmuxDashboardPane({
                scriptDir: SCRIPT_DIR,
                stateDir: dir,
                conversationId: snapshot.conversationId,
                cwd: targetCwd,
                force: true,
              })
            } catch {
              // best-effort tmux pane reopen
            }
          }

          const text = renderPane(snapshot, { width: 58, ansi: false })
          return ok({
            content: [{ type: 'text', text }],
            structuredContent: snapshot,
          })
        }

        default:
          return err(-32601, `Method not found: ${String(method)}`)
      }
    } catch (e) {
      return err(-32603, e instanceof Error ? e.message : String(e))
    }
  }
}

function startStdioServer() {
  const dataDir = parseArg(process.argv, '--data-dir', undefined)
  const handleMessage = createMcpHandler({ stateDir: dataDir })

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n',
      )
      return
    }
    void handleMessage(parsed).then(reply => {
      if (reply !== null) {
        process.stdout.write(JSON.stringify(reply) + '\n')
      }
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startStdioServer()
}
