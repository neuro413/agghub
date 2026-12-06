import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, openLiveStream } from '../api/client'
import { Button } from '../components/Button'
import { IconPulse, IconStop } from '../components/Icons'
import { Modal } from '../components/Modal'
import { PageHead } from '../components/PageHead'
import { EmptyState } from '../components/EmptyState'
import { useToast } from '../components/Toast'
import { Markdown } from '../lib/markdown'
import { fmtNum } from '../lib/format'

// ── 与服务端 liveMonitor.ts 对应的数据结构 ──
type BlockKind = 'thinking' | 'text' | 'tool' | 'refusal' | 'media'
type Status = 'waiting' | 'streaming' | 'success' | 'error' | 'cancelled' | 'aborted' | 'race_lost'
interface Block {
  kind: BlockKind
  name?: string
  text: string
}
interface Item {
  id: string
  requestId: string
  seq: number
  race: number
  model: string
  upstreamModel: string
  channel: string
  keyLabel: string | null
  entryFormat: string
  upstreamWire: string
  mode: 'stream' | 'fake' | 'nonstream'
  question: string
  startedAt: number
  firstAt: number | null
  endedAt: number | null
  status: Status
  error: string | null
  blocks: Block[]
  chars: number
  truncated: boolean
  /** 服务端已移除，但弹窗还开着所以暂留 */
  gone?: boolean
}
type Op =
  | { t: 'add'; item: Item }
  | { t: 'patch'; id: string; patch: Partial<Item> }
  | { t: 'block'; id: string; i: number; kind: BlockKind; name?: string }
  | { t: 'text'; id: string; i: number; s: string }
  | { t: 'remove'; id: string }
type Message = { t: 'snapshot'; now: number; items: Item[] } | { t: 'ops'; now: number; ops: Op[] }

const STATUS_TEXT: Record<Status, string> = {
  waiting: '等待上游',
  streaming: '输出中',
  success: '已完成',
  error: '失败',
  cancelled: '客户端断开',
  aborted: '已中断',
  race_lost: '竞速落选',
}
const WIRE_TEXT: Record<string, string> = { openai: 'OpenAI', anthropic: 'Claude', responses: 'Responses', gemini: 'Gemini' }
const isActive = (s: Status) => s === 'waiting' || s === 'streaming'

/** 速度采样：本地时间 → 当时的累计字数 */
type Sample = { t: number; chars: number }
const SPEED_WINDOW = 3000

/** 最近 3 秒的输出速度（字/秒）；结束后为全程平均 */
function speedOf(item: Item, samples: Sample[] | undefined, now: number, offset: number): number {
  if (item.firstAt == null || !item.chars) return 0
  const first = item.firstAt - offset
  if (!isActive(item.status)) {
    const span = ((item.endedAt ?? now + offset) - item.firstAt) / 1000
    return span > 0.3 ? item.chars / span : 0
  }
  const from = Math.max(now - SPEED_WINDOW, first)
  let base = 0
  for (const s of samples ?? []) {
    if (s.t <= from) base = s.chars
    else break
  }
  const span = (now - from) / 1000
  return span > 0.3 ? Math.max(0, item.chars - base) / span : 0
}

function fmtSec(ms: number): string {
  if (ms < 0) ms = 0
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const m = Math.floor(ms / 60_000)
  return `${m}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}s`
}

/** 工具参数：能解析成 JSON 就格式化，否则原样（流式过程中参数往往还不完整） */
function prettyArgs(text: string): string {
  const t = text.trim()
  if (!t) return ''
  try {
    return JSON.stringify(JSON.parse(t), null, 2)
  } catch {
    return text
  }
}

/** 卡片缩略只显示末尾这么多字 */
const CARD_TAIL = 1200

/** 从末尾取若干块，凑够 CARD_TAIL 字 */
function tailBlocks(blocks: Block[]): { block: Block; text: string; cut: boolean }[] {
  const out: { block: Block; text: string; cut: boolean }[] = []
  let left = CARD_TAIL
  for (let i = blocks.length - 1; i >= 0 && left > 0; i--) {
    const b = blocks[i]
    const cut = b.text.length > left
    out.unshift({ block: b, text: cut ? b.text.slice(-left) : b.text, cut })
    left -= b.text.length
  }
  return out
}

function BlockLabel({ block }: { block: Block }) {
  if (block.kind === 'thinking') return <span className="ah-rt-label is-thinking">思考</span>
  if (block.kind === 'tool') return <span className="ah-rt-label is-tool">工具 · {block.name || 'tool'}</span>
  if (block.kind === 'refusal') return <span className="ah-rt-label is-refusal">拒绝</span>
  if (block.kind === 'media') return <span className="ah-rt-label is-media">{block.name || '媒体'}</span>
  return null
}

/** 卡片内容区：末尾几段，自动滚到底 */
function CardBody({ item }: { item: Item }) {
  const ref = useRef<HTMLDivElement>(null)
  const parts = tailBlocks(item.blocks)
  useLayoutEffect(() => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  })
  return (
    <div className="ah-rt-body" ref={ref}>
      {!parts.length && (
        <div className="ah-rt-placeholder">
          {item.status === 'waiting' ? (item.mode === 'stream' ? '等待上游首个输出…' : '等待上游完整响应…') : '没有输出内容'}
        </div>
      )}
      {parts.map(({ block, text, cut }, i) => (
        <div key={i} className={`ah-rt-seg is-${block.kind}`}>
          {(!cut || block.kind !== 'text') && <BlockLabel block={block} />}
          <span className="ah-rt-seg-text">{cut ? '…' + text : text}</span>
        </div>
      ))}
      {item.status === 'streaming' && <span className="ah-rt-caret" />}
    </div>
  )
}

function MetaTags({ item }: { item: Item }) {
  return (
    <>
      <span className="ah-tag" title="渠道">{item.channel}</span>
      {item.keyLabel && <span className="ah-tag" title="上游 key">{item.keyLabel}</span>}
      <span className="ah-tag" title="本请求内的第几次尝试">第 {item.seq} 次</span>
      {item.race > 1 && <span className="ah-tag ah-tag-warn" title="多 key 竞速路数">竞速 ×{item.race}</span>}
      {item.mode !== 'stream' && <span className="ah-tag">{item.mode === 'fake' ? '假流式' : '非流式'}</span>}
      <span className="ah-tag" title="上游协议">{WIRE_TEXT[item.upstreamWire] ?? item.upstreamWire}</span>
    </>
  )
}

function StatusPill({ status }: { status: Status }) {
  const tone = status === 'success' ? 'ok' : status === 'error' ? 'err' : status === 'streaming' ? 'warn' : ''
  return <span className={`ah-pill ${tone}`}>{STATUS_TEXT[status]}</span>
}

function LiveCard({ item, now, offset, speed, onOpen, onAbort }: { item: Item; now: number; offset: number; speed: number; onOpen: () => void; onAbort: () => void }) {
  const active = isActive(item.status)
  const elapsed = (item.endedAt ?? now + offset) - item.startedAt
  return (
    <div
      className={`ah-rt-card is-${item.status}`}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen()
      }}
    >
      <div className="ah-rt-head">
        <span className={`ah-rt-dot is-${item.status}`} />
        <b className="ah-rt-model" title={item.upstreamModel !== item.model ? `${item.model} → ${item.upstreamModel}` : item.model}>
          {item.model}
          {item.upstreamModel !== item.model && <span className="ah-rt-upstream"> → {item.upstreamModel}</span>}
        </b>
        <span className="ah-rt-elapsed ah-num">{fmtSec(elapsed)}</span>
        {active && (
          <button
            type="button"
            className="ah-iconbtn is-danger ah-rt-stop"
            title="强制中断这个请求"
            aria-label="强制中断这个请求"
            onClick={(e) => {
              e.stopPropagation()
              onAbort()
            }}
          >
            <IconStop size={14} />
          </button>
        )}
      </div>
      <div className="ah-rt-meta">
        <StatusPill status={item.status} />
        <MetaTags item={item} />
      </div>
      {item.question && (
        <div className="ah-rt-q" title={item.question.slice(0, 500)}>
          <span className="ah-rt-q-label">问</span>
          <span className="ah-rt-q-text">{item.question}</span>
        </div>
      )}
      <CardBody item={item} />
      {item.error && !active && item.status !== 'race_lost' && <div className="ah-rt-error" title={item.error}>{item.error}</div>}
      <div className="ah-rt-foot ah-num">
        <span title="从本次尝试开始到上游首个输出">首字 {item.firstAt != null ? fmtSec(item.firstAt - item.startedAt) : '—'}</span>
        <span title={active ? '最近 3 秒的输出速度' : '全程平均输出速度'}>{speed ? `${speed.toFixed(speed < 10 ? 1 : 0)} 字/s` : '— 字/s'}</span>
        <span>{fmtNum(item.chars)} 字{item.truncated ? '（已截断）' : ''}</span>
      </div>
    </div>
  )
}

/** 放大查看：完整内容，实时更新 */
function LiveDetail({ item, now, offset, speed, onClose, onAbort }: { item: Item; now: number; offset: number; speed: number; onClose: () => void; onAbort: () => void }) {
  const [plain, setPlain] = useState(false)
  const [qOpen, setQOpen] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  // 用户停在底部时跟随新内容；往上翻看时不打扰
  const stick = useRef(true)
  const active = isActive(item.status)
  const elapsed = (item.endedAt ?? now + offset) - item.startedAt
  const textLen = item.blocks.reduce((n, b) => n + b.text.length, 0)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [textLen, item.blocks.length])
  return (
    <Modal
      title={`${item.model} · 第 ${item.seq} 次尝试`}
      size="xl"
      onClose={onClose}
      footer={
        <>
          <div className="ah-md-switch" role="group" aria-label="正文显示方式">
            <button type="button" className={plain ? '' : 'is-on'} onClick={() => setPlain(false)}>
              渲染
            </button>
            <button type="button" className={plain ? 'is-on' : ''} onClick={() => setPlain(true)}>
              纯文本
            </button>
          </div>
          <span style={{ flex: 1 }} />
          {active && (
            <Button variant="danger" icon={<IconStop size={14} />} onClick={onAbort}>
              强制中断
            </Button>
          )}
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="ah-rt-detail-meta">
        <StatusPill status={item.status} />
        <MetaTags item={item} />
        {item.upstreamModel !== item.model && <span className="ah-tag" title="上游模型">→ {item.upstreamModel}</span>}
        {item.gone && <span className="ah-tag">已从列表移除</span>}
      </div>
      <div className="ah-rt-detail-stats ah-num">
        <span>已用时 <b>{fmtSec(elapsed)}</b></span>
        <span>首字 <b>{item.firstAt != null ? fmtSec(item.firstAt - item.startedAt) : '—'}</b></span>
        <span>{active ? '实时速度' : '平均速度'} <b>{speed ? `${speed.toFixed(speed < 10 ? 1 : 0)} 字/s` : '—'}</b></span>
        <span>输出 <b>{fmtNum(item.chars)} 字</b></span>
      </div>
      {item.question && (
        <div className={`ah-rt-detail-q${qOpen ? ' is-open' : ''}`}>
          <div className="ah-rt-detail-q-head">
            <span className="ah-rt-q-label">用户最后一条提问</span>
            {item.question.length > 200 && (
              <button type="button" className="ah-rt-link" onClick={() => setQOpen((v) => !v)}>
                {qOpen ? '收起' : '展开'}
              </button>
            )}
          </div>
          <div className="ah-rt-detail-q-text">{item.question}</div>
        </div>
      )}
      {item.error && <div className={`ah-rt-detail-error${item.status === 'race_lost' ? ' is-soft' : ''}`}>{item.error}</div>}
      <div
        className="ah-rt-detail-body"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {!item.blocks.length && (
          <div className="ah-rt-placeholder">{item.status === 'waiting' ? '等待上游输出…' : '没有输出内容'}</div>
        )}
        {item.blocks.map((b, i) => (
          <DetailBlock key={i} block={b} plain={plain} />
        ))}
        {item.status === 'streaming' && <span className="ah-rt-caret" />}
        {item.truncated && <div className="ah-rt-placeholder">内容超过 100 万字，后续输出不再显示</div>}
      </div>
    </Modal>
  )
}

function DetailBlock({ block, plain }: { block: Block; plain: boolean }) {
  const [open, setOpen] = useState(true)
  const args = useMemo(() => (block.kind === 'tool' ? prettyArgs(block.text) : ''), [block.kind, block.text])
  if (block.kind === 'thinking') {
    return (
      <div className={`ah-rt-block is-thinking${open ? '' : ' is-folded'}`}>
        <button type="button" className="ah-rt-block-head" onClick={() => setOpen((v) => !v)}>
          <span className="ah-rt-label is-thinking">思考</span>
          <span className="ah-mini ah-muted">{fmtNum(block.text.length)} 字 · 点击{open ? '折叠' : '展开'}</span>
        </button>
        {open && <div className="ah-rt-block-text">{block.text}</div>}
      </div>
    )
  }
  if (block.kind === 'tool') {
    return (
      <div className="ah-rt-block is-tool">
        <div className="ah-rt-block-head">
          <span className="ah-rt-label is-tool">调用工具</span>
          <b className="ah-rt-tool-name">{block.name || 'tool'}</b>
        </div>
        {args && <pre className="ah-rt-tool-args">{args}</pre>}
      </div>
    )
  }
  if (block.kind === 'refusal') return <div className="ah-rt-block is-refusal">{block.text}</div>
  if (block.kind === 'media') {
    return (
      <div className="ah-rt-block is-media">
        <span className="ah-rt-label is-media">{block.name || '媒体'}</span> <span className="ah-mini">{block.text}</span>
      </div>
    )
  }
  return plain ? <div className="ah-rt-block is-text ah-rt-plain">{block.text}</div> : <Markdown content={block.text} className="ah-rt-block is-text" />
}

export function LivePage() {
  const toast = useToast()
  const store = useRef(new Map<string, Item>())
  const samples = useRef(new Map<string, Sample[]>())
  /** 服务端时钟 - 本地时钟 */
  const offset = useRef(0)
  const openIdRef = useRef<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [, setVersion] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [conn, setConn] = useState<'connecting' | 'open' | 'closed'>('connecting')

  const bump = () => setVersion((v) => v + 1)
  const sample = (item: Item) => {
    const t = Date.now()
    const list = samples.current.get(item.id) ?? []
    list.push({ t, chars: item.chars })
    // 只保留窗口内的采样，外加窗口前最后一个作为基准
    while (list.length > 2 && list[1].t < t - SPEED_WINDOW - 500) list.shift()
    samples.current.set(item.id, list)
  }

  const handle = useCallback((msg: Message) => {
    offset.current = msg.now - Date.now()
    const map = store.current
    if (msg.t === 'snapshot') {
      const keep = openIdRef.current ? map.get(openIdRef.current) : undefined
      map.clear()
      samples.current.clear()
      for (const it of msg.items) map.set(it.id, it)
      if (keep && !map.has(keep.id)) map.set(keep.id, { ...keep, gone: true })
      bump()
      return
    }
    const touched = new Set<Item>()
    for (const op of msg.ops) {
      if (op.t === 'add') {
        map.set(op.item.id, op.item)
        continue
      }
      const it = map.get(op.id)
      if (!it) continue
      if (op.t === 'patch') Object.assign(it, op.patch)
      else if (op.t === 'block') {
        const old = it.blocks[op.i]
        it.blocks[op.i] = { kind: op.kind, ...(op.name ? { name: op.name } : {}), text: old?.text ?? '' }
      } else if (op.t === 'text') {
        const b = (it.blocks[op.i] ??= { kind: 'text', text: '' })
        // 替换对象，让依赖文本的 useMemo 失效
        it.blocks[op.i] = { ...b, text: b.text + op.s }
        it.chars += op.s.length
        touched.add(it)
      } else if (op.t === 'remove') {
        if (openIdRef.current === op.id) it.gone = true
        else {
          map.delete(op.id)
          samples.current.delete(op.id)
        }
      }
    }
    for (const it of touched) sample(it)
    bump()
  }, [])

  // SSE 推送：断开后 2 秒重连，重连时用服务端快照重建
  useEffect(() => {
    const ctrl = new AbortController()
    const run = async () => {
      while (!ctrl.signal.aborted) {
        try {
          setConn('connecting')
          const r = await openLiveStream(ctrl.signal)
          setConn('open')
          const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
          let buf = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buf += value
            let idx: number
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const frame = buf.slice(0, idx)
              buf = buf.slice(idx + 2)
              const data = frame
                .split('\n')
                .filter((l) => l.startsWith('data: '))
                .map((l) => l.slice(6))
                .join('\n')
              if (data) handle(JSON.parse(data))
            }
          }
        } catch {
          if (ctrl.signal.aborted) return
        }
        setConn('closed')
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
    run()
    return () => ctrl.abort()
  }, [handle])

  // 计时器：已用时与实时速度每 0.5 秒刷新一次
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [])

  const items = [...store.current.values()].filter((it) => !it.gone)
  // 同一请求的各次尝试排在一起；请求按开始时间先后，位置稳定不跳动
  const reqStart = new Map<string, number>()
  for (const it of items) reqStart.set(it.requestId, Math.min(reqStart.get(it.requestId) ?? Infinity, it.startedAt))
  items.sort((a, b) => reqStart.get(a.requestId)! - reqStart.get(b.requestId)! || a.requestId.localeCompare(b.requestId) || a.seq - b.seq)

  const speeds = new Map(items.map((it) => [it.id, speedOf(it, samples.current.get(it.id), now, offset.current)]))
  const activeItems = items.filter((it) => isActive(it.status))
  const activeReqs = new Set(activeItems.map((it) => it.requestId)).size
  const totalSpeed = activeItems.reduce((n, it) => n + (speeds.get(it.id) ?? 0), 0)

  const abort = async (item: Item) => {
    if (!window.confirm(`确认强制中断这个 ${item.model} 请求？\n客户端会收到「管理员中断了请求」的错误，包括它的所有重试与竞速尝试。`)) return
    try {
      await api.abortLive(item.requestId)
      toast('ok', '已中断')
    } catch (e) {
      toast('err', (e as Error).message)
    }
  }

  const open = (id: string) => {
    openIdRef.current = id
    setOpenId(id)
  }
  // 保持引用稳定：Modal 的 effect 依赖 onClose，计时器每 0.5 秒重渲染时不应反复重绑
  const close = useCallback(() => {
    const id = openIdRef.current
    openIdRef.current = null
    setOpenId(null)
    // 弹窗期间已被服务端移除的，关闭时一并清理
    if (id && store.current.get(id)?.gone) {
      store.current.delete(id)
      samples.current.delete(id)
    }
  }, [])
  const opened = openId ? store.current.get(openId) : undefined

  return (
    <div className="ah-fade-up ah-rt-page">
      <PageHead
        title="实时请求"
        sub={
          <span className="ah-rt-conn">
            <span className={`ah-dot ${conn === 'open' ? 'ok' : conn === 'connecting' ? 'warn' : 'err'}`} />
            {conn === 'open' ? '实时连接中，展示上游原始输出；结束的请求保留 30 秒' : conn === 'connecting' ? '正在连接…' : '连接已断开，2 秒后重连'}
          </span>
        }
      />
      <div className="ah-kpis ah-rt-kpis">
        <div className="ah-kpi">
          <div className="ah-kpi-label">进行中请求</div>
          <div className="ah-kpi-val ah-num">{activeReqs}</div>
        </div>
        <div className="ah-kpi">
          <div className="ah-kpi-label">进行中上游尝试</div>
          <div className="ah-kpi-val ah-num">{activeItems.length}</div>
        </div>
        <div className="ah-kpi">
          <div className="ah-kpi-label">总输出速度</div>
          <div className="ah-kpi-val ah-num">
            {totalSpeed.toFixed(0)}
            <small> 字/s</small>
          </div>
        </div>
        <div className="ah-kpi">
          <div className="ah-kpi-label">刚结束（保留中）</div>
          <div className="ah-kpi-val ah-num">{items.length - activeItems.length}</div>
        </div>
      </div>
      {items.length ? (
        <div className="ah-rt-grid">
          {items.map((it) => (
            <LiveCard key={it.id} item={it} now={now} offset={offset.current} speed={speeds.get(it.id) ?? 0} onOpen={() => open(it.id)} onAbort={() => abort(it)} />
          ))}
        </div>
      ) : (
        <EmptyState icon={<IconPulse size={30} />} title="当前没有进行中的请求" desc="有请求经过网关时，会在这里实时显示上游的输出" />
      )}
      {opened && (
        <LiveDetail
          item={opened}
          now={now}
          offset={offset.current}
          speed={speedOf(opened, samples.current.get(opened.id), now, offset.current)}
          onClose={close}
          onAbort={() => abort(opened)}
        />
      )}
    </div>
  )
}
