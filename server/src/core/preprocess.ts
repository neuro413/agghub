import type { CallerScope, CallerSource, EntryFormat, PreprocessRule, Settings } from '../types'

export interface PreprocessMeta {
  entryFormat: EntryFormat
  channelId: number
  model: string
  /** 是否为同格式直通（决定操作 rawBody 还是 ir，且丢弃 thinking 仅对直通生效）*/
  passthrough: boolean
  /** 调用来源；缺省按 owner 处理（伪思考等内部判断不传） */
  source?: CallerSource
  /** 调用所用 Key id；owner 为 null / 缺省 */
  keyId?: number | null
}

const THINKING_TYPES = new Set(['thinking', 'redacted_thinking'])
const REDACTED_TYPES = new Set(['redacted_thinking'])
// 可做文本替换的内容块类型：Chat/Claude 的 text，Responses 的 input_text / output_text
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text'])

/**
 * 对 message.content（string 或 part 数组）里的文本应用替换函数，返回新结构（不 mutate 原 part）。
 * 文本被规则清空（原非空、替换后变空串）的文本块直接从数组移除：空 text 块会被 Claude 拒收，
 * 经中转转 Gemini 时还会变成缺少 data 字段的空 part（required oneof field 'data' must have one initialized field）。
 */
function transformContentText(content: any, fn: (s: string) => string): any {
  if (content == null) return content
  if (typeof content === 'string') return fn(content)
  if (Array.isArray(content)) {
    const out: any[] = []
    for (const p of content) {
      if (typeof p === 'string') {
        const text = fn(p)
        if (!(p && !text)) out.push(text)
      } else if (p && typeof p === 'object' && TEXT_PART_TYPES.has(p.type) && typeof p.text === 'string') {
        const text = fn(p.text)
        if (!(p.text && !text)) out.push({ ...p, text })
      } else {
        out.push(p)
      }
    }
    return out
  }
  return content
}

/** 数组正文被规则清空时补占位文本（沿用原文本块类型），避免上游拒绝空 content */
function ensureNonEmptyBlocks(blocks: any[], original: any[]): any[] {
  if (blocks.length) return blocks
  const sample = original.find((p) => p && typeof p === 'object' && TEXT_PART_TYPES.has(p.type))
  return [sample ? { ...sample, text: '...' } : { type: 'text', text: '...' }]
}

const regexCache = new Map<string, RegExp>()

/** 编译并缓存规则正则，避免每次请求重复构造 RegExp */
export function compileCachedRegex(pattern: string, flags: string): RegExp {
  const key = `${flags}\0${pattern}`
  let re = regexCache.get(key)
  if (!re) {
    re = new RegExp(pattern, flags)
    if (regexCache.size >= 500) regexCache.clear()
    regexCache.set(key, re)
  }
  return re
}

/** 过滤 Claude 消息的内容块；被清空的消息补占位文本，避免上游拒绝空 content。返回是否有改动。 */
function filterBlocks(target: any, keep: (block: any) => boolean): boolean {
  let changed = false
  for (const msg of target.messages || []) {
    if (!Array.isArray(msg?.content)) continue
    const filtered = msg.content.filter(keep)
    if (filtered.length !== msg.content.length) {
      msg.content = filtered.length ? filtered : [{ type: 'text', text: '...' }]
      changed = true
    }
  }
  return changed
}

/** 丢弃指定类型的思考块（仅对 anthropic 直通请求生效）；keepLast > 0 时保留最后 N 个。返回是否有改动。 */
function dropThinking(target: any, types: Set<string>, keepLast = 0): boolean {
  const blocks = (target.messages || []).flatMap((msg: any) => Array.isArray(msg?.content) ? msg.content : [])
  let remove = blocks.filter((b: any) => types.has(b?.type)).length - keepLast
  if (remove <= 0) return false
  return filterBlocks(target, b => !(types.has(b?.type) && remove-- > 0))
}

/** 规则通用限定范围（渠道 / 入口格式 / 模型 / 调用来源），PreprocessRule / ToolFilterRule / ParamRule 共用 */
export interface RuleScope extends CallerScope {
  channelIds?: number[]
  formats?: EntryFormat[]
  models?: string[]
}

/** 规则的渠道/入口格式/模型/调用来源过滤是否命中本次请求 */
export function ruleMatchesMeta(rule: RuleScope, meta: Pick<PreprocessMeta, 'entryFormat' | 'channelId' | 'model' | 'source' | 'keyId'>): boolean {
  if (rule.formats?.length && !rule.formats.includes(meta.entryFormat)) return false
  if (rule.channelIds?.length && !rule.channelIds.includes(meta.channelId)) return false
  if (rule.models?.length && !rule.models.includes(meta.model)) return false
  if (rule.sources?.length && !rule.sources.includes(meta.source ?? 'owner')) return false
  if (rule.keyIds?.length && (meta.keyId == null || !rule.keyIds.includes(meta.keyId))) return false
  return true
}

function applyRule(target: any, rule: PreprocessRule): boolean {
  const re = compileCachedRegex(rule.pattern, rule.flags || 'g')
  const replacement = rule.replacement
  let changed = false
  transformMessageText(target, rule, (s) => {
    re.lastIndex = 0
    const out = s.replace(re, replacement)
    if (out !== s) changed = true
    return out
  })
  return changed
}

/** 消息文本的角色 / 深度限定，提示词规则与正则包的正则步骤共用 */
export type TextScope = Pick<PreprocessRule, 'roles' | 'depth'>

/**
 * 按角色与深度遍历请求里的消息文本，逐段交给 apply 改写。
 * 遍历顺序只取决于请求结构，同一请求体上两次调用访问的文本段及其先后完全一致。
 */
export function transformMessageText(target: any, scope: TextScope, apply: (s: string) => string): void {
  const roles = scope.roles?.length ? new Set(scope.roles) : null

  // anthropic 直通的 top-level system 当作虚拟 role='system'（openai/ir 的 system 在 messages 内）
  if (target.system != null && (!roles || roles.has('system'))) {
    target.system = transformContentText(target.system, apply)
    // 文本被规则全部清空的系统提示直接删除，不留空串 / 空数组
    if (Array.isArray(target.system) ? !target.system.length : target.system === '') delete target.system
  }
  // responses 直通：instructions 视作 system；input 为字符串时视作单条 user
  if (typeof target.instructions === 'string' && (!roles || roles.has('system'))) {
    target.instructions = apply(target.instructions)
  }
  if (typeof target.input === 'string' && (!roles || roles.has('user'))) {
    target.input = apply(target.input)
  }

  // Chat / Claude 的 messages，或 Responses 的 input 项数组
  const list: any[] | null = Array.isArray(target.messages) ? target.messages : Array.isArray(target.input) ? target.input : null
  if (list) {
    const len = list.length
    const start = scope.depth && scope.depth > 0 ? Math.max(0, len - scope.depth) : 0
    for (let i = start; i < len; i++) {
      const msg = list[i]
      if (!msg) continue
      // Responses 的 function_call_output 相当于 Chat 的 tool 消息
      if (msg.type === 'function_call_output' || msg.type === 'custom_tool_call_output') {
        if (!roles || roles.has('tool')) msg.output = transformContentText(msg.output, apply)
        continue
      }
      const role = msg.role === 'developer' ? 'system' : msg.role
      if (!role) continue
      const selected = !roles || roles.has(role)
      // Claude 将工具结果放在 user.content 中，角色按文本节点的语义区分。
      if (Array.isArray(msg.content)) {
        const original = msg.content
        const out: any[] = []
        for (const part of original) {
          if (part?.type === 'tool_result') {
            if (!roles || roles.has('tool')) {
              const content = transformContentText(part.content, apply)
              out.push({ ...part, content: Array.isArray(content) ? ensureNonEmptyBlocks(content, part.content) : content })
            } else out.push(part)
          } else if (selected) {
            // 文本被清空的文本块已被 transformContentText 移除，不再写回
            out.push(...transformContentText([part], apply))
          } else out.push(part)
        }
        msg.content = original.length ? ensureNonEmptyBlocks(out, original) : out
      } else if (selected) {
        const out = transformContentText(msg.content, apply)
        msg.content = typeof msg.content === 'string' && msg.content && out === '' ? '...' : out
      }
    }
  }
}

// Responses 输入项里的工具调用及其结果，靠 call_id 配对
const RESPONSES_TOOL_ITEM_TYPES = new Set(['function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output'])

/** message.content（string 或 part 数组）里是否有文本命中，判断的文本范围与 transformContentText 一致 */
function contentMatches(content: any, hit: (s: string) => boolean): boolean {
  if (typeof content === 'string') return hit(content)
  if (!Array.isArray(content)) return false
  return content.some((p) => (typeof p === 'string' ? hit(p) : !!p && typeof p === 'object' && TEXT_PART_TYPES.has(p.type) && typeof p.text === 'string' && hit(p.text)))
}

/** 一条消息 / 输入项携带的工具调用 id：Chat 的 tool_calls 与 tool_call_id、Claude 的 tool_use / tool_result 块、Responses 的 call_id */
function toolIdsOf(msg: any): string[] {
  const ids: any[] = [msg.tool_call_id, msg.call_id]
  if (Array.isArray(msg.tool_calls)) for (const tc of msg.tool_calls) ids.push(tc?.id)
  if (Array.isArray(msg.content)) for (const b of msg.content) ids.push(b?.type === 'tool_use' ? b.id : b?.type === 'tool_result' ? b.tool_use_id : null)
  return ids.filter((id) => id != null)
}

/**
 * 清掉消息里 id 在 dead 中的工具调用 / 结果。
 * 返回 true 表示整条都该移除：它本身就是这样一个调用 / 结果，或清完后已没有可发送的内容。
 */
function stripDeadTools(msg: any, dead: Set<string>): boolean {
  if (!msg || typeof msg !== 'object') return false
  // Chat 的 tool 消息；Responses 的调用项与结果项
  if (msg.role === 'tool' && dead.has(msg.tool_call_id)) return true
  if (RESPONSES_TOOL_ITEM_TYPES.has(msg.type) && dead.has(msg.call_id)) return true
  // Chat 的 assistant.tool_calls
  if (Array.isArray(msg.tool_calls)) {
    const kept = msg.tool_calls.filter((tc: any) => !dead.has(tc?.id))
    if (kept.length !== msg.tool_calls.length) {
      if (kept.length) msg.tool_calls = kept
      else {
        delete msg.tool_calls
        if (msg.content == null || msg.content === '' || (Array.isArray(msg.content) && !msg.content.length)) return true
      }
    }
  }
  // Claude 的 tool_use / tool_result 块；清完只剩 thinking 的消息上游不接受，同样移除
  if (Array.isArray(msg.content)) {
    const kept = msg.content.filter((b: any) => !(b?.type === 'tool_use' && dead.has(b.id)) && !(b?.type === 'tool_result' && dead.has(b.tool_use_id)))
    if (kept.length !== msg.content.length) {
      if (kept.every((b: any) => THINKING_TYPES.has(b?.type))) return true
      msg.content = kept
    }
  }
  return false
}

/**
 * 移除模式：消息文本命中即整条移除（top-level system / instructions / 字符串 input 视作单条消息）。
 * 角色、深度与判断的文本范围同 applyRule；被移除内容带有工具调用 / 结果时，配对的另一半一并移除，避免上游因配对缺失拒绝请求。
 */
export function removeMatchedMessages(target: any, rule: Pick<PreprocessRule, 'pattern' | 'flags' | 'roles' | 'depth'>): boolean {
  const re = compileCachedRegex(rule.pattern, rule.flags || 'g')
  const roles = rule.roles?.length ? new Set(rule.roles) : null
  const on = (role: string): boolean => !roles || roles.has(role)
  const hit = (content: any): boolean => contentMatches(content, (s) => {
    re.lastIndex = 0
    return re.test(s)
  })

  let changed = false
  if (target.system != null && on('system') && hit(target.system)) { delete target.system; changed = true }
  if (typeof target.instructions === 'string' && on('system') && hit(target.instructions)) { delete target.instructions; changed = true }
  if (typeof target.input === 'string' && on('user') && hit(target.input)) { delete target.input; changed = true }

  const key = Array.isArray(target.messages) ? 'messages' : Array.isArray(target.input) ? 'input' : null
  if (!key) return changed
  const list: any[] = target[key]
  const removed = new Set<any>()
  // 失去配对的工具调用 id
  const dead = new Set<string>()
  const start = rule.depth && rule.depth > 0 ? Math.max(0, list.length - rule.depth) : 0
  for (let i = start; i < list.length; i++) {
    const msg = list[i]
    if (!msg) continue
    if (msg.type === 'function_call_output' || msg.type === 'custom_tool_call_output') {
      if (on('tool') && hit(msg.output)) removed.add(msg)
      continue
    }
    const role = msg.role === 'developer' ? 'system' : msg.role
    if (!role) continue
    if (!Array.isArray(msg.content)) {
      if (on(role) && hit(msg.content)) removed.add(msg)
      continue
    }
    // Claude 的 tool_result 块按 tool 角色单独判断，命中只移除这一个结果（连同对应的调用），同条消息的其余内容保留
    if (on(role) && hit(msg.content.filter((part: any) => part?.type !== 'tool_result'))) removed.add(msg)
    else if (on('tool')) {
      for (const part of msg.content) if (part?.type === 'tool_result' && part.tool_use_id != null && hit(part.content)) dead.add(part.tool_use_id)
    }
  }
  return dropMessages(target, removed, dead) || changed
}

/**
 * 从消息列表（Chat / Claude 的 messages，或 Responses 的 input 项数组）移除 removed 中的项，以及 id 在 dead 中的工具调用 / 结果；
 * 被移除内容带有的工具调用 / 结果，配对的另一半一并移除。返回是否有改动。
 */
export function dropMessages(target: any, removed: Set<any>, dead: Set<string> = new Set()): boolean {
  const key = Array.isArray(target.messages) ? 'messages' : Array.isArray(target.input) ? 'input' : null
  if (!key || (!removed.size && !dead.size)) return false
  for (const msg of removed) if (msg && typeof msg === 'object') for (const id of toolIdsOf(msg)) dead.add(id)

  const kept: any[] = []
  for (const msg of target[key]) {
    if (removed.has(msg) || (dead.size > 0 && stripDeadTools(msg, dead))) {
      // Responses 的 reasoning 项要紧跟它产出的输出项，后者移除时一并移除
      while (kept.length && kept[kept.length - 1]?.type === 'reasoning') kept.pop()
    } else kept.push(msg)
  }
  target[key] = kept
  return true
}

/** 收集所有命中的工具过滤规则，合并为一个黑名单集合 */
function collectBlockedTools(meta: PreprocessMeta, settings: Settings): Set<string> {
  const blocked = new Set<string>()
  for (const rule of settings.tool_filter_rules) {
    if (!rule.enabled || !rule.tools.length) continue
    if (!ruleMatchesMeta(rule, meta)) continue
    for (const t of rule.tools) blocked.add(t)
  }
  return blocked
}

function toolName(tool: any): string | undefined {
  return tool?.function?.name || tool?.custom?.name || tool?.name
}

function filterToolDefinitions(tools: any[], blocked: Set<string>): { list: any[]; changed: boolean } {
  let changed = false
  const list = tools.filter(tool => {
    if (tool?.type === 'namespace' && Array.isArray(tool.tools)) {
      const sub = filterToolDefinitions(tool.tools, blocked)
      if (sub.changed) {
        tool.tools = sub.list
        changed = true
      }
      if (tool.tools.length === 0) {
        changed = true
        return false
      }
      return true
    }
    const keep = !blocked.has(toolName(tool) || '')
    if (!keep) changed = true
    return keep
  })
  return { list, changed }
}

/** 从 Anthropic 格式请求体中移除被屏蔽的工具，返回是否有改动 */
function filterToolsAnthropic(target: any, blocked: Set<string>): boolean {
  let changed = false
  // 1. 移除 tools 定义
  if (Array.isArray(target.tools)) {
    const kept = target.tools.filter((t: any) => !blocked.has(t?.name))
    if (kept.length !== target.tools.length) {
      changed = true
      if (kept.length === 0) delete target.tools
      else target.tools = kept
    }
  }

  // 2. 处理 tool_choice
  if (target.tool_choice?.type === 'tool' && blocked.has(target.tool_choice.name)) {
    target.tool_choice = { type: 'auto' }
    changed = true
  }

  // 3. 清理消息中的 tool_use / tool_result
  const blockedIds = new Set<string>()
  for (const msg of target.messages || []) {
    if (!Array.isArray(msg?.content)) continue
    for (const b of msg.content) {
      if (b?.type === 'tool_use' && blocked.has(b.name)) blockedIds.add(b.id)
    }
  }
  if (blockedIds.size && filterBlocks(target, b => !(b?.type === 'tool_use' && blockedIds.has(b.id)) && !(b?.type === 'tool_result' && blockedIds.has(b.tool_use_id)))) {
    changed = true
  }
  return changed
}

/** 从 OpenAI / IR 格式请求体中移除被屏蔽的工具，返回是否有改动 */
function filterToolsOpenAI(target: any, blocked: Set<string>): boolean {
  let changed = false
  // 1. 移除 tools 定义
  if (Array.isArray(target.tools)) {
    const res = filterToolDefinitions(target.tools, blocked)
    if (res.changed) {
      changed = true
      if (res.list.length === 0) delete target.tools
      else target.tools = res.list
    }
  }

  // 2. 处理 tool_choice
  if (blocked.has(toolName(target.tool_choice) || '')) {
    target.tool_choice = 'auto'
    changed = true
  }

  // 3. 清理消息中的 tool_calls / tool role
  if (!Array.isArray(target.messages)) return changed
  const blockedCallIds = new Set<string>()
  for (const msg of target.messages) {
    if (msg?.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
    const orig = msg.tool_calls
    const kept = orig.filter((tc: any) => {
      if (blocked.has(toolName(tc) || '')) {
        if (tc.id) blockedCallIds.add(tc.id)
        return false
      }
      return true
    })
    if (kept.length !== orig.length) {
      changed = true
      if (kept.length === 0) {
        delete msg.tool_calls
        if (msg.content == null || msg.content === '') msg.content = '...'
      } else msg.tool_calls = kept
    }
  }
  if (blockedCallIds.size === 0) return changed
  const keptMsgs = target.messages.filter((msg: any) => !(msg?.role === 'tool' && blockedCallIds.has(msg.tool_call_id)))
  if (keptMsgs.length !== target.messages.length) {
    target.messages = keptMsgs
    changed = true
  }
  return changed
}

/** 从 Responses 格式请求体中移除被屏蔽的工具，返回是否有改动 */
function filterToolsResponses(target: any, blocked: Set<string>): boolean {
  let changed = false
  // 1. 移除 tools 定义（function / custom 按 name；命名空间内递归）
  if (Array.isArray(target.tools)) {
    const res = filterToolDefinitions(target.tools, blocked)
    if (res.changed) {
      changed = true
      if (res.list.length === 0) delete target.tools
      else target.tools = res.list
    }
  }

  // 2. 处理 tool_choice
  const tc = target.tool_choice
  if (tc && typeof tc === 'object') {
    if ((tc.type === 'function' || tc.type === 'custom') && blocked.has(tc.name)) {
      target.tool_choice = 'auto'
      changed = true
    } else if (tc.type === 'allowed_tools' && Array.isArray(tc.tools)) {
      const kept = tc.tools.filter((x: any) => !blocked.has(x?.name))
      if (kept.length !== tc.tools.length) {
        changed = true
        if (kept.length === 0) target.tool_choice = 'auto'
        else tc.tools = kept
      }
    }
  }

  // 3. 清理 input 中的调用记录与结果
  if (!Array.isArray(target.input)) return changed
  const blockedIds = new Set<string>()
  for (const it of target.input) {
    if ((it?.type === 'function_call' || it?.type === 'custom_tool_call') && blocked.has(it.name)) {
      if (it.call_id) blockedIds.add(it.call_id)
      if (it.id) blockedIds.add(it.id)
    }
  }
  const keptInput = target.input.filter((it: any) => {
    if ((it?.type === 'function_call' || it?.type === 'custom_tool_call') && blocked.has(it.name)) return false
    if ((it?.type === 'function_call_output' || it?.type === 'custom_tool_call_output') && blockedIds.has(it.call_id)) return false
    return true
  })
  if (keptInput.length !== target.input.length) {
    target.input = keptInput
    changed = true
  }
  return changed
}

function applyToolFilter(target: any, meta: PreprocessMeta, settings: Settings): boolean {
  const blocked = collectBlockedTools(meta, settings)
  if (blocked.size === 0) return false
  const hadTools = Array.isArray(target.tools) && target.tools.length > 0
  let changed = false
  if (meta.passthrough && meta.entryFormat === 'anthropic') changed = filterToolsAnthropic(target, blocked)
  else if (meta.passthrough && meta.entryFormat === 'responses') changed = filterToolsResponses(target, blocked)
  else changed = filterToolsOpenAI(target, blocked)
  if (Array.isArray(target.custom_tool_names)) {
    const kept = target.custom_tool_names.filter((name: string) => !blocked.has(name))
    if (kept.length !== target.custom_tool_names.length) {
      target.custom_tool_names = kept
      changed = true
    }
  }
  if (hadTools && !target.tools?.length && !target.hosted_tools?.length && target.tool_choice !== undefined) {
    delete target.tool_choice
    changed = true
  }
  return changed
}

/** 丢弃 thinking 的渠道/模型限定（空 = 全部），伪思考同样依赖它 */
export function dropThinkingScope(settings: Settings): RuleScope {
  return { channelIds: settings.drop_thinking_channel_ids, models: settings.drop_thinking_models }
}

/**
 * 对发往上游的请求体做预处理（在 relay 判定 passthrough 后、构造 upReq 前调用）。
 * target 为「直通的 rawBody 克隆」或「转换路径的 ir 克隆」；会就地修改 target，
 * 调用方须传入克隆体以保留请求日志中的客户端原始请求体。返回是否有实际改动。
 */
export function applyPreprocess(target: any, meta: PreprocessMeta, settings: Settings): boolean {
  let changed = false
  if (meta.passthrough && meta.entryFormat === 'anthropic') {
    if (settings.drop_thinking && ruleMatchesMeta(dropThinkingScope(settings), meta)) {
      if (dropThinking(target, THINKING_TYPES, settings.drop_thinking_keep_last)) changed = true
    }
    if (settings.drop_redacted_thinking) {
      if (dropThinking(target, REDACTED_TYPES)) changed = true
    }
  }
  if (applyToolFilter(target, meta, settings)) changed = true
  for (const rule of settings.preprocess_rules) {
    if (!rule.enabled || !rule.pattern) continue
    if (!ruleMatchesMeta(rule, meta)) continue
    if (rule.action === 'remove_message') {
      if (removeMatchedMessages(target, rule)) changed = true
    } else if (applyRule(target, rule)) {
      changed = true
    }
  }
  return changed
}
