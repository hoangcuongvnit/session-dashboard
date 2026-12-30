export type Limit = {
  /** `five_hour`, `seven_day`, `spend_limit`, ... */
  kind: string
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

declare module 'claude-code' {
  interface PluginState {
    'session-dashboard': {
      usage: Shaped<Usage | null>
      /** tool calls made since the last prompt */
      turnTools: number
      tick: number
    }
  }
}
