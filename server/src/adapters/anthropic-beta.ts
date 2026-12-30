import type { UpstreamRequest } from './base'

/**
 * AWS Bedrock InvokeModel 支持的 anthropic_beta 映射表：
 * - 键：客户端传入的 beta 标识
 * - 值：Bedrock 对应的 beta 标识（同名为原样保留，异名为转换，如 advanced-tool-use → tool-search-tool）
 * - 未列入的 Anthropic 直连专用 beta（如 oauth-*、prompt-caching-scope-*、extended-cache-ttl-*、
 *   advisor-tool-*、fast-mode-*、web-search-*、mcp-client-* 等）会被剔除，避免 Bedrock 直接报 400。
 */
export const BEDROCK_ANTHROPIC_BETA_MAP: Readonly<Record<string, string>> = {
  'advanced-tool-use-2025-11-20': 'tool-search-tool-2025-10-19',
  'afk-mode-2026-01-31': 'afk-mode-2026-01-31',
  'claude-code-20250219': 'claude-code-20250219',
  'compact-2026-01-12': 'compact-2026-01-12',
  'compact-2026-09-04': 'compact-2026-09-04',
  'computer-use-2025-01-24': 'computer-use-2025-01-24',
  'computer-use-2025-11-24': 'computer-use-2025-11-24',
  'context-1m-2025-08-07': 'context-1m-2025-08-07',
  'context-management-2025-06-27': 'context-management-2025-06-27',
  'dangerous-tool-use-2026-09-03': 'dangerous-tool-use-2026-09-03',
  'effort-2025-11-24': 'effort-2025-11-24',
  'fine-grained-tool-streaming-2025-05-14': 'fine-grained-tool-streaming-2025-05-14',
  'inline-tools-2026-09-15': 'inline-tools-2026-09-15',
  'interleaved-thinking-2025-05-14': 'interleaved-thinking-2025-05-14',
  'mid-conversation-output-config-2026-07-01': 'mid-conversation-output-config-2026-07-01',
  'mid-conversation-system-2026-04-07': 'mid-conversation-system-2026-04-07',
  'mid-conversation-tool-changes-2026-07-01': 'mid-conversation-tool-changes-2026-07-01',
  'server-side-fallback-2026-06-01': 'server-side-fallback-2026-06-01',
  'thinking-binding-controls-2026-08-01': 'thinking-binding-controls-2026-08-01',
  'thinking-display-titles-2026-12-01': 'thinking-display-titles-2026-12-01',
  'thinking-display-updates-2026-08-18': 'thinking-display-updates-2026-08-18',
  'thinking-token-count-2026-05-13': 'thinking-token-count-2026-05-13',
  'tool-examples-2025-10-29': 'tool-examples-2025-10-29',
  'tool-search-tool-2025-10-19': 'tool-search-tool-2025-10-19',
}

function splitBetaValue(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.flatMap(item => splitBetaValue(item))
  if (typeof raw !== 'string') return []
  return raw.split(',').map(s => s.trim()).filter(Boolean)
}

/** 合并并规范化 Bedrock 请求体的 anthropic_beta 数组（映射等价名、剔除不支持项、去重） */
export function normalizeBedrockAnthropicBeta(existing: unknown, rawHeader?: unknown): string[] {
  const candidates = [...splitBetaValue(existing), ...splitBetaValue(rawHeader)]
  const mapped: string[] = []
  for (const beta of candidates) {
    const target = BEDROCK_ANTHROPIC_BETA_MAP[beta]
    if (target) mapped.push(target)
  }
  return [...new Set(mapped)]
}

export type BetaRejection = { mode: 'named'; names: string[] } | { mode: 'all' }

const UNEXPECTED_BETA_RE = /Unexpected\s+value\(s\)\s+([\s\S]{1,1000}?)\s+for\s+the\s+[`'"]?anthropic[-_]beta[`'"]?/i
const QUOTED_TOKEN_RE = /`([^`]+)`|'([^']+)'|"([^"]+)"/g
const INVALID_BETA_NAMED_RE = /invalid\s+beta\s+flag\s*:\s*([a-z0-9][a-z0-9_.-]*(?:\s*,\s*[a-z0-9][a-z0-9_.-]*)*)/i
const INVALID_BETA_RE = /invalid\s+beta\s+flag/i

/** 识别上游 400 是否因不识别 anthropic-beta / anthropic_beta 值引起 */
export function parseBetaRejection(status: number, errorText: string): BetaRejection | null {
  if (status !== 400 || !errorText) return null
  const snippet = errorText.slice(0, 2000)

  const unexpected = snippet.match(UNEXPECTED_BETA_RE)
  if (unexpected) {
    const names: string[] = []
    for (const m of unexpected[1].matchAll(QUOTED_TOKEN_RE)) {
      const value = (m[1] || m[2] || m[3] || '').trim()
      if (value && value.toLowerCase() !== 'anthropic-beta' && value.toLowerCase() !== 'anthropic_beta') {
        names.push(value)
      }
    }
    return names.length ? { mode: 'named', names: [...new Set(names)] } : { mode: 'all' }
  }

  const invalidNamed = snippet.match(INVALID_BETA_NAMED_RE)
  if (invalidNamed) {
    const names = splitBetaValue(invalidNamed[1])
    return names.length ? { mode: 'named', names: [...new Set(names)] } : { mode: 'all' }
  }

  if (INVALID_BETA_RE.test(snippet)) return { mode: 'all' }
  return null
}

/** 从请求头（anthropic-beta）与请求体（anthropic_beta）中剥离被拒绝的 beta；无变化返回 null */
export function stripRejectedBetas(request: UpstreamRequest, rejection: BetaRejection): UpstreamRequest | null {
  const dropSet = rejection.mode === 'named' ? new Set(rejection.names) : null
  let changed = false

  // 1. 处理 HTTP 请求头 anthropic-beta
  const nextHeaders: Record<string, string> = { ...request.headers }
  for (const key of Object.keys(nextHeaders)) {
    if (key.toLowerCase() !== 'anthropic-beta') continue
    const original = splitBetaValue(nextHeaders[key])
    if (!original.length) {
      delete nextHeaders[key]
      changed = true
      continue
    }
    const kept = dropSet ? original.filter(v => !dropSet.has(v)) : []
    if (kept.length !== original.length) {
      changed = true
      if (kept.length) nextHeaders[key] = kept.join(',')
      else delete nextHeaders[key]
    }
  }

  // 2. 处理 JSON 请求体 anthropic_beta 数组（如 Bedrock InvokeModel）
  let nextBody = request.body
  if (request.body.includes('anthropic_beta')) {
    try {
      const parsed = JSON.parse(request.body)
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.anthropic_beta)) {
        const original = splitBetaValue(parsed.anthropic_beta)
        const kept = dropSet ? original.filter(v => !dropSet.has(v)) : []
        if (kept.length !== original.length || (original.length === 0 && 'anthropic_beta' in parsed)) {
          changed = true
          if (kept.length) parsed.anthropic_beta = kept
          else delete parsed.anthropic_beta
          nextBody = JSON.stringify(parsed)
        }
      }
    } catch {}
  }

  if (!changed) return null
  return { url: request.url, headers: nextHeaders, body: nextBody }
}

const REJECTED_BETA_TTL_MS = 60 * 60_000
const MAX_REMEMBERED_KEYS = 512

// `${channelId}:${upstreamModel}` → (betaName → 到期时间戳)
const rejectedMemory = new Map<string, Map<string, number>>()

/** 记忆某渠道 + 上游模型明确拒绝的 beta（有效期 60 分钟），后续请求提前剥离避免重复 400 */
export function rememberRejectedBetas(channelId: number, upstreamModel: string, names: string[], now = Date.now()): void {
  if (!names.length) return
  const key = `${channelId}:${upstreamModel}`
  let bucket = rejectedMemory.get(key)
  if (!bucket) {
    if (rejectedMemory.size >= MAX_REMEMBERED_KEYS) {
      const oldest = rejectedMemory.keys().next().value
      if (oldest !== undefined) rejectedMemory.delete(oldest)
    }
    bucket = new Map()
    rejectedMemory.set(key, bucket)
  }
  const until = now + REJECTED_BETA_TTL_MS
  for (const name of names) bucket.set(name, until)
}

/** 查询当前仍在有效期内的被拒 beta 列表 */
export function getRememberedRejectedBetas(channelId: number, upstreamModel: string, now = Date.now()): string[] {
  const key = `${channelId}:${upstreamModel}`
  const bucket = rejectedMemory.get(key)
  if (!bucket) return []
  const active: string[] = []
  for (const [name, until] of bucket) {
    if (until <= now) bucket.delete(name)
    else active.push(name)
  }
  if (!bucket.size) rejectedMemory.delete(key)
  return active
}

/** 按记忆提前剥离某渠道 + 模型已知拒绝的 beta */
export function applyRememberedBetaExclusions(channelId: number, upstreamModel: string, request: UpstreamRequest, now = Date.now()): UpstreamRequest {
  const names = getRememberedRejectedBetas(channelId, upstreamModel, now)
  if (!names.length) return request
  return stripRejectedBetas(request, { mode: 'named', names }) ?? request
}

/** 清空被拒 beta 记忆（供测试隔离或渠道变更后重置） */
export function clearRejectedBetas(channelId?: number): void {
  if (channelId === undefined) {
    rejectedMemory.clear()
    return
  }
  const prefix = `${channelId}:`
  for (const key of rejectedMemory.keys()) {
    if (key.startsWith(prefix)) rejectedMemory.delete(key)
  }
}
