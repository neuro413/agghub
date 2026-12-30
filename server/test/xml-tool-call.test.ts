import './helpers/isolated'
import test, { after, afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { db, getChannelById } from '../src/db'
import { parseSSEEvents } from '../src/convert/ir'
import * as oaiConv from '../src/convert/openai'
import * as anthConv from '../src/convert/anthropic'
import * as respConv from '../src/convert/responses'
import {
  applyXmlToolCallRequest,
  parseXmlToolCalls,
  createXmlToolCallTransform,
  type XmlToolCallSession,
} from '../src/core/xmlToolCall'
import type { EntryFormat } from '../src/types'
import { reset, channel, relay, logs, jsonResponse, sse, oaiBody } from './helpers/relay'

const originalFetch = globalThis.fetch
beforeEach(reset)
afterEach(() => { globalThis.fetch = originalFetch })
after(() => db.close())

const sampleTools = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入源码文件',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          content: { type: 'string', description: '文件内容' },
          line_count: { type: 'integer', description: '行数' },
          overwrite: { type: 'boolean', description: '是否覆盖' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签' },
          meta: { type: 'object', description: '附加元数据' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_time',
      description: '获取当前时间',
      parameters: { type: 'object', properties: {} },
    },
  },
]

const anthropicTools = [
  {
    name: 'write_file',
    description: '写入源码文件',
    input_schema: sampleTools[0].function.parameters,
  },
  {
    name: 'get_time',
    description: '获取当前时间',
    input_schema: { type: 'object', properties: {} },
  },
]

const responsesTools = [
  {
    type: 'function',
    name: 'write_file',
    description: '写入源码文件',
    parameters: sampleTools[0].function.parameters,
  },
  {
    type: 'function',
    name: 'get_time',
    description: '获取当前时间',
    parameters: { type: 'object', properties: {} },
  },
]

function enableXml(id: number, opts?: { retry?: boolean; retryMax?: number; prompt?: string | null; singleRole?: 'user' | 'system' | null }) {
  db.prepare(
    'UPDATE channels SET xml_tool_call = 1, xml_tool_call_retry = ?, xml_tool_call_retry_max = ?, xml_tool_call_prompt = ?, single_role = ? WHERE id = ?',
  ).run(opts?.retry ? 1 : 0, opts?.retryMax ?? 2, opts?.prompt ?? null, opts?.singleRole ?? null, id)
}

/** 提取上游请求中注入的随机触发信号 */
function extractTriggerFromUpstream(sentBody: any): string {
  const sysText = Array.isArray(sentBody.messages)
    ? sentBody.messages.map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
    : JSON.stringify(sentBody)
  const m = /<Function_[0-9a-f]{8}_Start\/>/.exec(sysText)
  assert.ok(m, '上游系统提示词应包含随机触发信号')
  return m[0]
}

async function decodeStream(format: EntryFormat, sseText: string): Promise<{ text: string; toolCalls: any[]; finishReason: string | null }> {
  const decoder = format === 'anthropic'
    ? anthConv.createStreamDecoder('alias')
    : format === 'responses'
      ? respConv.createStreamDecoder('alias')
      : oaiConv.createStreamDecoder('alias')
  const body = new Response(sseText).body!
  let text = ''
  let finishReason: string | null = null
  const byIdx = new Map<number, { id: string; name: string; arguments: string }>()
  const consume = (chunk: any) => {
    for (const c of chunk.choices || []) {
      if (typeof c.delta?.content === 'string') text += c.delta.content
      if (c.finish_reason) finishReason = c.finish_reason
      for (const tc of c.delta?.tool_calls || []) {
        const idx = tc.index ?? 0
        let item = byIdx.get(idx)
        if (!item) { item = { id: '', name: '', arguments: '' }; byIdx.set(idx, item) }
        if (tc.id) item.id = tc.id
        if (tc.function?.name) item.name = tc.function.name
        if (typeof tc.function?.arguments === 'string') item.arguments += tc.function.arguments
      }
    }
  }
  for await (const ev of parseSSEEvents(body)) {
    for (const chunk of decoder.push(ev)) consume(chunk)
  }
  for (const chunk of decoder.flush()) consume(chunk)
  const toolCalls = [...byIdx.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  return { text, toolCalls, finishReason }
}

test('纯 XML 参数解析：多行代码免引号转义 + Schema 自动还原类型 + 并行调用', () => {
  const chId = channel('openai')
  enableXml(chId)
  const ch = getChannelById(chId)!
  const ir: any = { model: 'alias', messages: [{ role: 'user', content: '写个文件并查时间' }], tools: sampleTools }
  const session = applyXmlToolCallRequest(ir, ch)!
  assert.ok(session)
  assert.equal(ir.tools, undefined)
  assert.equal(ir.messages[0].role, 'system')
  assert.ok(ir.messages[0].content.includes(session.trigger))

  const code = 'const msg = "hello <world> & \'test\'";\nconsole.log(msg);'
  const reply = `好的，我马上处理：\n${session.trigger}\n<function_calls>\n<invoke name="write_file">\n<parameter name="path">src/demo.ts</parameter>\n<parameter name="content">\n${code}\n</parameter>\n<parameter name="line_count">2</parameter>\n<parameter name="overwrite">true</parameter>\n<parameter name="tags">["ts", "demo"]</parameter>\n<parameter name="meta">{"author":"ai"}</parameter>\n</invoke>\n<invoke name="get_time"></invoke>\n</function_calls>`

  const parsed = parseXmlToolCalls(reply, session)
  assert.equal(parsed.hadTrigger, true)
  assert.equal(parsed.error, null)
  assert.equal(parsed.cleanedContent, '好的，我马上处理：')
  assert.equal(parsed.calls.length, 2)

  assert.equal(parsed.calls[0].function.name, 'write_file')
  const args = JSON.parse(parsed.calls[0].function.arguments)
  assert.equal(args.path, 'src/demo.ts')
  assert.equal(args.content, code)
  assert.strictEqual(args.line_count, 2)
  assert.strictEqual(args.overwrite, true)
  assert.deepEqual(args.tags, ['ts', 'demo'])
  assert.deepEqual(args.meta, { author: 'ai' })

  assert.equal(parsed.calls[1].function.name, 'get_time')
  assert.deepEqual(JSON.parse(parsed.calls[1].function.arguments), {})
})

test('<think> 思考块隔离 + 兜底格式白名单防误触发', () => {
  const session: XmlToolCallSession = {
    trigger: '<Function_11223344_Start/>',
    tools: new Map([['get_time', { name: 'get_time', description: '', parameters: { type: 'object', properties: {} } }]]),
    allowCall: true,
    requiredTool: null,
    singleOnly: false,
  }

  // 思考块里提到触发信号和工具标签，正文正常回复：绝不误触发
  const thinkingOnly = `<think>我考虑过用 ${session.trigger}\n<function_calls><invoke name="get_time"></invoke></function_calls>，但其实不需要。</think>\n现在不用查时间，直接回答即可。`
  const r1 = parseXmlToolCalls(thinkingOnly, session)
  assert.equal(r1.calls.length, 0)
  assert.equal(r1.hadTrigger, false)

  // 正文里聊示例代码，工具名不在白名单中：兜底不误触发
  const exampleText = '示例用法：<tool_call>{"name":"not_in_whitelist","arguments":{}}</tool_call>'
  const r2 = parseXmlToolCalls(exampleText, session)
  assert.equal(r2.calls.length, 0)

  // 正文里使用 <tool_call> 兜底且工具名在白名单中：成功解析
  const fallbackText = '<tool_call>{"name":"get_time","arguments":{}}</tool_call>'
  const r3 = parseXmlToolCalls(fallbackText, session)
  assert.equal(r3.calls.length, 1)
  assert.equal(r3.calls[0].function.name, 'get_time')
})

test('历史 tool_calls 与多条 role:tool 自动转文本、补全工具名并合并相邻 user 消息', () => {
  const chId = channel('openai')
  enableXml(chId)
  const ch = getChannelById(chId)!
  const ir: any = {
    model: 'alias',
    tools: sampleTools,
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '帮我查时间并写文件' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } },
          { id: 'call_2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'hi' }) } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '2026-12-24 21:00' },
      { role: 'tool', tool_call_id: 'call_2', content: 'ok' },
      { role: 'user', content: '继续总结' },
    ],
  }
  const session = applyXmlToolCallRequest(ir, ch)!
  assert.ok(session)
  assert.equal(ir.tools, undefined)
  // system + user + assistant + 合并后的单条 user
  assert.equal(ir.messages.length, 4)
  assert.equal(ir.messages[0].role, 'system')
  assert.ok(ir.messages[0].content.includes('你是助手'))
  assert.ok(ir.messages[0].content.includes(session.trigger))
  assert.equal(ir.messages[2].role, 'assistant')
  assert.equal(ir.messages[2].tool_calls, undefined)
  assert.ok(ir.messages[2].content.includes('<invoke name="write_file">'))
  assert.equal(ir.messages[3].role, 'user')
  assert.ok(ir.messages[3].content.includes('<tool_response id="call_1" name="get_time">'))
  assert.ok(ir.messages[3].content.includes('<tool_response id="call_2" name="write_file">'))
  assert.ok(ir.messages[3].content.includes('继续总结'))
})

test('自定义提示词模板支持占位符替换', () => {
  const chId = channel('openai')
  enableXml(chId, { prompt: 'CUSTOM_HEAD {{TRIGGER}}\n{{TOOLS}}{{TOOL_CHOICE}}' })
  const ch = getChannelById(chId)!
  const ir: any = {
    model: 'alias',
    tools: sampleTools,
    tool_choice: { type: 'function', function: { name: 'get_time' } },
    messages: [{ role: 'user', content: 'hi' }],
  }
  const session = applyXmlToolCallRequest(ir, ch)!
  assert.ok(ir.messages[0].content.startsWith(`CUSTOM_HEAD ${session.trigger}`))
  assert.ok(ir.messages[0].content.includes('### get_time'))
  assert.ok(ir.messages[0].content.includes('必须调用工具 "get_time"'))
})

test('流式状态机：跨 chunk 碎裂触发信号、思考块隔离、非白名单兜底不吞字', () => {
  const session: XmlToolCallSession = {
    trigger: '<Function_aabbccdd_Start/>',
    tools: new Map([['get_time', { name: 'get_time', description: '', parameters: { type: 'object', properties: {} } }]]),
    allowCall: true,
    requiredTool: null,
    singleOnly: false,
  }
  const tr = createXmlToolCallTransform(session)
  const full = `<think>考虑 ${session.trigger} 一下</think>马上查时间：<Function_aabbccdd_Start/>\n<function_calls>\n<invoke name="get_time"></invoke>\n</function_calls>`
  const chunks: any[] = []
  // 故意按 3 字符碎片切分，模拟极端分片 SSE
  for (let i = 0; i < full.length; i += 3) {
    chunks.push(...tr.transform({ id: 'c1', model: 'alias', choices: [{ index: 0, delta: { content: full.slice(i, i + 3) }, finish_reason: null }] }))
  }
  chunks.push(...tr.transform({ id: 'c1', model: 'alias', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
  chunks.push(...tr.flush())

  const text = chunks.map(c => c.choices?.[0]?.delta?.content || '').join('')
  const calls = chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls || [])
  const finish = chunks.map(c => c.choices?.[0]?.finish_reason).filter(Boolean).pop()

  assert.equal(text, `<think>考虑 ${session.trigger} 一下</think>马上查时间：`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, 'get_time')
  assert.equal(finish, 'tool_calls')
})

const entries: [EntryFormat, Record<string, any>][] = [
  ['openai', { tools: sampleTools }],
  ['anthropic', { tools: anthropicTools }],
  ['responses', { tools: responsesTools }],
]

for (const [entry, extra] of entries) {
  test(`端到端非流式：${entry} 入口 → 开启 XML 工具调用的 OpenAI 上游`, async () => {
    const id = channel('openai')
    enableXml(id)
    const sent: any[] = []
    globalThis.fetch = (async (_url: any, options: any) => {
      const body = JSON.parse(options.body)
      sent.push(body)
      const trigger = extractTriggerFromUpstream(body)
      assert.equal(body.tools, undefined)
      const content = `好的\n${trigger}\n<function_calls>\n<invoke name="write_file">\n<parameter name="path">index.ts</parameter>\n<parameter name="content">export const x = "1";</parameter>\n<parameter name="overwrite">true</parameter>\n</invoke>\n</function_calls>`
      return jsonResponse({
        ...oaiBody,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      })
    }) as typeof fetch

    const req = relay(entry, false, undefined, extra)
    await req.run()
    assert.equal(sent.length, 1)
    const resBody = req.res.jsonBody
    if (entry === 'openai') {
      assert.equal(resBody.choices[0].finish_reason, 'tool_calls')
      assert.equal(resBody.choices[0].message.content, '好的')
      assert.equal(resBody.choices[0].message.tool_calls.length, 1)
      assert.equal(resBody.choices[0].message.tool_calls[0].function.name, 'write_file')
      assert.deepEqual(JSON.parse(resBody.choices[0].message.tool_calls[0].function.arguments), {
        path: 'index.ts', content: 'export const x = "1";', overwrite: true,
      })
    } else if (entry === 'anthropic') {
      assert.equal(resBody.stop_reason, 'tool_use')
      const toolBlock = resBody.content.find((b: any) => b.type === 'tool_use')
      assert.ok(toolBlock)
      assert.equal(toolBlock.name, 'write_file')
      assert.deepEqual(toolBlock.input, { path: 'index.ts', content: 'export const x = "1";', overwrite: true })
    } else {
      const fnItem = resBody.output.find((it: any) => it.type === 'function_call')
      assert.ok(fnItem)
      assert.equal(fnItem.name, 'write_file')
      assert.deepEqual(JSON.parse(fnItem.arguments), { path: 'index.ts', content: 'export const x = "1";', overwrite: true })
    }
  })

  test(`端到端流式：${entry} 入口 → 开启 XML 工具调用（未开重试走实时流式解析）`, async () => {
    const id = channel('openai')
    enableXml(id)
    const sent: any[] = []
    globalThis.fetch = (async (_url: any, options: any) => {
      const body = JSON.parse(options.body)
      sent.push(body)
      assert.equal(body.stream, true)
      assert.equal(body.tools, undefined)
      const trigger = extractTriggerFromUpstream(body)
      const text = `先帮你看看\n${trigger}\n<function_calls>\n<invoke name="get_time"></invoke>\n</function_calls>`
      const events: any[] = []
      for (let i = 0; i < text.length; i += 5) {
        events.push({ id: 's1', choices: [{ index: 0, delta: { content: text.slice(i, i + 5) }, finish_reason: null }] })
      }
      events.push({ id: 's1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: oaiBody.usage })
      events.push('data: [DONE]\n\n')
      return sse(events)
    }) as typeof fetch

    const req = relay(entry, true, undefined, extra)
    await req.run()
    assert.equal(sent.length, 1)
    assert.equal(req.res.writableEnded, true)
    const decoded = await decodeStream(entry, req.res.chunks.join(''))
    assert.equal(decoded.text.trim(), '先帮你看看')
    assert.equal(decoded.toolCalls.length, 1)
    assert.equal(decoded.toolCalls[0].name, 'get_time')
    assert.equal(decoded.finishReason, 'tool_calls')
  })
}

test('解析失败自动重试：触发信号后 XML 损坏自动附纠错提示重发并成功恢复（流式自动缓冲）', async () => {
  const id = channel('openai')
  enableXml(id, { retry: true, retryMax: 2 })
  const sent: any[] = []
  let callCount = 0
  globalThis.fetch = (async (_url: any, options: any) => {
    const body = JSON.parse(options.body)
    sent.push(body)
    callCount++
    // 开启重试后，流式请求自动按非流式缓冲发往上游
    assert.equal(body.stream, false)
    const trigger = extractTriggerFromUpstream(body)
    if (callCount === 1) {
      // 第一次故意输出损坏的 XML（工具名不存在）
      return jsonResponse({
        ...oaiBody,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        choices: [{ index: 0, message: { role: 'assistant', content: `${trigger}\n<function_calls><invoke name="wrong_tool"></invoke></function_calls>` }, finish_reason: 'stop' }],
      })
    }
    // 第二次请求应包含纠错 user 消息
    const lastMsg = body.messages[body.messages.length - 1]
    assert.equal(lastMsg.role, 'user')
    assert.ok(lastMsg.content.includes('工具调用格式校验失败'))
    return jsonResponse({
      ...oaiBody,
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      choices: [{ index: 0, message: { role: 'assistant', content: `${trigger}\n<function_calls><invoke name="get_time"></invoke></function_calls>` }, finish_reason: 'stop' }],
    })
  }) as typeof fetch

  const req = relay('openai', true, undefined, { tools: sampleTools })
  await req.run()
  assert.equal(callCount, 2)
  const decoded = await decodeStream('openai', req.res.chunks.join(''))
  assert.equal(decoded.toolCalls.length, 1)
  assert.equal(decoded.toolCalls[0].name, 'get_time')
  assert.equal(decoded.finishReason, 'tool_calls')
  const [log] = logs()
  assert.equal(log.status, 'success')
  // 两轮上游调用的 usage 已累加
  assert.equal(log.prompt_tokens, 22)
  assert.equal(log.completion_tokens, 11)
})

test('无 tools 的普通请求零开销保持原直通；与 single_role 叠加正常协作', async () => {
  const id = channel('openai')
  enableXml(id, { singleRole: 'user' })
  const sent: any[] = []
  globalThis.fetch = (async (_url: any, options: any) => {
    sent.push(JSON.parse(options.body))
    return jsonResponse(oaiBody)
  }) as typeof fetch

  // 1. 不带 tools：不应注入任何 XML 工具提示词
  const plainReq = relay('openai', false)
  await plainReq.run()
  assert.equal(sent.length, 1)
  assert.ok(!JSON.stringify(sent[0]).includes('<function_calls>'))

  // 2. 带 tools + single_role：XML 工具定义先注入，随后由 single_role 打包
  const toolReq = relay('openai', false, undefined, { tools: sampleTools })
  await toolReq.run()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].tools, undefined)
  assert.ok(JSON.stringify(sent[1]).includes('<Function_'))
})

test('渠道 REST API 存取 xml_tool_call 配置与边界归一化', async () => {
  const { createApp } = await import('../src/app')
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = createApp('lan').listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const port = (server.address() as import('node:net').AddressInfo).port
    const base = `http://127.0.0.1:${port}`
    const createRes = await originalFetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'xml-test-ch',
        type: 'openai',
        base_url: 'http://synthetic.invalid',
        api_key: 'sk-test',
        models: ['demo-model'],
        xml_tool_call: true,
        xml_tool_call_retry: true,
        xml_tool_call_retry_max: 99,
        xml_tool_call_prompt: '  自定义模板 {{TRIGGER}}  ',
      }),
    })
    assert.equal(createRes.status, 200)
    const created: any = await createRes.json()
    assert.equal(created.xml_tool_call, true)
    assert.equal(created.xml_tool_call_retry, true)
    assert.equal(created.xml_tool_call_retry_max, 5)
    assert.equal(created.xml_tool_call_prompt, '自定义模板 {{TRIGGER}}')

    const updateRes = await originalFetch(`${base}/api/channels/${created.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ xml_tool_call: false }),
    })
    assert.equal(updateRes.status, 200)
    const updated: any = await updateRes.json()
    assert.equal(updated.xml_tool_call, false)
    assert.equal(updated.xml_tool_call_retry, false)
    assert.equal(updated.xml_tool_call_prompt, '自定义模板 {{TRIGGER}}')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
