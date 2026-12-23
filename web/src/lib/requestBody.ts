// 把存储的请求体解析成 role 对话块（日志详情与提示词预处理可视化共用）

export interface Block {
  role: string
  text: string
  chars: number
}

export function contentToText(content: any): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return typeof content === 'object' ? JSON.stringify(content) : String(content)
  const parts: string[] = []
  for (const p of content) {
    if (typeof p === 'string') {
      parts.push(p)
      continue
    }
    if (!p || typeof p !== 'object') {
      parts.push(String(p))
      continue
    }
    switch (p.type) {
      case 'text':
      case 'input_text':
      case 'output_text':
        parts.push(p.text || '')
        break
      case 'refusal':
        parts.push(p.refusal || '')
        break
      case 'input_image': {
        const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url || p.file_id || ''
        parts.push(`[image ${u.startsWith('data:') ? u.slice(0, 40) + '…' : u}]`)
        break
      }
      case 'input_file':
        parts.push(`[file ${p.filename || p.file_id || p.file_url || ''}]`)
        break
      case 'thinking':
        parts.push(p.thinking || '')
        break
      case 'image':
        parts.push(`[image ${p.source?.media_type || p.source?.type || ''}]`)
        break
      case 'image_url': {
        const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url || ''
        parts.push(`[image ${u.startsWith('data:') ? u.slice(0, 40) + '…' : u}]`)
        break
      }
      case 'tool_use':
        parts.push(`[tool_use ${p.name || ''}] ${JSON.stringify(p.input ?? {})}`)
        break
      case 'tool_result':
        parts.push(`[tool_result]\n${contentToText(p.content)}`)
        break
      case 'document':
        parts.push('[document]')
        break
      default:
        parts.push(JSON.stringify(p))
    }
  }
  return parts.join('\n')
}

function geminiPartToText(p: any): string {
  if (p == null) return ''
  if (typeof p === 'string') return p
  if (typeof p !== 'object') return String(p)

  if (p.thought === true) {
    const t = typeof p.text === 'string' ? p.text : ''
    return t ? `[thought]\n${t}` : '[thought]'
  }
  if (typeof p.text === 'string') return p.text

  const inline = p.inlineData || p.inline_data
  if (inline && typeof inline === 'object') {
    const mime = inline.mimeType || inline.mime_type || ''
    const kind = mime.startsWith('image/') ? 'image' : 'media'
    return `[${kind}${mime ? ' ' + mime : ''}]`
  }

  const file = p.fileData || p.file_data
  if (file && typeof file === 'object') {
    const mime = file.mimeType || file.mime_type || ''
    const uri = file.fileUri || file.file_uri || ''
    const info = [mime, uri].filter(Boolean).join(' ')
    return `[file${info ? ' ' + info : ''}]`
  }

  const fc = p.functionCall || p.function_call
  if (fc && typeof fc === 'object') {
    const args = typeof fc.args === 'string' ? fc.args : JSON.stringify(fc.args ?? {})
    return `[function_call ${fc.name || ''}] ${args}`
  }

  const fr = p.functionResponse || p.function_response
  if (fr && typeof fr === 'object') {
    const header = fr.name ? `[function_response ${fr.name}]` : '[function_response]'
    const chunks: string[] = []
    if (fr.response !== undefined) {
      chunks.push(typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response))
    }
    if (Array.isArray(fr.parts) && fr.parts.length) {
      const nested = geminiPartsToText(fr.parts)
      if (nested) chunks.push(nested)
    }
    return chunks.length ? `${header}\n${chunks.join('\n')}` : header
  }

  const execCode = p.executableCode || p.executable_code
  if (execCode && typeof execCode === 'object') {
    const lang = execCode.language ? ` ${execCode.language}` : ''
    return `[executable_code${lang}]\n${execCode.code || ''}`
  }

  const execResult = p.codeExecutionResult || p.code_execution_result
  if (execResult && typeof execResult === 'object') {
    const outcome = execResult.outcome ? ` ${execResult.outcome}` : ''
    return `[code_execution_result${outcome}]\n${execResult.output || ''}`
  }

  return JSON.stringify(p)
}

function geminiPartsToText(parts: any): string {
  if (parts == null) return ''
  if (typeof parts === 'string') return parts
  if (!Array.isArray(parts)) return geminiPartToText(parts)
  return parts.map(geminiPartToText).join('\n')
}

function isGeminiFunctionResponsePart(p: any): boolean {
  return !!(p && typeof p === 'object' && (p.functionResponse || p.function_response))
}

function geminiContentRole(item: any): string {
  const raw = typeof item?.role === 'string' ? item.role : ''
  if (raw === 'model') return 'assistant'
  if (raw === 'function' || raw === 'tool') return 'tool'
  if (raw === 'system' || raw === 'developer') return 'system'
  // Gemini 的工具结果按协议放在 role='user' 的 functionResponse 里，纯工具结果轮次按 tool 展示更直观
  if ((!raw || raw === 'user') && Array.isArray(item?.parts) && item.parts.length > 0 && item.parts.every(isGeminiFunctionResponsePart)) {
    return 'tool'
  }
  return raw || 'user'
}

export function parseConversation(rawBody: string | null): Block[] {
  if (!rawBody) return []
  let body: any
  try {
    body = JSON.parse(rawBody)
  } catch {
    return [{ role: 'raw', text: rawBody, chars: rawBody.length }]
  }
  const blocks: Block[] = []
  if (body.system) {
    const t = contentToText(body.system)
    blocks.push({ role: 'system', text: t, chars: t.length })
  }
  // Gemini：systemInstruction / system_instruction 视作 system，contents 为对话数组
  const systemInst = body.systemInstruction ?? body.system_instruction
  if (systemInst != null) {
    const t = typeof systemInst === 'string'
      ? systemInst
      : Array.isArray(systemInst)
        ? geminiPartsToText(systemInst)
        : typeof systemInst === 'object' && 'parts' in systemInst
          ? geminiPartsToText(systemInst.parts)
          : contentToText(systemInst)
    if (t || (typeof systemInst === 'object' && Array.isArray(systemInst.parts) && systemInst.parts.length > 0)) {
      blocks.push({ role: 'system', text: t, chars: t.length })
    }
  }
  // Responses：instructions 视作 system，input 为字符串或项数组
  if (typeof body.instructions === 'string' && body.instructions) {
    blocks.push({ role: 'system', text: body.instructions, chars: body.instructions.length })
  }
  if (typeof body.input === 'string') {
    blocks.push({ role: 'user', text: body.input, chars: body.input.length })
  } else if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (!it || typeof it !== 'object') continue
      let role = it.role === 'developer' ? 'system' : it.role
      let t = ''
      switch (it.type) {
        case 'function_call':
          role = 'assistant'
          t = `[function_call ${it.name || ''}] ${typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments ?? {})}`
          break
        case 'custom_tool_call':
          role = 'assistant'
          t = `[custom_tool_call ${it.name || ''}] ${typeof it.input === 'string' ? it.input : JSON.stringify(it.input ?? '')}`
          break
        case 'function_call_output':
        case 'custom_tool_call_output':
          role = 'tool'
          t = `[${it.type}]\n${contentToText(it.output)}`
          break
        case 'reasoning':
          role = 'assistant'
          t = `[reasoning] ${[...(it.summary || []), ...(it.content || [])].map((x: any) => x?.text || '').join('\n')}`
          break
        default:
          if (!role) {
            role = 'other'
            t = JSON.stringify(it)
          } else t = contentToText(it.content)
      }
      blocks.push({ role: role || 'user', text: t, chars: t.length })
    }
  }
  if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      if (typeof c === 'string') {
        blocks.push({ role: 'user', text: c, chars: c.length })
        continue
      }
      if (!c || typeof c !== 'object') continue
      const role = geminiContentRole(c)
      const t = 'parts' in c ? geminiPartsToText(c.parts)
        : typeof c.text === 'string' ? c.text
        : contentToText(c.content)
      blocks.push({ role, text: t, chars: t.length })
    }
  }
  for (const m of body.messages || []) {
    if (!m || typeof m !== 'object') continue
    const t = contentToText(m.content)
    blocks.push({ role: m.role || 'user', text: t, chars: t.length })
  }
  return blocks
}

export function paramsOf(rawBody: string | null): Record<string, any> | null {
  if (!rawBody) return null
  try {
    const body = JSON.parse(rawBody)
    if (!body || typeof body !== 'object') return null
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(body)) {
      if (
        k === 'messages'
        || k === 'system'
        || k === 'input'
        || k === 'instructions'
        || k === 'contents'
        || k === 'systemInstruction'
        || k === 'system_instruction'
      ) continue
      out[k] = v
    }
    return out
  } catch {
    return null
  }
}

export function roleClass(r: string): string {
  return ['system', 'user', 'assistant', 'tool'].includes(r) ? r : 'other'
}

export interface ToolInfo {
  name: string
  description?: string
}

export function parseTools(rawBody: string | null): ToolInfo[] {
  if (!rawBody) return []
  try {
    const body = JSON.parse(rawBody)
    if (!body || !Array.isArray(body.tools)) return []
    const out: ToolInfo[] = []
    for (const t of body.tools) {
      if (!t || typeof t !== 'object') continue
      if (t.function?.name) {
        out.push({ name: t.function.name, description: t.function.description })
        continue
      }
      if (t.name) {
        out.push({ name: t.name, description: t.description })
        continue
      }
      const decls = t.functionDeclarations ?? t.function_declarations
      if (Array.isArray(decls)) {
        for (const d of decls) {
          if (d?.name) out.push({ name: d.name, description: d.description })
        }
        continue
      }
      for (const hosted of ['googleSearch', 'google_search', 'codeExecution', 'code_execution', 'urlContext', 'url_context']) {
        if (hosted in t) out.push({ name: hosted })
      }
    }
    return out
  } catch {
    return []
  }
}
