import {
  GUTTER,
  formatTokens,
  meterParts,
  summarizeGitFiles,
  tildePath,
  untilReset,
  usedColor,
} from './core.mjs'

export const BAR_MIN = 3
export const BAR_MAX = 22
export const METER_COLUMNS = 2
export const GIT_BRANCH_ICON = '⎇'

const ANSI_CODES = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
}

// eslint-disable-next-line no-control-regex
const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g

export function stripAnsi(str) {
  return String(str).replace(ANSI_STRIP_RE, '')
}

export function visibleLength(str) {
  return stripAnsi(str).length
}

export function padVisible(str, targetWidth) {
  const s = String(str ?? '')
  const vis = visibleLength(s)
  if (vis >= targetWidth) return s
  return s + ' '.repeat(targetWidth - vis)
}

function createPainter(ansi) {
  return function paint(text, { color, bold, dim, inverse } = {}) {
    if (!text) return ''
    if (!ansi) return text
    let prefix = ''
    if (bold) prefix += ANSI_CODES.bold
    if (dim) prefix += ANSI_CODES.dim
    if (inverse) prefix += ANSI_CODES.inverse
    if (color && ANSI_CODES[color]) prefix += ANSI_CODES[color]
    if (!prefix) return text
    return `${prefix}${text}${ANSI_CODES.reset}`
  }
}

function clipEllipsis(text, maxLen) {
  if (maxLen <= 0) return ''
  if (text.length <= maxLen) return text
  if (maxLen === 1) return '…'
  return text.slice(0, maxLen - 1) + '…'
}

/**
 * Truncates an array of styled pieces `{ text, style }` to `maxWidth` visible characters,
 * ensuring no ANSI sequence is cut in half and output length never exceeds `maxWidth`.
 */
function renderRow(pieces, maxWidth, paint) {
  let out = ''
  let used = 0
  for (const piece of pieces) {
    if (!piece) continue
    const text = typeof piece === 'string' ? piece : piece.text
    if (!text) continue
    const style = typeof piece === 'string' ? {} : piece
    const remain = maxWidth - used
    if (remain <= 0) break
    const clipped = text.length > remain ? text.slice(0, remain) : text
    out += paint(clipped, style)
    used += clipped.length
  }
  return out
}

function renderFacts(all, W, paint, { clipLast = true } = {}) {
  const pieces = []
  let used = 0
  for (const one of all) {
    if (!one || !one.text) continue
    const sepLen = pieces.length > 0 ? 3 : 0
    const leadLen = one.lead?.length ?? 0
    const fullLen = sepLen + leadLen + one.text.length
    if (used + fullLen > W) {
      if (clipLast) {
        const remain = W - used - sepLen - leadLen
        if (remain >= 4) {
          if (pieces.length > 0) pieces.push({ text: ' · ', dim: true })
          if (one.lead !== undefined) pieces.push({ text: one.lead, bold: true })
          pieces.push({
            text: clipEllipsis(one.text, remain),
            color: one.color,
            bold: one.bold,
            dim: one.dim,
          })
        }
      }
      break
    }
    used += fullLen
    if (pieces.length > 0) pieces.push({ text: ' · ', dim: true })
    if (one.lead !== undefined) pieces.push({ text: one.lead, bold: true })
    pieces.push({ text: one.text, color: one.color, bold: one.bold, dim: one.dim })
  }
  return renderRow(pieces, W, paint)
}

function makeSection(W, paint) {
  const row = (...pieces) => renderRow(pieces, W, paint)
  return (title, summary = '', summaryColor) => {
    const fill = Math.max(1, W - title.length - 2 - (summary === '' ? -1 : summary.length))
    return row(
      { text: title, bold: true, color: 'cyan' },
      { text: ' ' + '─'.repeat(fill) + (summary === '' ? '' : ' '), dim: true },
      summary !== '' && { text: summary, color: summaryColor, dim: summaryColor === undefined },
    )
  }
}

export function buildMeters(snapshot) {
  const now = snapshot.now || Date.now()
  const meters = []
  for (const limit of snapshot.usage?.limits ?? []) {
    const hasReset = limit.resetsAt !== undefined && Date.parse(limit.resetsAt) <= now
    const reset = untilReset(limit.resetsAt, now)
    meters.push({
      name: limit.label ?? limit.id ?? 'lim',
      used: hasReset ? 0 : Math.min(100, Math.max(0, Math.round(limit.percentUsed))),
      note: hasReset ? 'reset' : reset === '' ? '' : `${reset}${limit.isCached ? '*' : ''}`,
      group: limit.group,
    })
  }
  if (snapshot.usage?.percent !== undefined) {
    meters.push({
      name: 'ctx',
      used: Math.min(100, Math.max(0, Math.round(snapshot.usage.percent))),
      note: `${formatTokens(snapshot.usage.tokens ?? 0)}/${formatTokens(snapshot.usage.window ?? 0)}`,
    })
  }
  return meters
}

function buildHeaderRow(snapshot, W, paint) {
  const who = snapshot.account
  if (!who) return null
  const row = (...pieces) => renderRow(pieces, W, paint)
  const name = who.name || 'Antigravity'
  const planBadge = who.plan ? ` ${who.plan} ` : ''
  const modeBadge = who.mode ? ` ${who.mode} ` : ''
  const email = who.email || ''
  const leftLen =
    name.length + (planBadge ? planBadge.length + 2 : 0) + (modeBadge ? modeBadge.length + 1 : 0)
  const spaceGap = W - leftLen - email.length
  return row(
    { text: name, bold: true },
    planBadge !== '' && '  ',
    planBadge !== '' && { text: planBadge, inverse: true, color: 'cyan' },
    modeBadge !== '' && ' ',
    modeBadge !== '' && { text: modeBadge, dim: true },
    email !== '' && spaceGap >= 2 && { text: ' '.repeat(spaceGap) + email, dim: true },
  )
}

function buildUsageRows(snapshot, W, paint, { showEmpty = false } = {}) {
  const meters = buildMeters(snapshot)
  const row = (...pieces) => renderRow(pieces, W, paint)
  const section = makeSection(W, paint)
  if (meters.length === 0) {
    return showEmpty ? [section('USAGE', '% used'), row({ text: 'waiting for usage…', dim: true })] : []
  }

  const out = [section('USAGE', '% used')]
  const columns = Math.min(METER_COLUMNS, meters.length)
  const inColumn = c => meters.filter((_, i) => i % columns === c)
  const labelWidth = c => (c === 0 ? GUTTER : Math.max(...inColumn(c).map(m => m.name.length)) + 1)
  const noteWidth = c => Math.max(...inColumn(c).map(m => m.note.length))
  const fixed = hasNotes => {
    let sum = (columns - 1) * 2
    for (let c = 0; c < columns; c++) {
      sum += labelWidth(c) + 4 + (hasNotes && noteWidth(c) > 0 ? 1 + noteWidth(c) : 0)
    }
    return sum
  }
  const barFor = hasNotes =>
    Math.min(BAR_MAX, Math.floor((W - fixed(hasNotes)) / Math.max(1, columns)) - 1)
  const hasNotes = fixed(true) <= W && (barFor(true) >= BAR_MIN || barFor(false) < BAR_MIN)
  const barWidth = barFor(hasNotes) >= BAR_MIN ? barFor(hasNotes) : 0

  for (let at = 0; at < meters.length; at += columns) {
    const cells = meters.slice(at, at + columns)
    const pieces = []
    cells.forEach((m, c) => {
      const { full, empty } = meterParts(m.used / 100, barWidth)
      const isLast = c === cells.length - 1
      const rawNote =
        hasNotes && noteWidth(c) > 0 ? ' ' + (isLast ? m.note : m.note.padEnd(noteWidth(c))) : ''
      pieces.push(
        { text: m.name.padEnd(labelWidth(c)), dim: true },
        { text: full, color: usedColor(m.used) },
        { text: empty + (barWidth > 0 ? ' ' : ''), dim: true },
        { text: `${m.used}%`.padStart(4), bold: true },
        { text: (isLast ? rawNote.trimEnd() : rawNote) + (isLast ? '' : '  '), dim: true },
      )
    })
    out.push(row(...pieces))
  }
  return out
}

function formatGitSync(git) {
  return `${git.ahead > 0 ? ` ↑${git.ahead}` : ''}${git.behind > 0 ? ` ↓${git.behind}` : ''}`
}

function buildGitFactRow(git, W, paint) {
  if (!git) return null
  if (!git.isRepo) {
    return renderFacts([{ text: 'not a git repo', dim: true }], W, paint)
  }
  const sync = formatGitSync(git)
  const branchText = `${GIT_BRANCH_ICON} ${git.branch}${sync}`
  const branchFact = {
    text: branchText,
    bold: true,
    color: sync ? 'yellow' : 'cyan',
  }

  if (!git.files || git.files.length === 0) {
    return renderFacts([branchFact, { text: '✓ clean', color: 'green' }], W, paint)
  }

  const activeKinds = summarizeGitFiles(git.files).filter(k => k.count > 0)
  const verboseFacts = activeKinds.map(k => ({
    text: `${k.icon} ${k.count} ${k.name}`,
    color: k.color,
  }))
  const verboseLen =
    branchText.length + verboseFacts.reduce((sum, f) => sum + 3 + f.text.length, 0)

  if (verboseLen <= W) {
    return renderFacts([branchFact, ...verboseFacts], W, paint, { clipLast: false })
  }

  const compactFacts = activeKinds.map(k => ({
    text: `${k.icon}${k.count}`,
    color: k.color,
  }))
  return renderFacts([branchFact, ...compactFacts], W, paint, { clipLast: true })
}

function buildInfoRows(snapshot, W, paint, { includeAccount = false } = {}) {
  const section = makeSection(W, paint)
  const infoRows = []
  const cwd = snapshot.cwd || snapshot.setup?.cwd || ''
  const home = snapshot.setup?.home
  const git = snapshot.git
  const model = snapshot.model || ''
  const account = snapshot.account || null
  const usd = snapshot.usage?.usd

  if (!cwd && !git && !model && (!includeAccount || (!account?.plan && !account?.email))) {
    return infoRows
  }

  let dir = ''
  if (cwd) {
    const folder = tildePath(cwd, home)
    const room = Math.max(4, W - 7)
    dir = folder.length > room ? '…' + folder.slice(folder.length - room + 1) : folder
  }
  infoRows.push(section('INFO', dir))

  const gitRow = buildGitFactRow(git, W, paint)
  if (gitRow) infoRows.push(gitRow)

  const modelFacts = []
  if (model) modelFacts.push({ text: model, color: 'yellow', bold: true })
  if (account?.mode) modelFacts.push({ text: account.mode, dim: true })
  if (account?.sandbox) modelFacts.push({ text: 'sandbox', color: 'cyan' })
  if (usd !== undefined) modelFacts.push({ text: `~$${usd.toFixed(2)}`, dim: true })
  if (modelFacts.length > 0) {
    infoRows.push(renderFacts(modelFacts, W, paint))
  }

  if (includeAccount && account && (account.plan || account.email)) {
    const acctFacts = []
    if (account.plan) acctFacts.push({ text: account.plan, color: 'cyan', bold: true })
    if (account.email) acctFacts.push({ text: account.email, dim: true })
    infoRows.push(renderFacts(acctFacts, W, paint))
  }

  return infoRows
}

export function renderPane(snapshot, { width = 52, ansi = false } = {}) {
  const W = Math.max(24, width)
  const paint = createPainter(ansi)
  const gap = ''
  const output = []

  const header = buildHeaderRow(snapshot, W, paint)
  if (header !== null) output.push(header)

  const usageRows = buildUsageRows(snapshot, W, paint)
  if (usageRows.length > 0) {
    if (output.length > 0) output.push(gap)
    output.push(...usageRows)
  }

  const infoRows = buildInfoRows(snapshot, W, paint, { includeAccount: false })
  if (infoRows.length > 0) {
    if (output.length > 0) output.push(gap)
    output.push(...infoRows)
  }

  return output.join('\n')
}

/**
 * Streamlined 2-column Usage + Info/Branch dashboard (no Flow / no Tools):
 * - width >= 88: 2 columns side-by-side (`USAGE` left | `INFO` + Branch right, ~4 lines)
 * - 50 <= width < 88: compact 2-line layout (Usage bars + Branch/Model/Folder)
 * - width < 50: 1-line band (Usage % + Branch)
 */
export function renderSplitDashboard(snapshot, { width = 120, ansi = true } = {}) {
  const W = Math.max(24, width)
  const paint = createPainter(ansi)

  if (W < 50) {
    return renderBand(snapshot, { width: W, ansi })
  }
  if (W < 88) {
    return renderCompact(snapshot, { width: W, ansi })
  }

  const sep = ` ${paint('│', { dim: true })} `
  const rightW = Math.max(32, Math.min(48, Math.floor((W - 3) * 0.4)))
  const leftW = W - 3 - rightW

  const usageRows = buildUsageRows(snapshot, leftW, paint, { showEmpty: true })
  const infoRows = buildInfoRows(snapshot, rightW, paint, { includeAccount: true })

  const totalBody = Math.max(usageRows.length, infoRows.length)
  const merged = []
  for (let i = 0; i < totalBody; i++) {
    const leftCell = padVisible(usageRows[i] ?? '', leftW)
    const rightCell = infoRows[i] ?? ''
    merged.push(`${leftCell}${sep}${rightCell}`)
  }
  return merged.join('\n')
}

export function renderBand(snapshot, { width = 100, ansi = false } = {}) {
  const W = Math.max(20, width)
  const paint = createPainter(ansi)
  const now = snapshot.now || Date.now()
  const pieces = []

  const addMeter = (name, used) => {
    if (pieces.length > 0) pieces.push({ text: '  ', dim: true })
    pieces.push({ text: `${name} `, dim: true }, { text: `${used}%`, color: usedColor(used) })
  }

  for (const limit of snapshot.usage?.limits ?? []) {
    if (limit.label !== '5h' && limit.label !== '7d') continue
    const hasReset = limit.resetsAt !== undefined && Date.parse(limit.resetsAt) <= now
    const used = hasReset ? 0 : Math.min(100, Math.max(0, Math.round(limit.percentUsed)))
    addMeter(limit.label, used)
  }
  if (snapshot.usage?.percent !== undefined) {
    addMeter('ctx', Math.min(100, Math.max(0, Math.round(snapshot.usage.percent))))
  }

  const tailParts = []
  if (snapshot.git?.isRepo && snapshot.git.branch) {
    const sync = formatGitSync(snapshot.git)
    const dirty = snapshot.git.files?.length || 0
    tailParts.push({
      text: `${GIT_BRANCH_ICON} ${snapshot.git.branch}${sync}${dirty > 0 ? ` *${dirty}` : ''}`,
      color: dirty > 0 || sync ? 'yellow' : 'cyan',
      bold: true,
    })
  }
  if (snapshot.model) tailParts.push({ text: snapshot.model, dim: true })
  if (snapshot.usage?.usd !== undefined) {
    tailParts.push({ text: `~$${snapshot.usage.usd.toFixed(2)}`, dim: true })
  }

  let usedLen = pieces.reduce((sum, p) => sum + p.text.length, 0)
  const sep = pieces.length > 0 ? '  │  ' : ''
  const fittedTail = []
  for (const part of tailParts) {
    const addLen = (fittedTail.length === 0 ? sep.length : 3) + part.text.length
    if (usedLen + addLen > W) break
    fittedTail.push(part)
    usedLen += addLen
  }

  if (fittedTail.length > 0) {
    if (sep) pieces.push({ text: sep, dim: true })
    fittedTail.forEach((part, idx) => {
      if (idx > 0) pieces.push({ text: ' · ', dim: true })
      pieces.push(part)
    })
  }

  return renderRow(pieces, W, paint)
}

export function renderCompact(snapshot, { width = 90, ansi = false } = {}) {
  const W = Math.max(30, width)
  const paint = createPainter(ansi)
  const meters = buildMeters(snapshot).filter(
    m => m.name === '5h' || m.name === '7d' || m.name === 'ctx',
  )

  const line1Pieces = []
  const barWidth = W >= 72 ? 6 : W >= 52 ? 4 : 0
  meters.forEach((m, idx) => {
    if (idx > 0) line1Pieces.push({ text: '  ', dim: true })
    const { full, empty } = meterParts(m.used / 100, barWidth)
    line1Pieces.push({ text: `${m.name} `, dim: true })
    if (barWidth > 0) {
      line1Pieces.push(
        { text: full, color: usedColor(m.used) },
        { text: empty + ' ', dim: true },
      )
    }
    line1Pieces.push({ text: `${m.used}%`, bold: true, color: usedColor(m.used) })
    if (m.note && W >= 62) {
      line1Pieces.push({ text: ` ${m.note}`, dim: true })
    }
  })

  const line2Facts = []
  if (snapshot.git?.isRepo && snapshot.git.branch) {
    const sync = formatGitSync(snapshot.git)
    const dirty = snapshot.git.files?.length || 0
    line2Facts.push({
      text: `${GIT_BRANCH_ICON} ${snapshot.git.branch}${sync}${dirty > 0 ? ` ±${dirty}` : ' ✓'}`,
      color: dirty > 0 || sync ? 'yellow' : 'green',
      bold: true,
    })
  }
  if (snapshot.model) line2Facts.push({ text: snapshot.model, color: 'yellow', bold: true })
  if (snapshot.usage?.usd !== undefined) {
    line2Facts.push({ text: `~$${snapshot.usage.usd.toFixed(2)}`, dim: true })
  }
  const cwd = snapshot.cwd || snapshot.setup?.cwd || ''
  if (cwd) {
    line2Facts.push({ text: tildePath(cwd, snapshot.setup?.home), dim: true })
  }

  const lines = []
  if (line1Pieces.length > 0) lines.push(renderRow(line1Pieces, W, paint))
  if (line2Facts.length > 0) lines.push(renderFacts(line2Facts, W, paint))
  return lines.join('\n')
}
