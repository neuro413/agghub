import { randomBytes } from 'node:crypto'
import type { Channel } from '../types'
import { contentToText } from '../convert/ir'
import type { ChunkTransform } from './pseudoThinking'

/** 单个工具的规范信息（用于生成提示词、白名单校验与按 Schema 还原参数类型） */
export interface XmlToolSpec {
  name: string
  description: string
  parameters: any
  custom?: boolean
}

/** 单次请求的 XML 工具调用上下文 */
export interface XmlToolCallSession {
  /** 本次请求随机生成的唯一触发信号，避免与正文或代码撞车 */
  trigger: string
  /** 可用工具字典（工具名 → 规范） */
  tools: Map<string, XmlToolSpec>
  /** 是否允许调用工具（tool_choice !== 'none' && tools.size > 0） */
  allowCall: boolean
  /** 强制调用约束：'required' 表示必须调任一工具，其他字符串表示必须调指定工具 */
  requiredTool: 'required' | string | null
  /** 是否禁止并行调用（parallel_tool_calls === false） */
  singleOnly: boolean
}

export interface XmlParsedToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface XmlParseResult {
  calls: XmlParsedToolCall[]
  cleanedContent: string | null
  hadTrigger: boolean
  error: string | null
}

/** 内置纯 XML 工具调用系统提示词模板 */
export const DEFAULT_XML_TOOL_CALL_PROMPT = `你可以使用外部工具来辅助完成任务。

## 可用工具
{{TOOLS}}

## 工具调用协议（严格遵守）
当你需要调用工具时，必须先输出唯一触发信号 {{TRIGGER}}，紧接着输出如下纯 XML 结构：

{{TRIGGER}}
<function_calls>
<invoke name="工具名称">
<parameter name="参数名">参数值</parameter>
</invoke>
</function_calls>

规则说明：
1. 字符串类型参数直接原样写在 <parameter name="..."> 与 </parameter> 之间，无需对双引号或换行符做 JSON 转义。
2. number / integer / boolean 类型参数直接写字面值（如 42、true）；object / array 类型参数在标签内写合法 JSON。
3. 无参数工具直接写 <invoke name="工具名称"></invoke>。
4. 如需一次调用多个工具，可在同一个 <function_calls> 中连续放置多个 <invoke> 块。
5. 输出完 </function_calls> 后立即停止生成，不要自行编造 <tool_response> 或假设执行结果。
6. 如果不需要调用工具，请直接用自然语言回答，不要输出 {{TRIGGER}} 或 <function_calls>。{{TOOL_CHOICE}}`

/** 生成本次请求唯一的触发信号（长度固定 26 字符，高熵防正文碰撞） */
export function generateTriggerSignal(): string {
  return `<Function_${randomBytes(4).toString('hex')}_Start/>`
}

function genToolCallId(): string {
  return `call_${randomBytes(12).toString('hex')}`
}

/** 判断本次请求是否需要启用 XML 工具调用（渠道开启且请求带工具或历史含工具消息） */
export function shouldApplyXmlToolCall(channel: Channel, ir: any): boolean {
  if (!channel.xml_tool_call || !ir || typeof ir !== 'object') return false
  if (Array.isArray(ir.tools) && ir.tools.length > 0) return true
  if (Array.isArray(ir.functions) && ir.functions.length > 0) return true
  if (Array.isArray(ir.messages)) {
    for (const m of ir.messages) {
      if (!m || typeof m !== 'object') continue
      if (m.role === 'tool' || m.role === 'function') return true
      if (m.role === 'assistant' && ((Array.isArray(m.tool_calls) && m.tool_calls.length > 0) || m.function_call)) return true
    }
  }
  return false
}

// ── 工具定义抽取与提示词渲染 ──────────────────────────────

function extractToolSpecs(ir: any): Map<string, XmlToolSpec> {
  const map = new Map<string, XmlToolSpec>()
  if (Array.isArray(ir.tools)) {
    for (const t of ir.tools) {
      if (!t || typeof t !== 'object') continue
      if (t.type === 'function' && t.function?.name) {
        map.set(String(t.function.name), {
          name: String(t.function.name),
          description: typeof t.function.description === 'string' ? t.function.description : '',
          parameters: t.function.parameters && typeof t.function.parameters === 'object' ? t.function.parameters : { type: 'object', properties: {} },
        })
      } else if (t.type === 'custom' && t.name) {
        map.set(String(t.name), {
          name: String(t.name),
          description: typeof t.description === 'string' ? t.description : '',
          parameters: { type: 'object', properties: { input: { type: 'string', description: '工具输入文本' } }, required: ['input'] },
          custom: true,
        })
      }
    }
  }
  if (Array.isArray(ir.functions)) {
    for (const fn of ir.functions) {
      if (!fn || typeof fn !== 'object' || !fn.name || map.has(String(fn.name))) continue
      map.set(String(fn.name), {
        name: String(fn.name),
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      })
    }
  }
  return map
}

function parseToolChoice(ir: any): { allowCall: boolean; requiredTool: 'required' | string | null } {
  const tc = ir.tool_choice ?? ir.function_call
  if (tc === 'none') return { allowCall: false, requiredTool: null }
  if (tc === 'required') return { allowCall: true, requiredTool: 'required' }
  if (tc && typeof tc === 'object') {
    const name = tc.function?.name || tc.name
    if (typeof name === 'string' && name.trim()) return { allowCall: true, requiredTool: name.trim() }
  }
  return { allowCall: true, requiredTool: null }
}

function formatParamType(schema: any): string {
  if (!schema || typeof schema !== 'object') return 'any'
  if (Array.isArray(schema.type)) return schema.type.join(' | ')
  if (typeof schema.type === 'string') {
    if (schema.type === 'array' && schema.items?.type) return `array<${formatParamType(schema.items)}>`
    return schema.type
  }
  if (Array.isArray(schema.enum)) return 'enum'
  if (schema.oneOf || schema.anyOf) return 'union'
  return 'any'
}

function renderToolsSpec(tools: Map<string, XmlToolSpec>): string {
  const blocks: string[] = []
  for (const spec of tools.values()) {
    const lines: string[] = [`### ${spec.name}`]
    if (spec.description) lines.push(spec.description.trim())
    const props = spec.parameters?.properties && typeof spec.parameters.properties === 'object' ? spec.parameters.properties : {}
    const required = new Set<string>(Array.isArray(spec.parameters?.required) ? spec.parameters.required : [])
    const entries = Object.entries(props)
    if (entries.length === 0) {
      lines.push('参数：无')
    } else {
      lines.push('参数：')
      let hasComplex = false
      for (const [k, rawSchema] of entries) {
        const schema = rawSchema as any
        const typeStr = formatParamType(schema)
        if (typeStr.startsWith('object') || typeStr.startsWith('array') || schema?.properties || schema?.items) hasComplex = true
        const reqTag = required.has(k) ? '必填' : '可选'
        const enumPart = Array.isArray(schema?.enum) ? `，可选值: ${JSON.stringify(schema.enum)}` : ''
        const descPart = typeof schema?.description === 'string' && schema.description.trim() ? ` — ${schema.description.trim()}` : ''
        lines.push(`- ${k} (${typeStr}, ${reqTag}${enumPart})${descPart}`)
      }
      if (hasComplex) {
        lines.push(`完整参数 Schema：\`${JSON.stringify(spec.parameters)}\``)
      }
    }
    blocks.push(lines.join('\n'))
  }
  return blocks.join('\n\n')
}

function renderToolChoiceNote(session: XmlToolCallSession): string {
  const notes: string[] = []
  if (session.requiredTool === 'required') {
    notes.push('本轮必须至少调用一个可用工具，不得跳过工具调用。')
  } else if (typeof session.requiredTool === 'string') {
    notes.push(`本轮必须调用工具 "${session.requiredTool}"。`)
  }
  if (session.singleOnly) {
    notes.push('本轮每次只允许调用单个工具（<function_calls> 内只能有一个 <invoke>）。')
  }
  return notes.length ? `\n\n## 本轮约束\n${notes.join('\n')}` : ''
}

function buildSystemPrompt(session: XmlToolCallSession, customTemplate: string | null): string {
  const toolsText = renderToolsSpec(session.tools)
  const choiceNote = renderToolChoiceNote(session)
  const raw = customTemplate?.trim() ? customTemplate.trim() : DEFAULT_XML_TOOL_CALL_PROMPT
  const hasTriggerPlaceholder = raw.includes('{{TRIGGER}}')
  const hasToolsPlaceholder = raw.includes('{{TOOLS}}')
  let prompt = raw
    .replaceAll('{{TRIGGER}}', session.trigger)
    .replaceAll('{{TOOLS}}', toolsText)
    .replaceAll('{{TOOL_CHOICE}}', choiceNote)
  if (!hasTriggerPlaceholder && !prompt.includes(session.trigger)) {
    prompt += `\n\n调用工具前请输出触发信号：${session.trigger}`
  }
  if (!hasToolsPlaceholder) {
    prompt += `\n\n## 可用工具\n${toolsText}`
  }
  if (!raw.includes('{{TOOL_CHOICE}}') && choiceNote) {
    prompt += choiceNote
  }
  return prompt
}

// ── 历史消息转换（assistant.tool_calls / role:tool → 纯文本）──

function formatCallAsXml(name: string, rawArgs: string): string {
  let parsed: any = null
  try {
    parsed = JSON.parse(rawArgs || '{}')
  } catch {
    parsed = null
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed)
    if (!entries.length) return `<invoke name="${escapeAttr(name)}"></invoke>`
    const params = entries.map(([k, v]) => {
      const val = typeof v === 'string' ? v : JSON.stringify(v)
      return `<parameter name="${escapeAttr(k)}">${val}</parameter>`
    })
    return `<invoke name="${escapeAttr(name)}">\n${params.join('\n')}\n</invoke>`
  }
  return `<invoke name="${escapeAttr(name)}">\n<args_json>${rawArgs || '{}'}</args_json>\n</invoke>`
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function appendTextToContent(content: any, addition: string): any {
  if (!addition) return content
  if (content == null || content === '') return addition
  if (typeof content === 'string') return `${content}\n\n${addition}`
  if (Array.isArray(content)) {
    const parts = content.slice()
    const last = parts[parts.length - 1]
    if (last && last.type === 'text') {
      parts[parts.length - 1] = { ...last, text: last.text ? `${last.text}\n\n${addition}` : addition }
    } else {
      parts.push({ type: 'text', text: addition })
    }
    return parts
  }
  return addition
}

function mergeContents(a: any, b: any): any {
  if (a == null || a === '') return b
  if (b == null || b === '') return a
  if (typeof a === 'string' && typeof b === 'string') return `${a}\n\n${b}`
  const toParts = (c: any): any[] => {
    if (typeof c === 'string') return [{ type: 'text', text: c }]
    if (Array.isArray(c)) return c.slice()
    return []
  }
  const left = toParts(a)
  const right = toParts(b)
  if (left.length && right.length && left[left.length - 1]?.type === 'text' && right[0]?.type === 'text') {
    left[left.length - 1] = {
      ...left[left.length - 1],
      text: `${left[left.length - 1].text || ''}\n\n${right[0].text || ''}`,
    }
    return [...left, ...right.slice(1)]
  }
  return [...left, ...right]
}

function convertHistoryMessages(messages: any[]): any[] {
  // 先索引历史工具调用，方便在 tool 结果里补全工具名称提升上下文理解
  const callIndex = new Map<string, { name: string; arguments: string }>()
  for (const m of messages) {
    if (m?.role !== 'assistant') continue
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = tc?.id
        const name = tc?.function?.name || tc?.custom?.name
        const args = tc?.function?.arguments ?? tc?.custom?.input ?? '{}'
        if (id && name) callIndex.set(String(id), { name: String(name), arguments: String(args) })
      }
    }
  }

  const converted: any[] = []
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.role === 'assistant' && ((Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) || raw.function_call)) {
      const invokes: string[] = []
      if (Array.isArray(raw.tool_calls)) {
        for (const tc of raw.tool_calls) {
          const name = tc?.function?.name || tc?.custom?.name
          if (!name) continue
          const args = tc?.type === 'custom'
            ? JSON.stringify({ input: tc?.custom?.input ?? tc?.function?.arguments ?? '' })
            : String(tc?.function?.arguments ?? '{}')
          invokes.push(formatCallAsXml(String(name), args))
        }
      } else if (raw.function_call?.name) {
        invokes.push(formatCallAsXml(String(raw.function_call.name), String(raw.function_call.arguments ?? '{}')))
      }
      const { tool_calls: _tc, function_call: _fc, ...rest } = raw
      const xmlBlock = invokes.length ? `<function_calls>\n${invokes.join('\n')}\n</function_calls>` : ''
      rest.content = appendTextToContent(rest.content, xmlBlock)
      converted.push(rest)
      continue
    }

    if (raw.role === 'tool' || raw.role === 'function') {
      const callId = raw.tool_call_id ? String(raw.tool_call_id) : ''
      const indexed = callId ? callIndex.get(callId) : undefined
      const name = String(raw.name || indexed?.name || 'tool')
      const attrs = [
        callId ? `id="${escapeAttr(callId)}"` : '',
        `name="${escapeAttr(name)}"`,
        raw.is_error ? 'status="error"' : '',
      ].filter(Boolean).join(' ')
      const textBody = contentToText(raw.content)
      const wrappedText = `<tool_response ${attrs}>\n${textBody}\n</tool_response>`
      // 若 tool 返回中混有图片等非文本 part，一并保留在 user 消息的 parts 中
      let userContent: any = wrappedText
      if (Array.isArray(raw.content)) {
        const nonText = raw.content.filter((p: any) => p && p.type !== 'text')
        if (nonText.length) userContent = [{ type: 'text', text: wrappedText }, ...nonText]
      }
      converted.push({ role: 'user', content: userContent })
      continue
    }

    converted.push(raw)
  }

  // 合并相邻的同角色 user / assistant 消息，避免 Gemini / Anthropic 等上游因连续相同 role 报错
  const merged: any[] = []
  for (const m of converted) {
    const prev = merged[merged.length - 1]
    if (prev && (m.role === 'user' || m.role === 'assistant') && prev.role === m.role) {
      prev.content = mergeContents(prev.content, m.content)
    } else {
      merged.push(m)
    }
  }
  return merged
}

function injectSystemPrompt(messages: any[], prompt: string): any[] {
  if (!prompt) return messages
  const out = messages.slice()
  const sysIdx = out.findIndex(m => m?.role === 'system' || m?.role === 'developer')
  if (sysIdx >= 0) {
    out[sysIdx] = { ...out[sysIdx], content: appendTextToContent(out[sysIdx].content, prompt) }
  } else {
    out.unshift({ role: 'system', content: prompt })
  }
  return out
}

/**
 * 出向改写：把 IR 中的 tools / tool_choice 与历史工具消息转换为纯文本 XML 协议。
 * 注意：应在 applyPreprocess（含 tool_filter_rules）之后调用，确保只暴露过滤后的工具。
 */
export function applyXmlToolCallRequest(
  ir: any,
  channel: Channel,
  existingSession?: XmlToolCallSession,
  retryMessages?: any[],
): XmlToolCallSession | null {
  if (!shouldApplyXmlToolCall(channel, ir) && !existingSession) return null
  const session: XmlToolCallSession = existingSession ?? (() => {
    const tools = extractToolSpecs(ir)
    const { allowCall, requiredTool } = parseToolChoice(ir)
    return {
      trigger: generateTriggerSignal(),
      tools,
      allowCall: allowCall && tools.size > 0,
      requiredTool: allowCall && tools.size > 0 ? requiredTool : null,
      singleOnly: ir.parallel_tool_calls === false,
    }
  })()

  let messages = Array.isArray(ir.messages) ? convertHistoryMessages(ir.messages) : []
  if (session.allowCall) {
    const prompt = buildSystemPrompt(session, channel.xml_tool_call_prompt)
    messages = injectSystemPrompt(messages, prompt)
  } else if (ir.tool_choice === 'none' || ir.function_call === 'none') {
    messages = injectSystemPrompt(messages, '本轮禁止调用任何工具，请直接用自然语言回复用户。')
  }

  if (retryMessages?.length) {
    for (const rm of retryMessages) {
      const prev = messages[messages.length - 1]
      if (prev && prev.role === rm.role && (rm.role === 'user' || rm.role === 'assistant')) {
        prev.content = mergeContents(prev.content, rm.content)
      } else {
        messages.push(rm)
      }
    }
  }

  ir.messages = messages
  delete ir.tools
  delete ir.tool_choice
  delete ir.parallel_tool_calls
  delete ir.functions
  delete ir.function_call
  return session
}

// ── 响应解析（纯 XML + Schema 类型还原 + 多级兜底 + <think> 隔离）──

interface Range { start: number; end: number }

function findThinkRanges(text: string): Range[] {
  const ranges: Range[] = []
  const openRe = /<think>/gi
  const closeRe = /<\/think>/gi
  let pos = 0
  while (pos < text.length) {
    openRe.lastIndex = pos
    const openMatch = openRe.exec(text)
    if (!openMatch) break
    closeRe.lastIndex = openMatch.index + openMatch[0].length
    const closeMatch = closeRe.exec(text)
    if (closeMatch) {
      ranges.push({ start: openMatch.index, end: closeMatch.index + closeMatch[0].length })
      pos = closeMatch.index + closeMatch[0].length
    } else {
      ranges.push({ start: openMatch.index, end: text.length })
      break
    }
  }
  return ranges
}

function indexOutsideRanges(text: string, needle: string, ranges: Range[], fromIndex = 0): number {
  let idx = text.indexOf(needle, fromIndex)
  while (idx >= 0) {
    const hit = ranges.find(r => idx >= r.start && idx < r.end)
    if (!hit) return idx
    idx = text.indexOf(needle, hit.end)
  }
  return -1
}

function unwrapCdataAndOuterNewline(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw)
  let s = cdata ? cdata[1] : raw
  // 常见多行写法 <parameter name="code">\n...\n</parameter>：仅剥离紧贴开闭标签的一层换行，保留内部所有缩进与空行
  if (/^\r?\n/.test(s) && /\r?\n$/.test(s)) {
    s = s.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  }
  return s
}

function tryParseJson(raw: string): { ok: true; value: any } | { ok: false } {
  const trimmed = raw.trim()
  try { return { ok: true, value: JSON.parse(trimmed) } } catch {}
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenced) {
    try { return { ok: true, value: JSON.parse(fenced[1].trim()) } } catch {}
  }
  return { ok: false }
}

/** 按工具 JSON Schema 自动还原参数类型，字符串类型原样保留 */
function coerceParamValue(raw: string, propSchema: any): { value: any; error?: string } {
  const unwrapped = unwrapCdataAndOuterNewline(raw)
  if (!propSchema || typeof propSchema !== 'object') return { value: unwrapped }
  const types = Array.isArray(propSchema.type) ? propSchema.type : typeof propSchema.type === 'string' ? [propSchema.type] : []
  if (!types.length || types.includes('string')) {
    // 若同时允许 object/array 且内容明显是 JSON 对象/数组，尝试解析；纯 string 绝不误转
    if (types.length === 1 && types[0] === 'string') return { value: unwrapped }
  }
  const trimmed = unwrapped.trim()
  if (types.includes('null') && trimmed === 'null') return { value: null }
  if (types.includes('boolean')) {
    if (trimmed === 'true') return { value: true }
    if (trimmed === 'false') return { value: false }
  }
  if (types.includes('integer') || types.includes('number')) {
    if (trimmed !== '' && Number.isFinite(Number(trimmed))) {
      const n = Number(trimmed)
      if (!types.includes('integer') || Number.isInteger(n)) return { value: n }
    }
  }
  if (types.includes('object') || types.includes('array')) {
    const parsed = tryParseJson(trimmed)
    if (parsed.ok) {
      if (types.includes('array') && Array.isArray(parsed.value)) return { value: parsed.value }
      if (types.includes('object') && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) return { value: parsed.value }
      if (!types.includes('string')) return { value: parsed.value }
    } else if (!types.includes('string')) {
      return { value: unwrapped, error: `参数 JSON 格式无效` }
    }
  }
  return { value: unwrapped }
}

function unescapeAttr(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

interface ExtractCallsResult {
  calls: XmlParsedToolCall[]
  errors: string[]
}

function extractInvokeCalls(xml: string, session: XmlToolCallSession): ExtractCallsResult {
  const calls: XmlParsedToolCall[] = []
  const errors: string[] = []
  // 匹配 <invoke name="...">...</invoke> 或自闭合 <invoke name="..." />，也容错最后一个未闭合的 <invoke>
  const invokeRe = /<invoke\s+[^>]*?name=(?:"([^"]+)"|'([^']+)'|([^\s/>]+))[^>]*?(?:\/>|>([\s\S]*?)(?:<\/invoke>|(?=<invoke\b)|$))/gi
  let match: RegExpExecArray | null
  while ((match = invokeRe.exec(xml)) !== null) {
    const name = unescapeAttr((match[1] ?? match[2] ?? match[3] ?? '').trim())
    const body = match[4] ?? ''
    if (!name) continue
    const spec = session.tools.get(name)
    if (session.tools.size > 0 && !spec) {
      errors.push(`未知工具名 "${name}"`)
      continue
    }
    const argsObj: Record<string, any> = {}
    const paramRe = /<parameter\s+[^>]*?name=(?:"([^"]+)"|'([^']+)'|([^\s/>]+))[^>]*>([\s\S]*?)<\/parameter>/gi
    let pMatch: RegExpExecArray | null
    let foundParam = false
    let paramError: string | null = null
    while ((pMatch = paramRe.exec(body)) !== null) {
      foundParam = true
      const key = unescapeAttr((pMatch[1] ?? pMatch[2] ?? pMatch[3] ?? '').trim())
      const rawVal = pMatch[4]
      const propSchema = spec?.parameters?.properties?.[key]
      const coerced = coerceParamValue(rawVal, propSchema)
      if (coerced.error) paramError = `工具 "${name}" 的参数 "${key}" ${coerced.error}`
      argsObj[key] = coerced.value
    }
    if (!foundParam && body.trim()) {
      // 兼容模型在 <invoke> 内写了 <args_json> / <arguments> 或直接写了 JSON 对象
      const jsonTag = /<(?:args_json|arguments)>([\s\S]*?)<\/(?:args_json|arguments)>/i.exec(body)
      const candidate = jsonTag ? jsonTag[1] : body
      const parsed = tryParseJson(candidate)
      if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        Object.assign(argsObj, parsed.value)
      } else if (jsonTag) {
        errors.push(`工具 "${name}" 的参数 JSON 解析失败`)
        continue
      }
    }
    if (paramError) errors.push(paramError)
    calls.push({ id: genToolCallId(), type: 'function', function: { name, arguments: JSON.stringify(argsObj) } })
  }
  return { calls, errors }
}

/** 兜底解析 Toolify 风格 <function_call><tool>...</tool><args_json>...</args_json></function_call> */
function extractLegacyFunctionCalls(xml: string, session: XmlToolCallSession): ExtractCallsResult {
  const calls: XmlParsedToolCall[] = []
  const errors: string[] = []
  const re = /<function_call>([\s\S]*?)<\/function_call>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    const body = match[1]
    const toolMatch = /<(?:tool|name)>([\s\S]*?)<\/(?:tool|name)>/i.exec(body)
    const name = toolMatch ? toolMatch[1].trim() : ''
    if (!name) continue
    const spec = session.tools.get(name)
    if (session.tools.size > 0 && !spec) {
      errors.push(`未知工具名 "${name}"`)
      continue
    }
    let argsObj: Record<string, any> = {}
    const argsJsonMatch = /<(?:args_json|arguments|args)>([\s\S]*?)<\/(?:args_json|arguments|args)>/i.exec(body)
    if (argsJsonMatch) {
      const inner = argsJsonMatch[1].trim()
      const parsed = tryParseJson(inner)
      if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        argsObj = parsed.value
      } else {
        // 也支持 <args><key>val</key></args> 子标签
        const subRe = /<([a-zA-Z_][\w.-]*)>([\s\S]*?)<\/\1>/g
        let sub: RegExpExecArray | null
        let hitSub = false
        while ((sub = subRe.exec(inner)) !== null) {
          hitSub = true
          const coerced = coerceParamValue(sub[2], spec?.parameters?.properties?.[sub[1]])
          argsObj[sub[1]] = coerced.value
        }
        if (!hitSub && inner) {
          errors.push(`工具 "${name}" 的参数解析失败`)
          continue
        }
      }
    }
    calls.push({ id: genToolCallId(), type: 'function', function: { name, arguments: JSON.stringify(argsObj) } })
  }
  return { calls, errors }
}

/** 兜底解析 Hermes / Qwen 风格 <tool_call>{"name":"...","arguments":{...}}</tool_call> */
function extractToolCallTags(xml: string, session: XmlToolCallSession): ExtractCallsResult {
  const calls: XmlParsedToolCall[] = []
  const errors: string[] = []
  const re = /<tool_call>([\s\S]*?)<\/tool_call>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    const inner = match[1].trim()
    if (/<invoke\b/i.test(inner)) {
      const sub = extractInvokeCalls(inner, session)
      calls.push(...sub.calls)
      errors.push(...sub.errors)
      continue
    }
    const parsed = tryParseJson(inner)
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
      errors.push('<tool_call> 内部不是合法 JSON')
      continue
    }
    const items = Array.isArray(parsed.value) ? parsed.value : [parsed.value]
    for (const item of items) {
      const name = typeof item?.name === 'string' ? item.name.trim() : typeof item?.function?.name === 'string' ? item.function.name.trim() : ''
      if (!name) continue
      if (session.tools.size > 0 && !session.tools.has(name)) {
        errors.push(`未知工具名 "${name}"`)
        continue
      }
      let args: any = item.arguments ?? item.parameters ?? item.function?.arguments ?? {}
      if (typeof args === 'string') {
        const p = tryParseJson(args)
        args = p.ok && p.value && typeof p.value === 'object' ? p.value : {}
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
      calls.push({ id: genToolCallId(), type: 'function', function: { name, arguments: JSON.stringify(args) } })
    }
  }
  return { calls, errors }
}

function extractAnyCalls(block: string, session: XmlToolCallSession): ExtractCallsResult {
  const r1 = extractInvokeCalls(block, session)
  if (r1.calls.length) return r1
  const r2 = extractLegacyFunctionCalls(block, session)
  if (r2.calls.length) return r2
  const r3 = extractToolCallTags(block, session)
  if (r3.calls.length) return r3
  return { calls: [], errors: [...r1.errors, ...r2.errors, ...r3.errors] }
}

/** 清理剥离工具块后的残留文本（顺带清除包裹工具块的空 Markdown 代码围栏） */
function stripRangeFromText(text: string, start: number, end: number): string | null {
  let before = text.slice(0, start)
  let after = text.slice(end)
  // 如果工具块外面包着 ```xml ... ```，连同空围栏一起剥离
  const openFence = /\n?```(?:xml)?[ \t]*\r?\n?$/i.exec(before)
  const closeFence = /^\r?\n?```[ \t]*\r?\n?/.exec(after)
  if (openFence && closeFence) {
    before = before.slice(0, openFence.index)
    after = after.slice(closeFence[0].length)
  }
  const combined = `${before.trimEnd()}${before.trimEnd() && after.trimStart() ? '\n\n' : ''}${after.trimStart()}`.trim()
  return combined || null
}

/**
 * 从模型纯文本回复中解析 XML 工具调用。
 * 优先级：1. 本次请求随机触发信号 + XML → 2. <function_calls> 兜底 → 3. <tool_call> 兜底。
 * 所有匹配均自动避开 <think>...</think> 思考块，兜底格式严格校验工具名白名单以防误触发。
 */
export function parseXmlToolCalls(text: string, session: XmlToolCallSession): XmlParseResult {
  if (!text || !session.allowCall) {
    return { calls: [], cleanedContent: text || null, hadTrigger: false, error: null }
  }
  const thinkRanges = findThinkRanges(text)

  // L1：命中本次请求的唯一触发信号
  const trigIdx = indexOutsideRanges(text, session.trigger, thinkRanges)
  if (trigIdx >= 0) {
    const afterTrig = trigIdx + session.trigger.length
    const closeFc = text.indexOf('</function_calls>', afterTrig)
    const closeTc = closeFc < 0 ? text.indexOf('</tool_call>', afterTrig) : -1
    const blockEnd = closeFc >= 0
      ? closeFc + '</function_calls>'.length
      : closeTc >= 0
        ? closeTc + '</tool_call>'.length
        : text.length
    const slice = text.slice(afterTrig, blockEnd)
    const extracted = extractAnyCalls(slice, session)
    const calls = session.singleOnly ? extracted.calls.slice(0, 1) : extracted.calls
    if (calls.length > 0) {
      return {
        calls,
        cleanedContent: stripRangeFromText(text, trigIdx, blockEnd),
        hadTrigger: true,
        error: extracted.errors.length ? extracted.errors.join('；') : null,
      }
    }
    return {
      calls: [],
      cleanedContent: text,
      hadTrigger: true,
      error: extracted.errors.length ? extracted.errors.join('；') : '检测到触发信号但未解析出合法的 XML 工具调用',
    }
  }

  // L2：无触发信号时的 <function_calls>...</function_calls> 兜底（严格白名单校验）
  const fcOpenIdx = indexOutsideRanges(text, '<function_calls>', thinkRanges)
  if (fcOpenIdx >= 0) {
    const fcCloseIdx = text.indexOf('</function_calls>', fcOpenIdx + '<function_calls>'.length)
    const blockEnd = fcCloseIdx >= 0 ? fcCloseIdx + '</function_calls>'.length : text.length
    const extracted = extractAnyCalls(text.slice(fcOpenIdx, blockEnd), session)
    const calls = session.singleOnly ? extracted.calls.slice(0, 1) : extracted.calls
    if (calls.length > 0 && extracted.errors.length === 0) {
      return {
        calls,
        cleanedContent: stripRangeFromText(text, fcOpenIdx, blockEnd),
        hadTrigger: false,
        error: null,
      }
    }
  }

  // L3：无触发信号时的 <tool_call>...</tool_call> 兜底（支持连续多个，严格白名单校验）
  const tcFirst = indexOutsideRanges(text, '<tool_call>', thinkRanges)
  if (tcFirst >= 0) {
    const tcLastClose = text.lastIndexOf('</tool_call>')
    if (tcLastClose > tcFirst) {
      const blockEnd = tcLastClose + '</tool_call>'.length
      const extracted = extractToolCallTags(text.slice(tcFirst, blockEnd), session)
      const calls = session.singleOnly ? extracted.calls.slice(0, 1) : extracted.calls
      if (calls.length > 0 && extracted.errors.length === 0) {
        return {
          calls,
          cleanedContent: stripRangeFromText(text, tcFirst, blockEnd),
          hadTrigger: false,
          error: null,
        }
      }
    }
  }

  return { calls: [], cleanedContent: text, hadTrigger: false, error: null }
}

/** 诊断是否需要触发“解析失败自动重试”；正常纯文本回答返回 null */
export function diagnoseXmlRetryReason(result: XmlParseResult, session: XmlToolCallSession): string | null {
  if (!session.allowCall) return null
  if (result.hadTrigger && result.calls.length === 0) {
    return result.error || '输出了触发信号但未包含合法的 XML 工具调用'
  }
  if (result.hadTrigger && result.error) {
    return result.error
  }
  if (session.requiredTool === 'required' && result.calls.length === 0) {
    return '本轮要求必须调用至少一个可用工具，但回复中未检测到有效的工具调用'
  }
  if (typeof session.requiredTool === 'string' && session.requiredTool !== 'required') {
    if (!result.calls.some(c => c.function.name === session.requiredTool)) {
      return `本轮要求必须调用工具 "${session.requiredTool}"，但未检测到对该工具的有效调用`
    }
  }
  return null
}

/** 构造失败纠错重试用的追加消息（assistant 原错回复 + user 纠错提示） */
export function buildXmlRetryMessages(rawAssistantText: string, reason: string, session: XmlToolCallSession): any[] {
  const names = [...session.tools.keys()].join(', ')
  return [
    { role: 'assistant', content: rawAssistantText || '(空回复)' },
    {
      role: 'user',
      content: `你上一条回复中的工具调用格式校验失败（原因：${reason}）。请严格按以下格式重新输出，可用工具为：[${names}]：\n\n${session.trigger}\n<function_calls>\n<invoke name="工具名称">\n<parameter name="参数名">参数值</parameter>\n</invoke>\n</function_calls>\n\n输出完 </function_calls> 后立即停止。`,
    },
  ]
}

/** 非流式 / 假流式 IR 响应改写 */
export function applyXmlToolCallResponse(
  irResp: any,
  session: XmlToolCallSession,
): { ir: any; result: XmlParseResult; rawText: string; retryReason: string | null } {
  const choice = irResp?.choices?.[0]
  const msg = choice?.message
  const rawText = typeof msg?.content === 'string' ? msg.content : contentToText(msg?.content)
  if (!msg || !session.allowCall) {
    const empty: XmlParseResult = { calls: [], cleanedContent: rawText || null, hadTrigger: false, error: null }
    return { ir: irResp, result: empty, rawText, retryReason: null }
  }
  const result = parseXmlToolCalls(rawText, session)
  const retryReason = diagnoseXmlRetryReason(result, session)
  if (!result.calls.length) {
    return { ir: irResp, result, rawText, retryReason }
  }
  const newMsg: any = {
    ...msg,
    content: result.cleanedContent,
    tool_calls: result.calls,
  }
  const newChoice = {
    ...choice,
    message: newMsg,
    finish_reason: !choice.finish_reason || choice.finish_reason === 'stop' ? 'tool_calls' : choice.finish_reason,
  }
  return {
    ir: { ...irResp, choices: [newChoice, ...(irResp.choices || []).slice(1)] },
    result,
    rawText,
    retryReason,
  }
}

// ── 流式状态机（ChunkTransform）────────────────────────────

/** 计算缓冲区前部可安全实时吐出的长度（排除末尾可能是任意候选标记前缀的部分） */
function safeEmitLenMulti(buf: string, needles: string[]): number {
  let keep = 0
  for (const needle of needles) {
    const maxK = Math.min(needle.length - 1, buf.length)
    for (let k = maxK; k > keep; k--) {
      if (buf.endsWith(needle.slice(0, k))) {
        keep = k
        break
      }
    }
  }
  return buf.length - keep
}

/** 流式捕获上限（防止异常未闭合标签把内存撑爆） */
const MAX_CAPTURE_CHARS = 2 * 1024 * 1024

export function createXmlToolCallTransform(session: XmlToolCallSession): ChunkTransform {
  const markers = [session.trigger, '<function_calls>', '<tool_call>', '<think>']
  let buf = ''
  let state: 'normal' | 'think' | 'capturing' = 'normal'
  let captureKind: 'trigger' | 'function_calls' | 'tool_call' = 'trigger'
  let captureBuf = ''
  let shell: any = null
  let toolIndex = 0
  let emittedTools = false

  const wrapDelta = (base: any, delta: any): any => ({
    ...base,
    choices: [{ ...(base.choices?.[0] || {}), delta, finish_reason: null }],
  })

  const emitCalls = (calls: XmlParsedToolCall[], base: any, out: any[]): void => {
    for (const call of calls) {
      out.push(wrapDelta(base, {
        tool_calls: [{
          index: toolIndex++,
          id: call.id,
          type: 'function',
          function: { name: call.function.name, arguments: call.function.arguments },
        }],
      }))
      emittedTools = true
    }
  }

  const flushCapture = (base: any, out: any[]): void => {
    if (!captureBuf) return
    const parsed = parseXmlToolCalls(captureBuf, session)
    if (parsed.calls.length > 0) {
      if (parsed.cleanedContent) out.push(wrapDelta(base, { content: parsed.cleanedContent }))
      emitCalls(parsed.calls, base, out)
    } else {
      // 未命中合法工具（如兜底标签只是普通聊天示例代码），原样透传绝不吞字
      out.push(wrapDelta(base, { content: captureBuf }))
    }
    captureBuf = ''
    state = 'normal'
  }

  const processBuffer = (base: any, out: any[]): void => {
    for (;;) {
      if (state === 'think') {
        const closeIdx = buf.indexOf('</think>')
        if (closeIdx >= 0) {
          const end = closeIdx + '</think>'.length
          out.push(wrapDelta(base, { content: buf.slice(0, end) }))
          buf = buf.slice(end)
          state = 'normal'
          continue
        }
        const safe = safeEmitLenMulti(buf, ['</think>'])
        if (safe > 0) {
          out.push(wrapDelta(base, { content: buf.slice(0, safe) }))
          buf = buf.slice(safe)
        }
        return
      }

      if (state === 'capturing') {
        captureBuf += buf
        buf = ''
        const closeTag = captureKind === 'tool_call' ? '</tool_call>' : '</function_calls>'
        let closeIdx = captureBuf.indexOf(closeTag)
        let usedTag = closeTag
        if (closeIdx < 0 && captureKind === 'trigger') {
          const altIdx = captureBuf.indexOf('</tool_call>')
          if (altIdx >= 0) { closeIdx = altIdx; usedTag = '</tool_call>' }
        }
        if (closeIdx >= 0) {
          const end = closeIdx + usedTag.length
          const completed = captureBuf.slice(0, end)
          const rest = captureBuf.slice(end)
          captureBuf = completed
          flushCapture(base, out)
          if (rest) {
            buf = rest
            continue
          }
          return
        }
        if (captureBuf.length > MAX_CAPTURE_CHARS) {
          out.push(wrapDelta(base, { content: captureBuf }))
          captureBuf = ''
          state = 'normal'
        }
        return
      }

      // normal 状态：在 buf 中寻找最早出现的候选起始标记
      let earliest = -1
      let hitMarker = ''
      for (const m of markers) {
        const idx = buf.indexOf(m)
        if (idx >= 0 && (earliest < 0 || idx < earliest)) {
          earliest = idx
          hitMarker = m
        }
      }
      if (earliest >= 0) {
        if (earliest > 0) {
          out.push(wrapDelta(base, { content: buf.slice(0, earliest) }))
        }
        if (hitMarker === '<think>') {
          out.push(wrapDelta(base, { content: hitMarker }))
          buf = buf.slice(earliest + hitMarker.length)
          state = 'think'
          continue
        }
        captureKind = hitMarker === session.trigger ? 'trigger' : hitMarker === '<function_calls>' ? 'function_calls' : 'tool_call'
        captureBuf = hitMarker
        buf = buf.slice(earliest + hitMarker.length)
        state = 'capturing'
        continue
      }

      const safe = safeEmitLenMulti(buf, markers)
      if (safe > 0) {
        out.push(wrapDelta(base, { content: buf.slice(0, safe) }))
        buf = buf.slice(safe)
      }
      return
    }
  }

  const flushAll = (base: any): any[] => {
    const out: any[] = []
    if (state === 'capturing') {
      captureBuf += buf
      buf = ''
      flushCapture(base, out)
    } else if (buf) {
      out.push(wrapDelta(base, { content: buf }))
      buf = ''
    }
    return out
  }

  return {
    transform(chunk) {
      if (!session.allowCall) return [chunk]
      const choice = chunk?.choices?.[0]
      const delta = choice?.delta
      const fr = choice?.finish_reason
      const base = shell || chunk

      const out: any[] = []
      let handledContent = false
      if (delta && typeof delta.content === 'string' && delta.content) {
        handledContent = true
        shell = chunk
        // 若同一个 chunk 里还夹带了除 content 外的字段（如 role / reasoning_content），先保留发出
        const { content, ...restDelta } = delta
        if (Object.keys(restDelta).length) out.push(wrapDelta(chunk, restDelta))
        buf += content
        processBuffer(chunk, out)
      } else if (!fr) {
        if (!shell && choice) shell = chunk
        return [chunk]
      }

      if (fr) {
        out.push(...flushAll(shell || base))
        const nextDelta = handledContent ? {} : (delta || {})
        const nextFinish = emittedTools && fr === 'stop' ? 'tool_calls' : fr
        const patched = (handledContent || nextFinish !== fr)
          ? { ...chunk, choices: [{ ...choice, delta: nextDelta, finish_reason: nextFinish }, ...(chunk.choices || []).slice(1)] }
          : chunk
        out.push(patched)
      }
      return out
    },
    flush() {
      if (!session.allowCall) return []
      return flushAll(shell || {})
    },
  }
}
