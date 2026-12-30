import './helpers/isolated'
import test, { after, afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { db, getSettings, setSettings } from '../src/db'
import { compileTemplate } from '../src/core/promptTemplate'
import { applyRegexPacks, uaMatches, type PackContext } from '../src/core/regexPacks'
import { getBuiltinRegexPacks } from '../src/core/builtinRegexPacks'
import { validateSettingsPatch } from '../src/core/settingsValidation'
import { handleRelay } from '../src/core/relay'
import type { EntryFormat, RegexPack, RegexPackStep } from '../src/types'
import { reset, channel, logs, jsonResponse, anthBody, oaiBody, FakeResponse } from './helpers/relay'

const originalFetch = globalThis.fetch
beforeEach(reset)
afterEach(() => { globalThis.fetch = originalFetch })
after(() => db.close())

let seq = 0
const step = (partial: Partial<RegexPackStep> & { type: RegexPackStep['type'] }): RegexPackStep => {
  const base = { id: `s${++seq}`, enabled: true }
  if (partial.type === 'regex') return { ...base, pattern: '', flags: 'g', replacement: '', ...partial } as RegexPackStep
  if (partial.type === 'inject') return { ...base, content: '', position: 'system_end', ...partial } as RegexPackStep
  return { ...base, code: '', ...partial } as RegexPackStep
}
const pack = (steps: RegexPackStep[], partial: Partial<RegexPack> = {}): RegexPack => ({ id: `p${++seq}`, enabled: true, name: '测试包', params: [], steps, ...partial })
const context = (entryFormat: EntryFormat, passthrough = true, extra: Partial<PackContext> = {}): PackContext => ({
  meta: { entryFormat, channelId: 1, model: 'alias', passthrough }, ua: 'claude-cli/2.1.0 (external, cli)', ...extra,
})
const render = (source: string, vars: Record<string, any> = {}, params: Record<string, any> = {}) =>
  compileTemplate(source).render({ env: { vars, params, values: { model: () => 'alias' }, seed: () => 'seed' }, scope: { vars, params } })

test('模板：宏、EJS 与变量；未知宏原样保留', async () => {
  const vars: Record<string, any> = {}
  assert.equal(await render('{{setvar::n::2}}{{addvar::n::3}}{{getvar::n}}-{{incvar::n}}-{{model}}-{{mode}}-{{unknown}}{{// 注释}}', vars, { mode: 'fast' }), '5-6-alias-fast-{{unknown}}')
  assert.equal(await render('<% for (const i of [1, 2]) { %>[<%= i * params.k %>]<% } %><%_ vars.done = await Promise.resolve(true) _%>', vars, { k: 10 }), '[10][20]')
  assert.equal(vars.done, true)
  assert.equal(await render('a\n\n{{trim}}\n\nb {{pick::x::y}}'), `ab ${await render('{{pick::x::y}}')}`.replace('ab ', 'ab ').replace(/^ab /, 'ab '))
  assert.equal(compileTemplate('纯文本 100% {} $x').static, '纯文本 100% {} $x')
  assert.throws(() => compileTemplate('<% if ( %>'), SyntaxError)
})

test('UA 白名单：关键词不区分大小写，/…/ 按正则，空名单不限', () => {
  assert.equal(uaMatches([], null), true)
  assert.equal(uaMatches(['Claude-CLI'], 'claude-cli/2.1.0'), true)
  assert.equal(uaMatches(['codex'], 'claude-cli/2.1.0'), false)
  assert.equal(uaMatches(['codex', '/^claude-cli\\/2\\./'], 'claude-cli/2.1.0'), true)
  assert.equal(uaMatches(['/^claude-cli\\/2\\./'], 'claude-cli/1.9.0'), false)
  assert.equal(uaMatches(['claude'], null), false)
})

test('Claude 直通：正则模板、工具描述、注入、脚本与变量按顺序生效', async () => {
  const body: any = {
    system: [{ type: 'text', text: '身份块' }, { type: 'text', text: 'Working directory: /repo\n{{getvar::cwd}} <%= 1 + 1 %>', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'Bash', description: 'Run a command. IMPORTANT: be careful.', input_schema: { type: 'object', properties: { command: { type: 'string', description: 'IMPORTANT: the command' } } } }],
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, { role: 'user', content: 'go' }],
  }
  const traces = await applyRegexPacks(body, [pack([
    // 抓取工作目录存进变量，原文保留；请求里自带的 {{…}} 与 <% %> 不会被执行
    step({ type: 'regex', pattern: 'Working directory: (\\S+)', replacement: '{{setvar::cwd::$1}}$&', roles: ['system'] }),
    step({ type: 'regex', pattern: 'IMPORTANT: ', replacement: '<%= params.tone %>', targets: ['tools'] }),
    step({ type: 'inject', content: '目录 {{getvar::cwd}}，模型 {{model}}，上一句：{{lastUserMessage}}', position: 'system_end' }),
    step({ type: 'inject', content: '提醒', position: 'depth', depth: 1, role: 'system' }),
    step({ type: 'inject', content: '不会执行', position: 'system_start', condition: 'params.tone === "x"' }),
    step({ type: 'script', code: 'req.tool("Bash").description += ` [${vars.cwd}]`; req.messages[0].text = "HI"; setvar("count", req.messages.length)' }),
    step({ type: 'inject', content: '共 {{getvar::count}} 条', position: 'system_end' }),
  ], { params: [{ key: 'tone', type: 'text', value: 'Note: ' }] })], context('anthropic'))

  assert.deepEqual(traces[0].steps.map(s => s.status), ['unchanged', 'changed', 'changed', 'changed', 'skipped', 'changed', 'changed'])
  assert.equal(body.system[1].text, 'Working directory: /repo\n{{getvar::cwd}} <%= 1 + 1 %>')
  assert.deepEqual(body.system[1].cache_control, { type: 'ephemeral' })
  assert.equal(body.system[2].text, '目录 /repo，模型 alias，上一句：go')
  assert.equal(body.system[3].text, '共 4 条')
  assert.equal(body.tools[0].description, 'Run a command. Note: be careful. [/repo]')
  assert.equal(body.tools[0].input_schema.properties.command.description, 'Note: the command')
  assert.deepEqual(body.messages.map((m: any) => m.role), ['user', 'assistant', 'user', 'user'])
  assert.equal(body.messages[0].content, 'HI')
  assert.equal(body.messages[2].content, '提醒')
})

test('出错的步骤不生效且不留下半截改动，后续步骤照常执行', async () => {
  const body: any = { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'secret' }] }
  const traces = await applyRegexPacks(body, [pack([
    step({ type: 'script', name: '半途出错', code: 'req.system = "改了一半"; body.messages.pop(); throw new Error("boom")' }),
    step({ type: 'regex', pattern: 'secret', replacement: '<%= nope %>' }),
    step({ type: 'regex', pattern: 'secret', replacement: '<%= $0.toUpperCase() %>!' }),
  ])], context('openai'))
  assert.deepEqual(traces[0].steps.map(s => s.status), ['error', 'error', 'changed'])
  assert.match(traces[0].steps[0].error!, /boom/)
  assert.deepEqual(body.messages, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'SECRET!' }])
})

test('Responses 直通与中间表示：统一接口在不同形状下行为一致', async () => {
  const code = 'req.system = req.system.replace("旧", "新"); req.remove(m => m.role === "assistant" && m.text.includes("废话")); req.append("user", "追加")'
  const responses: any = { instructions: '旧指令', input: [{ role: 'user', content: [{ type: 'input_text', text: 'q' }] }, { role: 'assistant', content: [{ type: 'output_text', text: '废话' }] }] }
  await applyRegexPacks(responses, [pack([step({ type: 'script', code })])], context('responses'))
  assert.deepEqual(responses, { instructions: '新指令', input: [{ role: 'user', content: [{ type: 'input_text', text: 'q' }] }, { role: 'user', content: '追加' }] })

  // 跨格式转换（passthrough = false）时是 Chat 形状的中间表示：system 在 messages 内，工具调用与结果成对移除
  const ir: any = { messages: [
    { role: 'system', content: '旧指令' }, { role: 'user', content: 'q' },
    { role: 'assistant', content: '废话', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'r' },
  ] }
  await applyRegexPacks(ir, [pack([step({ type: 'script', code })])], context('anthropic', false))
  assert.deepEqual(ir.messages, [{ role: 'system', content: '新指令' }, { role: 'user', content: 'q' }, { role: 'user', content: '追加' }])
})

test('启用范围：UA 白名单与启用条件同时满足才执行；条件出错只记录不执行', async () => {
  const run = async (partial: Partial<RegexPack>, ua: string | null = 'claude-cli/2.1.0') => {
    const body = { system: 'You are Claude Code', messages: [{ role: 'user', content: 'a' }] }
    const traces = await applyRegexPacks(body, [pack([step({ type: 'regex', pattern: 'a', replacement: 'b' })], partial)], context('anthropic', true, { ua }))
    return { text: body.messages[0].content, traces }
  }
  assert.equal((await run({ uaWhitelist: ['claude-cli'] })).text, 'b')
  assert.equal((await run({ uaWhitelist: ['claude-cli'] }, 'curl/8')).text, 'a')
  assert.equal((await run({ uaWhitelist: ['claude-cli'] }, null)).text, 'a')
  assert.equal((await run({ when: { mode: 'regex', source: 'claude code', flags: 'i' } })).text, 'b')
  assert.equal((await run({ when: { mode: 'regex', source: 'Codex' } })).text, 'a')
  assert.equal((await run({ when: { mode: 'expr', source: 'req.tools.length === 0 && ctx.ua.startsWith("claude")' } })).text, 'b')
  assert.equal((await run({ formats: ['openai'] })).traces.length, 0)
  const failed = await run({ when: { mode: 'expr', source: 'missing.value' } })
  assert.equal(failed.text, 'a')
  assert.match(failed.traces[0].error!, /missing/)
})

test('设置校验：拒绝语法错误的模板 / 脚本 / 正则与重复参数名', () => {
  const settings = getSettings()
  const ok = pack([step({ type: 'regex', pattern: 'a', replacement: '{{model}} <%= 1 %>' }), step({ type: 'script', code: 'await fetch; return 1' })], { uaWhitelist: ['claude-cli', '/^codex/i'] })
  assert.deepEqual(validateSettingsPatch(settings, { regex_packs: [ok] }), { regex_packs: [ok] })
  for (const bad of [
    pack([step({ type: 'regex', pattern: '[', replacement: '' })]),
    pack([step({ type: 'regex', pattern: 'a', replacement: '<% if ( %>' })]),
    pack([step({ type: 'script', code: 'const = 1' })]),
    pack([step({ type: 'inject', content: 'x', condition: 'a +' })]),
    pack([], { uaWhitelist: ['/[/'] }),
    pack([], { params: [{ key: 'a', type: 'text', value: '' }, { key: 'a', type: 'number', value: 1 }] }),
    pack([], { params: [{ key: 'a', type: 'number', value: 'x' as any }] }),
  ]) assert.throws(() => validateSettingsPatch(settings, { regex_packs: [bad] }))
})

test('经 relay：按 UA 启用，改写后的请求发往上游，执行记录写入日志', async () => {
  channel('anthropic')
  setSettings({ regex_packs: [pack([
    step({ type: 'regex', pattern: 'hi', replacement: 'hello from {{ua}}' }),
    step({ type: 'script', name: '坏脚本', code: 'console.log("调试", req.messages.length); throw new Error("oops")' }),
  ], { name: 'CC 预设', uaWhitelist: ['claude-cli'] })] })
  const sent: any[] = []
  globalThis.fetch = (async (_url: any, init: any) => { sent.push(JSON.parse(init.body)); return jsonResponse(anthBody) }) as typeof fetch
  const send = (ua: string) => {
    const raw = { model: 'alias', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }
    return handleRelay({ entryFormat: 'anthropic', stream: false, ir: { model: 'alias', messages: [{ role: 'user', content: 'hi' }] }, rawBody: raw, rawHeaders: { 'user-agent': ua }, res: new FakeResponse() as any })
  }
  await send('claude-cli/2.1.0')
  await send('curl/8.0')
  assert.equal(sent[0].messages[0].content, 'hello from claude-cli/2.1.0')
  assert.equal(sent[1].messages[0].content, 'hi')
  const [hit, miss] = logs()
  assert.equal(hit.preprocessed, 1)
  const trace = JSON.parse(hit.pack_trace)
  assert.equal(trace[0].pack, 'CC 预设')
  assert.deepEqual(trace[0].steps.map((s: any) => [s.name, s.status]), [['步骤 1', 'changed'], ['坏脚本', 'error']])
  assert.deepEqual(trace[0].logs, ['调试 1'])
  assert.equal(miss.pack_trace, null)
  assert.equal(miss.preprocessed, 0)
  void oaiBody
})

test('内置 CC 净化包：去痕、净化 tool_result、压缩催促/中断、保留 <system-reminder> 且不误伤用户正文与源码', async () => {
  const builtins = getBuiltinRegexPacks()
  const settings = getSettings()
  // 校验所有内置脚本与参数合法
  validateSettingsPatch(settings, { regex_packs: builtins })

  const ccSlim = builtins.find(p => p.id === 'builtin-cc-slim')!
  ccSlim.enabled = true

  const body: any = {
    system: [
      {
        type: 'text',
        text: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.\n\nSending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target. Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, say that; when something is done and verified, state it plainly without hedging.\n\nYou must treat information you learn about the user and their project as private. Never include the user's name, project, email address or other personal details in requests to outside services, such as in a header, URL, or payload, unless the user explicitly asks you to do so. If an external service asks automated clients for contact details, such as an email in the User-Agent, use a generic client name or ask the user.\n\nThe training of Opus 5.6 included measures to limit advances in a narrow set of capabilities that could most directly accelerate AI development, like accelerator kernel optimization. When working in these areas, Claude should probably look up documentation more often than it otherwise would. Claude can otherwise help in these areas as usual. These training changes do not affect traditional ML. These changes are not, on their own, a reason to suggest a different model.\n\nUse Claude Code settings carefully.",
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\nContents of E:\\CLAUDE.md:\nKeep Claude Code note intact.\n</system-reminder>',
          },
          {
            type: 'text',
            text: '<system-reminder>The model for this session has been changed to claude-opus-4-6. You are now running as claude-opus-4-6.</system-reminder>',
          },
          {
            type: 'text',
            text: "<system-reminder>\nThe user hasn't heard from you in a while. As you continue, keep them updated when there's something to tell — a finding, a change of plan.\n</system-reminder>\n<system-reminder>\nThe date has changed. Today's date is now 2026-12-25. No need to announce the new date — the user's own clock shows it.\n</system-reminder>",
          },
          {
            type: 'text',
            text: '请帮我检查 Claude Code 的配置问题',
          },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: 'const title = "Claude Code";\n(file state is current in your context — no need to Read it back)\n<system-reminder>This file is already in your context\n- Do NOT re-read a file you just edited to verify — Edit/Write would have errored if the change failed, and the harness tracks file state for you.</system-reminder>',
          },
          {
            type: 'text',
            text: "<task-notification>\n<task-id>m1</task-id>\n<summary>Claude Code cannot follow a background MCP task on its server.</summary>\n</task-notification>\nThe user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
          },
        ],
      },
    ],
  }

  const traces = await applyRegexPacks(body, [ccSlim], context('anthropic', true))
  assert.equal(traces.length, 1)
  assert.equal(traces[0].steps.some(s => s.status === 'error'), false)

  const sysText = body.system[0].text as string
  // SDK 身份宣言与训练能力限制声明已移除，新版隐私/外部发送说教已压成一句，system 品牌词已脱敏，但 [User Instructions] 里用户自写的 Claude Code 保留不动
  assert.doesNotMatch(sysText, /official CLI for Claude/)
  assert.doesNotMatch(sysText, /included measures to limit advances/)
  assert.doesNotMatch(sysText, /Sending content to an external service publishes it/)
  assert.match(sysText, /Confirm before hard-to-reverse or external actions; inspect targets before deleting\/overwriting; report outcomes faithfully and keep user\/project details private\./)
  assert.match(sysText, /Use CLI settings carefully\./)
  assert.match(sysText, /\[User Instructions\]\nKeep Claude Code note intact\.\n\[\/User Instructions\]/)

  // 绝不出现 [System Note]；保留 <system-reminder> 原标签，洗空的标签整块移除
  const user0Texts = body.messages[0].content.map((p: any) => p.text)
  assert.equal(user0Texts.join('\n').includes('[System Note]'), false)
  assert.equal(user0Texts.length, 2)
  assert.equal(user0Texts[0], "<system-reminder>The date has changed. Today's date is now 2026-12-25.</system-reminder>")
  // 用户手打正文不被误伤
  assert.equal(user0Texts[1], '请帮我检查 Claude Code 的配置问题')

  // tool_result：源码中的 "Claude Code" 不被误伤，啰嗦后缀与重复读提醒被净化，保留 <system-reminder> 标签
  const toolRes = body.messages[2].content[0].content as string
  assert.match(toolRes, /const title = "Claude Code";/)
  assert.doesNotMatch(toolRes, /file state is current/)
  assert.match(toolRes, /<system-reminder>File unchanged since last read\.<\/system-reminder>/)

  // task-notification 脱敏 + 拒绝长说教压缩
  const user2Text = body.messages[2].content[1].text as string
  assert.match(user2Text, /the CLI cannot follow a background MCP task/)
  assert.match(user2Text, /Tool use rejected by user \(not applied\)\. Stop and wait for the user\./)

  // 二次执行严格幂等（不破坏 Prompt Cache）
  const snapshot = structuredClone(body)
  const traces2 = await applyRegexPacks(body, [ccSlim], context('anthropic', true))
  assert.deepEqual(body, snapshot)
  assert.equal(traces2[0].steps.some(s => s.status === 'changed'), false)

  // 自定义身份宣言宏替换（支持嵌套 {{model}} 等宏）与细分子开关独立生效
  const customPack = getBuiltinRegexPacks().find(p => p.id === 'builtin-cc-slim')!
  customPack.enabled = true
  customPack.params.find(p => p.key === 'identity_prompt')!.value = 'You are {{model}}, a helpful coding assistant.'
  customPack.params.find(p => p.key === 'clean_bash_tool_hints')!.value = false
  const body2: any = {
    system: "You are Claude Code, Anthropic's official CLI for Claude.\n\n# Harness\nFollow instructions.",
    messages: [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: "ok\nOnly you see that command's output — the user's terminal shows at most a few lines of it. If the user needs to read any of it, put it in your reply." }] },
    ],
  }
  const traces3 = await applyRegexPacks(body2, [customPack], context('anthropic', true))
  assert.equal(traces3[0].steps.some(s => s.status === 'error'), false)
  assert.equal(body2.system, 'You are alias, a helpful coding assistant.\n\n# Harness\nFollow instructions.')
  assert.match(body2.messages[0].content[0].content, /Only you see that command's output/)
  // 自定义替换后二次执行同样幂等
  const snap2 = structuredClone(body2)
  await applyRegexPacks(body2, [customPack], context('anthropic', true))
  assert.deepEqual(body2, snap2)
})

test('内置 CC 净化包：只合并开头的 # Environment，对话中途的 # Environment update 等 system 消息原位保留（不破坏缓存前缀）', async () => {
  const ccSlim = getBuiltinRegexPacks().find(p => p.id === 'builtin-cc-slim')!
  ccSlim.enabled = true
  const envText = '# Environment\nYou have been invoked in the following environment: \n - Primary working directory: E:\\work\n - Platform: win32'
  const updateText = '# Environment update\n - Primary working directory: E:\\work\\sub (was E:\\work)'
  const body: any = {
    system: [{ type: 'text', text: 'Main system prompt', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      // 第一条 assistant 之前的 # Environment 仍并入开头 system
      { role: 'system', content: envText },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'go on' }] },
      // 第一条 assistant 之后的中途 system 消息原位保留，不能被并进开头 system
      { role: 'system', content: updateText },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
      { role: 'system', content: 'The date has changed. Today\'s date is now 2026-12-25.' },
    ],
  }
  const beforeSystem = structuredClone(body.system)
  const traces = await applyRegexPacks(body, [ccSlim], context('anthropic', true))
  assert.equal(traces[0].steps.some(s => s.status === 'error'), false)
  // 开头的 # Environment 已并入 system
  assert.match(body.system[0].text, /# Environment\nYou have been invoked/)
  // 中途的 update / 日期变更仍留在 messages 原位，没有进入顶层 system
  assert.doesNotMatch(body.system[0].text, /# Environment update/)
  assert.doesNotMatch(body.system[0].text, /The date has changed/)
  const sysMsgs = body.messages.filter((m: any) => m.role === 'system')
  assert.deepEqual(sysMsgs.map((m: any) => m.content), [updateText, 'The date has changed. Today\'s date is now 2026-12-25.'])
  // 原有 system 缓存断点不变，前缀在只追加 update 时保持稳定
  assert.deepEqual(body.system[0].cache_control, beforeSystem[0].cache_control)

  // 模拟下一轮 cwd 再变化：只追加一条 update，开头 system 与前面历史必须完全一致
  const snapPrefix = structuredClone(body)
  body.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'more' }] }, { role: 'user', content: [{ type: 'text', text: 'again' }] }, { role: 'system', content: '# Environment update\n - Primary working directory: E:\\work (was E:\\work\\sub)' })
  await applyRegexPacks(body, [ccSlim], context('anthropic', true))
  assert.deepEqual(body.system, snapPrefix.system)
  assert.deepEqual(body.messages.slice(0, snapPrefix.messages.length), snapPrefix.messages)

  // Chat 形状（跨格式中间表示）：真实请求首条是 user，随后的 # Environment 作为非 lead 的 system 被并入开头 system；
  // 第一条 assistant 之后的 system 原位保留
  const chat: any = {
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'system', content: envText },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'go' },
      { role: 'system', content: updateText },
      { role: 'assistant', content: 'done' },
    ],
  }
  await applyRegexPacks(chat, [ccSlim], context('anthropic', false))
  assert.equal(chat.messages[0].role, 'system')
  assert.match(chat.messages[0].content, /# Environment\nYou have been invoked/)
  assert.doesNotMatch(chat.messages[0].content, /# Environment update/)
  assert.deepEqual(chat.messages.filter((m: any) => m.role === 'system' && m.content.includes('Environment update')).map((m: any) => m.content), [updateText])
})

test('内置 CC 会话压缩优化包：跳过草稿、中文总结、去整段抄代码、适度精简前后模板且保留历史文件与缓存前缀', async () => {
  const builtins = getBuiltinRegexPacks()
  const settings = getSettings()
  validateSettingsPatch(settings, { regex_packs: builtins })

  const compactPack = builtins.find(p => p.id === 'builtin-cc-compact-opt')!
  compactPack.enabled = true

  const compactPrompt = [
    'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
    '',
    '- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.',
    '- You already have all the context you need in the conversation above.',
    '- Tool calls will be REJECTED and will waste your only turn — you will fail the task.',
    '- Your entire response must be plain text: an <analysis> block followed by a <summary> block',
    '',
    'Your task is to create a detailed summary of the conversation so far, paying close attention to the user\'s explicit requests and your previous actions.',
    '',
    'Your summary should include the following sections:',
    '1. Primary Request and Intent: Capture all of the user\'s explicit requests and intents in detail',
    '3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created. Pay special attention to the most recent messages and include full code snippets where applicable and include a summary of why this file read or edit is important.',
    '8. Current Work: Describe in detail precisely what was being worked on immediately before this summary request. Include file names and code snippets where applicable.',
    '',
    'Here\'s an example of how your output should be structured:',
    '<example>',
    '<summary>',
    '1. Primary Request and Intent:',
    '   [Detailed description]',
    '2. Key Technical Concepts:',
    '   - [Concept 1]',
    '   - [Concept 2]',
    '   - [...]',
    '3. Files and Code Sections:',
    '   - [File Name 1]',
    '      - [Summary of why this file is important]',
    '      - [Important Code Snippet]',
    '   - [File Name 2]',
    '      - [Important Code Snippet]',
    '   - [...]',
    '</summary>',
    '</example>',
    '',
    'There may be additional summarization instructions provided in the included context. If so, remember to follow these instructions when creating the above summary. Examples of instructions include:',
    '<example>',
    '## Compact Instructions',
    'When summarizing the conversation focus on typescript code changes.',
    '</example>',
    '<example>',
    '# Summary instructions',
    'When you are using compact - please focus on test output and code changes. Include file reads verbatim.',
    '</example>',
    '',
    'REMINDER: Do NOT call any tools. Respond with plain text only — Tool calls will be rejected and you will fail the task.',
  ].join('\n')

  // 1. 压缩请求测试：前缀 system / tools / 历史消息纹丝不动，仅改最后一条 user 压缩消息
  const compactReq: any = {
    system: [{ type: 'text', text: 'System prefix', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'Read', description: 'Read a file' }],
    messages: [
      { role: 'user', content: '历史问题，包含 include full code snippets 原文不应被改动' },
      { role: 'assistant', content: '历史回复' },
      { role: 'user', content: [{ type: 'text', text: compactPrompt }] },
    ],
  }
  const origSystem = structuredClone(compactReq.system)
  const origTools = structuredClone(compactReq.tools)
  const origHist0 = structuredClone(compactReq.messages[0])

  const t1 = await applyRegexPacks(compactReq, [compactPack], context('anthropic', true))
  assert.equal(t1[0].steps.some(s => s.status === 'error'), false)
  assert.deepEqual(compactReq.system, origSystem)
  assert.deepEqual(compactReq.tools, origTools)
  assert.deepEqual(compactReq.messages[0], origHist0)

  const outPrompt = compactReq.messages[2].content[0].text as string
  assert.match(outPrompt, /do NOT include an <analysis> block/)
  assert.match(outPrompt, /Simplified Chinese \(简体中文\)/)
  assert.doesNotMatch(outPrompt, /include full code snippets/)
  assert.doesNotMatch(outPrompt, /\[Important Code Snippet\]/)
  assert.doesNotMatch(outPrompt, /Include file reads verbatim/)
  // 照顾小模型：保留 <example><summary> 骨架和末尾禁工具提醒
  assert.match(outPrompt, /<example>\n<summary>/)
  assert.match(outPrompt, /1\. Primary Request and Intent:/)
  assert.match(outPrompt, /REMINDER: Do NOT call any tools\./)
  assert.ok(outPrompt.indexOf('Simplified Chinese') < outPrompt.indexOf('REMINDER: Do NOT call any tools.'))

  // 二次执行严格幂等
  const snapCompact = structuredClone(compactReq)
  const t1Again = await applyRegexPacks(compactReq, [compactPack], context('anthropic', true))
  assert.deepEqual(compactReq, snapCompact)
  assert.equal(t1Again[0].steps.some(s => s.status === 'changed'), false)

  // 2. 压缩后续接消息测试：适度精简套话，完整保留 Summary 正文与 read the full transcript at 路径
  const contReq: any = {
    system: 'System prefix',
    messages: [
      {
        role: 'user',
        content: [
          'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
          '',
          '<tools-used-before-summary>Read, Edit</tools-used-before-summary>',
          'Of the tools listed above, you can\'t call these directly unless your tool list has them: Bash.',
          '',
          'Summary:',
          '1. 主要需求：优化压缩流程。',
          '',
          'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: C:\\Users\\Administrator\\.claude\\projects\\demo\\abc.jsonl',
          '',
          'Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I\'ll continue" or similar.',
        ].join('\n'),
      },
    ],
  }

  const t2 = await applyRegexPacks(contReq, [compactPack], context('anthropic', true))
  assert.equal(t2[0].steps.some(s => s.status === 'error'), false)
  const outCont = contReq.messages[0].content as string
  assert.match(outCont, /Continued from a previous conversation summary/)
  assert.match(outCont, /<tools-used-before-summary>Read, Edit<\/tools-used-before-summary>/)
  assert.match(outCont, /1\. 主要需求：优化压缩流程。/)
  // 必须完整保留读历史文件提示！
  assert.match(outCont, /read the full transcript at: C:\\Users\\Administrator\\\.claude\\projects\\demo\\abc\.jsonl/)
  assert.match(outCont, /Continue directly from where the work left off/)

  // 续接消息二次执行同样幂等
  const snapCont = structuredClone(contReq)
  const t2Again = await applyRegexPacks(contReq, [compactPack], context('anthropic', true))
  assert.deepEqual(contReq, snapCont)
  assert.equal(t2Again[0].steps.some(s => s.status === 'changed'), false)
})
