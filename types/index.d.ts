export type CallStatus = 'runs' | 'ok' | 'error' | 'denied'

export type ToolCall = {
  id: string
  tool: string
  detail: string
  status: CallStatus
  startedAt: number
  ms?: number
}

export type GitInfo = {
  isRepo: boolean
  branch: string
  ahead: number
  behind: number
  files: string[]
}

export type Limit = {
  /** `five_hour`, `seven_day`, `spend_limit`, `weekly_scoped`, ... */
  kind: string
  /** set on a limit scoped to one model: its short name, such as `fable` */
  label?: string
  percentUsed: number
  resetsAt?: string
  /** true when read from the login's cached figures, not the last API response */
  isCached: boolean
}

export type Usage = {
  percent?: number
  tokens?: number
  window: number
  usd?: number
  limits: Limit[]
}

/**
 * The state of the flow diagram for the current turn: how often each stage of
 * the harness was entered, and which are in progress right now.
 */
export type Flow = {
  hasPrompt: boolean
  /** the system prompt and context were composed for a request this turn */
  hasContext: boolean
  /** model requests of the main loop, and whether one is in flight */
  model: number
  isModelOn: boolean
  /** what the model request in flight is streaming now, and what it has streamed this turn */
  phase: 'think' | 'write' | 'call' | null
  phases: { think: boolean; write: boolean; call: boolean }
  /** auto mode's classifier: how often it was asked, and how many asks are in flight */
  judge: number
  judgeOn: number
  /** tool calls that entered the permission gate; those allowed to run; refused; failed */
  gate: number
  tool: number
  denied: number
  failed: number
  /** the calls in flight, by tool_use_id: still at the gate, or running */
  open: Record<string, 'gate' | 'tool'>
  agent: number
  agentOn: number
  compact: number
  isCompactOn: boolean
  /** how often each classic hook point fired this turn */
  hooks: { submit: number; pre: number; post: number; subStart: number; subStop: number; preCompact: number; stop: number }
  done: { reason: string; ms: number; isGood: boolean } | null
}

export type TurnInfo = { n: number; startedAt: number; isRunning: boolean }

export type Account = {
  kind: string
  name?: string
  email?: string
  plan?: string
  org?: string
}

/**
 * What the session is set up with: where it runs and how much it has loaded.
 * A count is undefined until its source was read once.
 */
export type Setup = {
  cwd: string
  /** the home directory, so the pane can show the folder as `~/…` */
  home?: string
  mcpServers?: number
  mcpTools?: number
  skills?: number
  commands?: number
  /** settings hooks in force (user, project, local, policy), and the events they stand on */
  hooks?: number
  hookEvents?: string[]
  /** custom agent types the Agent tool offers; built-in ones are not counted */
  agents?: number
}

declare module 'claude-code' {
  interface PluginState {
    'session-dashboard': {
      calls: Shaped<ToolCall[]>
      git: GitInfo | null
      usage: Shaped<Usage | null>
      account: Account | null
      /** the main loop's model, as `/model` shows it; '' until first read */
      model: string
      turnTools: number
      tick: number
      flow: Shaped<Flow>
      turn: TurnInfo
      setup: Shaped<Setup | null>
    }
  }
}
