import type { EntryFormat, WireFormat } from '../types'
import { contentToText } from '../convert/ir'
import { RequestStopped } from './requestLifecycle'

/**
 * 实时请求观测：在内存里登记每一次上游尝试，把上游原始输出解析成「思考 / 正文 / 工具调用」块，
 * 通过 SSE 推给管理端「实时请求」页。只存在内存里，不写数据库；结束后保留 30 秒再移除。
 */

export type LiveBlockKind = 'thinking' | 'text' | 'tool' | 'refusal' | 'media'
export type LiveStatus = 'waiting' | 'streaming' | 'success' | 'error' | 'cancelled' | 'aborted' | 'race_lost'
export type LiveMode = 'stream' | 'fake' | 'nonstream'

export interface LiveBlock {
  kind: LiveBlockKind
  /** 工具名或媒体类型 */
  name?: string
  text: string
}

export interface LiveAttemptView {
  id: string
  requestId: string
  /** 本请求内第几次尝试（含重试、换渠道、竞速各路），从 1 开始 */
  seq: number
  /** 同组竞速的路数，1 表示没有竞速 */
  race: number
  model: string
  upstreamModel: string
  channel: string
  keyLabel: string | null
  entryFormat: EntryFormat
  upstreamWire: WireFormat
  mode: LiveMode
  question: string
  startedAt: number
  firstAt: number | null
  endedAt: number | null
  status: LiveStatus
  error: string | null
  blocks: LiveBlock[]
  chars: number
  truncated: boolean
}

export type LiveOp =
  | { t: 'add'; item: LiveAttemptView }
  | { t: 'patch'; id: string; patch: Partial<LiveAttemptView> }
  | { t: 'block'; id: string; i: number; kind: LiveBlockKind; name?: string }
  | { t: 'text'; id: string; i: number; s: string }
  | { t: 'remove'; id: string }

/** 结束后保留时长 */
const RETAIN_MS = 30_000
/** 推送合并间隔 */
const FLUSH_MS = 100
/** 有订阅者时单次尝试最多保留的输出字符数，超出后不再追加 */
const MAX_CHARS = 1_000_000
/** 无管理员订阅实时监控页时，单次尝试的正文保留上限（避免后台静默占用大量内存） */
const IDLE_MAX_CHARS = 16_000
/** 内存中保留的最大尝试条数上限，超出时优先淘汰最老的已结束记录 */
const MAX_ATTEMPTS = 200
/** 用户最后一条提问最多保留的字符数 */
const MAX_QUESTION = 20_000

type Listener = (ops: LiveOp[]) => void

const attempts = new Map<string, LiveAttempt>()
const requests = new Map<string, (reason: RequestStopped) => void>()
const listeners = new Set<Listener>()
let pending: LiveOp[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null

/** 尝试总数超限时，按插入顺序优先淘汰最老的已结束尝试 */
function evictOverflowAttempts(): void {
  if (attempts.size <= MAX_ATTEMPTS) return
  for (const [id, attempt] of attempts) {
    if (attempts.size <= MAX_ATTEMPTS) break
    if (attempt.isEnded) {
      attempt.cancelRetention()
      attempts.delete(id)
      emit({ t: 'remove', id })
    }
  }
}

function emit(op: LiveOp): void {
  if (!listeners.size) return
  const last = pending[pending.length - 1]
  // 同一块的连续文本增量合并成一条
  if (op.t === 'text' && last?.t === 'text' && last.id === op.id && last.i === op.i) last.s += op.s
  else pending.push(op)
  flushTimer ??= setTimeout(flush, FLUSH_MS)
}

function flush(): void {
  flushTimer = null
  const ops = pending
  pending = []
  if (!ops.length) return
  for (const fn of listeners) {
    try { fn(ops) } catch {}
  }
}

/** 订阅增量；返回当前快照与取消订阅函数 */
export function subscribe(fn: Listener): { snapshot: LiveAttemptView[]; unsubscribe: () => void } {
  // 新订阅者从快照开始，先把旧增量推给已有订阅者，避免重复
  if (pending.length) { if (flushTimer) clearTimeout(flushTimer); flush() }
  listeners.add(fn)
  return {
    snapshot: [...attempts.values()].map(a => a.view()),
    unsubscribe: () => { listeners.delete(fn) },
  }
}

/** 管理员强制中断整次请求（含其所有尝试）；请求不存在或已结束返回 false */
export function abortRequest(requestId: string): boolean {
  const abort = requests.get(requestId)
  if (!abort) return false
  abort(new RequestStopped('admin_abort'))
  return true
}

/** 取请求里最后一条 user 消息的文本（IR 为 OpenAI chat 格式） */
function lastUserText(ir: any): string {
  const messages = Array.isArray(ir?.messages) ? ir.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    let text = contentToText(m.content)
    if (!text && Array.isArray(m.content)) {
      const kinds = m.content.map((p: any) => p?.type).filter(Boolean)
      if (kinds.length) text = `[${kinds.join(', ')}]`
    }
    return text.length > MAX_QUESTION ? text.slice(0, MAX_QUESTION) + '…' : text
  }
  return ''
}

const safeJson = (v: unknown): string => {
  try { return JSON.stringify(v) ?? '' } catch { return '' }
}

export interface LiveRequestInit {
  requestId: string
  model: unknown
  entryFormat: EntryFormat
  ir: any
  abort: (reason: RequestStopped) => void
}

/** 一次客户端请求；下挂多次尝试 */
export class LiveRequest {
  private seq = 0
  private question: string | null = null
  constructor(private init: LiveRequestInit) {
    requests.set(init.requestId, init.abort)
  }
  attempt(opts: { channel: string; keyLabel: string | null; upstreamModel: string; upstreamWire: WireFormat; mode: LiveMode; race: number }): LiveAttempt {
    this.question ??= lastUserText(this.init.ir)
    const id = `${this.init.requestId}:${++this.seq}`
    const a = new LiveAttempt({
      id, requestId: this.init.requestId, seq: this.seq, race: opts.race,
      model: typeof this.init.model === 'string' ? this.init.model.slice(0, 256) : '',
      upstreamModel: opts.upstreamModel, channel: opts.channel, keyLabel: opts.keyLabel,
      entryFormat: this.init.entryFormat, upstreamWire: opts.upstreamWire, mode: opts.mode,
      question: this.question, startedAt: Date.now(), firstAt: null, endedAt: null,
      status: 'waiting', error: null, blocks: [], chars: 0, truncated: false,
    })
    attempts.set(id, a)
    evictOverflowAttempts()
    emit({ t: 'add', item: a.view() })
    return a
  }
  end(): void {
    requests.delete(this.init.requestId)
  }
}

export class LiveAttempt {
  /** 带 key 的块（工具调用、Anthropic 内容块）→ 块序号 */
  private keyed = new Map<string, number>()
  private lastKey: string | null = null
  /** Gemini 流式工具参数：上一个片段的 jsonPath，用于续写字符串 */
  private lastPath: string | null = null
  private ended = false
  private retainTimer: ReturnType<typeof setTimeout> | null = null
  constructor(private v: LiveAttemptView) {}

  get isEnded(): boolean {
    return this.ended
  }

  cancelRetention(): void {
    if (this.retainTimer) {
      clearTimeout(this.retainTimer)
      this.retainTimer = null
    }
  }

  view(): LiveAttemptView {
    return { ...this.v, blocks: this.v.blocks.map(b => ({ ...b })) }
  }

  private patch(patch: Partial<LiveAttemptView>): void {
    Object.assign(this.v, patch)
    emit({ t: 'patch', id: this.v.id, patch })
  }

  /** 追加内容：带 key 时归入同 key 的块，否则接在同类的最后一块后面 */
  append(kind: LiveBlockKind, text: string, opts: { key?: string; name?: string } = {}): void {
    if (this.ended) return
    if (!text && !(opts.key && opts.name)) return
    const limit = listeners.size > 0 ? MAX_CHARS : IDLE_MAX_CHARS
    if (this.v.chars >= limit) {
      if (!this.v.truncated) this.patch({ truncated: true })
      return
    }
    const blocks = this.v.blocks
    let i: number
    if (opts.key !== undefined && this.keyed.has(opts.key)) {
      i = this.keyed.get(opts.key)!
      if (opts.name && !blocks[i].name) {
        blocks[i].name = opts.name
        emit({ t: 'block', id: this.v.id, i, kind: blocks[i].kind, name: opts.name })
      }
    } else if (opts.key === undefined && blocks.length && blocks[blocks.length - 1].kind === kind && this.lastKey === null) {
      i = blocks.length - 1
    } else {
      i = blocks.push({ kind, text: '', ...(opts.name ? { name: opts.name } : {}) }) - 1
      if (opts.key !== undefined) this.keyed.set(opts.key, i)
      emit({ t: 'block', id: this.v.id, i, kind, ...(opts.name ? { name: opts.name } : {}) })
    }
    this.lastKey = opts.key ?? null
    if (!text) return
    const room = limit - this.v.chars
    const part = text.length > room ? text.slice(0, room) : text
    blocks[i].text += part
    this.v.chars += part.length
    emit({ t: 'text', id: this.v.id, i, s: part })
    if (this.v.firstAt === null) this.patch({ firstAt: Date.now(), status: 'streaming' })
    if (part.length < text.length && !this.v.truncated) this.patch({ truncated: true })
  }

  /** 流式：喂入一个已解析的上游事件 */
  feed(data: any, event: string | null): void {
    if (this.ended || !data || typeof data !== 'object' || data.error) return
    try {
      switch (this.v.upstreamWire) {
        case 'openai': return this.feedOpenAI(data)
        case 'anthropic': return this.feedAnthropic(data, event)
        case 'responses': return this.feedResponses(data, event)
        case 'gemini': return this.feedGemini(data)
      }
    } catch {}
  }

  /** 非流式：喂入完整响应体 */
  body(json: any): void {
    if (this.ended || !json || typeof json !== 'object') return
    try {
      switch (this.v.upstreamWire) {
        case 'openai':
          for (const c of json.choices || []) {
            const m = c.message || {}
            this.append('thinking', str(m.reasoning_content) || str(m.reasoning))
            this.append('text', typeof m.content === 'string' ? m.content : contentToText(m.content))
            this.append('refusal', str(m.refusal))
            for (const [n, tc] of (m.tool_calls || []).entries()) {
              this.append('tool', toolArgs(tc.function?.arguments), { key: `tc${n}`, name: tc.function?.name || 'tool' })
            }
          }
          return
        case 'anthropic':
          for (const [n, b] of (json.content || []).entries()) this.anthropicBlock(n, b, true)
          return
        case 'responses':
          for (const [n, item] of (json.output || []).entries()) this.responsesItem(n, item, true)
          return
        case 'gemini':
          this.feedGemini(json)
      }
    } catch {}
  }

  private feedOpenAI(data: any): void {
    for (const c of data.choices || []) {
      const d = c.delta || {}
      this.append('thinking', str(d.reasoning_content) || str(d.reasoning))
      this.append('text', str(d.content))
      this.append('refusal', str(d.refusal))
      for (const tc of d.tool_calls || []) {
        this.append('tool', str(tc.function?.arguments), { key: `tc${tc.index ?? 0}`, name: tc.function?.name })
      }
    }
  }

  private anthropicBlock(index: number, b: any, full: boolean): void {
    const key = `b${index}`
    switch (b?.type) {
      case 'text': return this.append('text', str(b.text), { key })
      case 'thinking': return this.append('thinking', str(b.thinking), { key })
      case 'redacted_thinking': return this.append('thinking', '（已加密的思考内容）', { key })
      case 'tool_use':
      case 'server_tool_use':
      case 'mcp_tool_use':
        return this.append('tool', full && b.input ? safeJson(b.input) : '', { key, name: b.name || b.type })
      default:
        if (b?.type) return this.append('tool', full ? safeJson(b) : '', { key, name: b.type })
    }
  }

  private feedAnthropic(data: any, event: string | null): void {
    const type = data.type || event
    if (type === 'content_block_start') this.anthropicBlock(data.index ?? 0, data.content_block, false)
    else if (type === 'content_block_delta') {
      const d = data.delta || {}
      const key = `b${data.index ?? 0}`
      if (d.type === 'text_delta') this.append('text', str(d.text), { key })
      else if (d.type === 'thinking_delta') this.append('thinking', str(d.thinking), { key })
      else if (d.type === 'input_json_delta') this.append('tool', str(d.partial_json), { key })
    }
  }

  private responsesItem(index: number, item: any, full: boolean): void {
    const key = `o${index}`
    switch (item?.type) {
      case 'message':
        if (!full) return
        for (const p of item.content || []) {
          if (p?.type === 'refusal') this.append('refusal', str(p.refusal))
          else this.append('text', str(p?.text), { key })
        }
        return
      case 'reasoning': {
        if (!full) return
        const text = [...(item.summary || []), ...(item.content || [])].map((p: any) => str(p?.text)).filter(Boolean).join('\n\n')
        return this.append('thinking', text || (item.encrypted_content ? '（已加密的思考内容）' : ''), { key })
      }
      case 'function_call':
        return this.append('tool', full ? toolArgs(item.arguments) : '', { key, name: item.name || 'function' })
      case 'custom_tool_call':
        return this.append('tool', full ? str(item.input) : '', { key, name: item.name || 'custom_tool' })
      default:
        if (item?.type) return this.append('tool', full ? safeJson(item) : '', { key, name: item.type })
    }
  }

  private feedResponses(data: any, event: string | null): void {
    const type = data.type || event
    const key = `o${data.output_index ?? 0}`
    switch (type) {
      case 'response.output_item.added': return this.responsesItem(data.output_index ?? 0, data.item, false)
      case 'response.output_text.delta': return this.append('text', str(data.delta), { key })
      case 'response.refusal.delta': return this.append('refusal', str(data.delta))
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        return this.append('thinking', str(data.delta), { key })
      case 'response.reasoning_summary_part.added':
        // 多段摘要之间空一行
        if (this.keyed.has(key)) this.append('thinking', '\n\n', { key })
        return
      case 'response.function_call_arguments.delta':
      case 'response.custom_tool_call_input.delta':
      case 'response.mcp_call_arguments.delta':
      case 'response.code_interpreter_call_code.delta':
        return this.append('tool', str(data.delta), { key })
      case 'response.image_generation_call.partial_image':
        return this.append('media', '图片生成中…', { key: `${key}img`, name: 'image' })
    }
  }

  private feedGemini(data: any): void {
    for (const cand of data.candidates || []) {
      for (const p of cand.content?.parts || []) {
        if (typeof p.text === 'string') this.append(p.thought === true ? 'thinking' : 'text', p.text)
        else if (p.functionCall) {
          const fc = p.functionCall
          if (fc.name) {
            // 新的函数调用（非流式参数时 args 一次给全）
            this.lastPath = null
            this.append('tool', fc.args ? safeJson(fc.args) : '', { key: `fc${this.v.blocks.length}`, name: fc.name })
          }
          for (const frag of Array.isArray(fc.partialArgs) ? fc.partialArgs : []) this.geminiFragment(frag)
        } else if (p.inlineData) this.append('media', `${p.inlineData.mimeType || '文件'}（${Math.round(String(p.inlineData.data || '').length * 0.75 / 1024)} KB）`, { key: `m${this.v.blocks.length}`, name: 'inline' })
        else if (p.executableCode) this.append('tool', str(p.executableCode.code), { key: `ec${this.v.blocks.length}`, name: 'executableCode' })
        else if (p.codeExecutionResult) this.append('tool', str(p.codeExecutionResult.output), { key: `cr${this.v.blocks.length}`, name: 'codeExecutionResult' })
      }
    }
  }

  /** Gemini 流式工具参数片段：显示为「路径 = 值」，同一字符串的续写直接接在后面 */
  private geminiFragment(frag: any): void {
    const last = this.v.blocks[this.v.blocks.length - 1]
    if (last?.kind !== 'tool') return
    const key = [...this.keyed.entries()].find(([, i]) => i === this.v.blocks.length - 1)?.[0]
    if (!key) return
    const path = String(frag?.jsonPath ?? '')
    const value = 'stringValue' in frag ? String(frag.stringValue)
      : 'numberValue' in frag ? String(frag.numberValue)
        : 'boolValue' in frag ? String(frag.boolValue) : 'null'
    if (path === this.lastPath && 'stringValue' in frag) this.append('tool', value, { key })
    else this.append('tool', `${last.text ? '\n' : ''}${path} = ${value}`, { key })
    this.lastPath = path
  }

  /** 尝试结束：成功传 null，失败传错误 */
  finish(error: unknown, message?: string): void {
    if (this.ended) return
    this.ended = true
    let status: LiveStatus = 'success'
    if (error != null) {
      status = 'error'
      if (error instanceof RequestStopped) {
        status = error.reason === 'race_lost' ? 'race_lost' : error.reason === 'client_cancel' ? 'cancelled' : error.reason === 'admin_abort' ? 'aborted' : 'error'
      }
    }
    Object.assign(this.v, { status, endedAt: Date.now(), error: status === 'success' ? null : (message || (error instanceof Error ? error.message : String(error))).slice(0, 2000) })
    emit({ t: 'patch', id: this.v.id, patch: { status: this.v.status, endedAt: this.v.endedAt, error: this.v.error } })
    this.retainTimer = setTimeout(() => {
      this.retainTimer = null
      attempts.delete(this.v.id)
      emit({ t: 'remove', id: this.v.id })
    }, RETAIN_MS)
    this.retainTimer.unref?.()
    evictOverflowAttempts()
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function toolArgs(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : safeJson(v)
}
