import { Router } from 'express'
import { abortRequest, subscribe } from '../core/liveMonitor'

/** 管理端「实时请求」：SSE 推送进行中的上游尝试，以及强制中断 */
export const liveRouter = Router()

liveRouter.get('/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders?.()
  const send = (payload: unknown) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  const { snapshot, unsubscribe } = subscribe(ops => send({ t: 'ops', now: Date.now(), ops }))
  send({ t: 'snapshot', now: Date.now(), items: snapshot })
  // 保活：防止反代在空闲时断开
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n') }, 15_000)
  req.on('close', () => {
    clearInterval(ping)
    unsubscribe()
  })
})

liveRouter.post('/:requestId/abort', (req, res) => {
  if (!abortRequest(req.params.requestId)) return res.status(404).json({ error: '请求不存在或已结束' })
  res.json({ ok: true })
})
