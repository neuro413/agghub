import { Router } from 'express'
import { db } from '../db'
import { bumpLogsVersion, clearAllLogs, hydrateLogRow, LOG_BODY_FIELDS, logsRevision } from '../stats/recorder'
import type { LogBodyField } from '../types'

export const logsRouter = Router()

/** 门户用户名（当前名称；用户已删除时为 null） */
const USER_NAME = '(SELECT username FROM users WHERE users.id = request_logs.user_id) AS user_name'
/** 门户用户绑定的 Discord 用户名 */
const USER_DISCORD_NAME = '(SELECT discord_username FROM users WHERE users.id = request_logs.user_id) AS user_discord_name'

const FACETS_TTL_MS = 30_000
let facetsCache: { rev: string; expiresAt: number; payload: unknown } | null = null

// 列表（不含大正文，节省流量；展开时再取详情）
logsRouter.get('/', (req, res) => {
  const rawLimit = Math.floor(Number(req.query.limit))
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50
  const rawOffset = Math.floor(Number(req.query.offset))
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0

  const where: string[] = []
  const args: any[] = []
  // 默认只列每次请求的最终结果（与统计口径一致）；?include_retries=1 查看重试中的中间尝试
  if (req.query.include_retries !== '1') where.push('is_retry = 0')
  if (req.query.status === 'success' || req.query.status === 'error') {
    where.push('status = ?')
    args.push(req.query.status)
  }
  if (req.query.channel_id) {
    where.push('channel_id = ?')
    args.push(Number(req.query.channel_id))
  }
  if (req.query.model) {
    where.push('model = ?')
    args.push(String(req.query.model))
  }
  if (req.query.entry_format === 'openai' || req.query.entry_format === 'anthropic' || req.query.entry_format === 'responses') {
    where.push('entry_format = ?')
    args.push(req.query.entry_format)
  }
  if (req.query.is_stream === '0' || req.query.is_stream === '1') {
    where.push('is_stream = ?')
    args.push(Number(req.query.is_stream))
  }
  const keyId = Number(req.query.key_id)
  if (req.query.key_id && Number.isSafeInteger(keyId) && keyId > 0) {
    where.push('key_id = ?')
    args.push(keyId)
  }
  if (req.query.source === 'owner') {
    // 旧日志 source 为 NULL，视同 owner
    where.push("(source = 'owner' OR source IS NULL)")
  } else if (['lan_key', 'public_key', 'user', 'probe'].includes(String(req.query.source))) {
    where.push('source = ?')
    args.push(req.query.source)
  }
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
  if (q) {
    // 关键词按字面匹配；门户用户名 / Discord 用户名经 users 表反查，Discord ID 与请求 ID 精确匹配
    const kw = `%${q.replace(/[\\%_]/g, m => '\\' + m)}%`
    where.push(`(model LIKE ? ESCAPE '\\' OR channel_name LIKE ? ESCAPE '\\' OR upstream_model LIKE ? ESCAPE '\\'
      OR error_message LIKE ? ESCAPE '\\' OR key_name LIKE ? ESCAPE '\\' OR client_ip LIKE ? ESCAPE '\\' OR proxy_node LIKE ? ESCAPE '\\' OR request_id = ?
      OR user_id IN (SELECT id FROM users WHERE username LIKE ? ESCAPE '\\' OR discord_username LIKE ? ESCAPE '\\' OR discord_id = ?))`)
    args.push(kw, kw, kw, kw, kw, kw, kw, q, kw, kw, q)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM request_logs ${whereSql}`).get(...args) as { n: number }).n

  const rows = db
    .prepare(
      `SELECT l.id, l.created_at, l.channel_id, l.channel_name, l.entry_format, l.model, l.upstream_model,
              l.status, l.status_code, l.latency_ms, l.request_id, l.attempt_latency_ms, l.first_token_ms,
              l.response_body_truncated, l.upstream_response_body_truncated,
              l.prompt_tokens, l.completion_tokens, l.total_tokens,
              l.cache_read_tokens, l.cache_write_tokens,
              l.retry_count, l.is_stream, l.error_message, l.client_error, l.preprocessed, l.pseudo_thinking,
              l.source, l.key_id, l.key_name, l.client_ip, l.quota_points, l.user_id, l.group_name, l.channel_key, l.proxy_node,
              u.username AS user_name, u.discord_username AS user_discord_name
       FROM (
         SELECT id, created_at, channel_id, channel_name, entry_format, model, upstream_model,
                status, status_code, latency_ms, request_id, attempt_latency_ms, first_token_ms,
                response_body_truncated, upstream_response_body_truncated,
                prompt_tokens, completion_tokens, total_tokens,
                cache_read_tokens, cache_write_tokens,
                retry_count, is_stream, error_message, client_error, preprocessed, pseudo_thinking,
                source, key_id, key_name, client_ip, quota_points, user_id, group_name, channel_key, proxy_node
         FROM request_logs ${whereSql}
         ORDER BY created_at DESC LIMIT ? OFFSET ?
       ) l LEFT JOIN users u ON u.id = l.user_id`,
    )
    .all(...args, limit, offset)

  res.json({ total, limit, offset, items: rows })
})

// 可选项（供前端筛选下拉：出现过的模型 / 渠道）；随日志修订戳强一致缓存，避免每次打开日志页全表扫三遍
logsRouter.get('/facets', (_req, res) => {
  const rev = logsRevision()
  const now = Date.now()
  if (facetsCache && facetsCache.rev === rev && facetsCache.expiresAt > now) {
    return res.json(facetsCache.payload)
  }
  const models = db
    .prepare(`SELECT model, COUNT(*) AS n FROM request_logs WHERE model IS NOT NULL GROUP BY model ORDER BY n DESC LIMIT 100`)
    .all() as { model: string; n: number }[]
  const channels = db
    .prepare(
      `SELECT channel_id, channel_name, COUNT(*) AS n FROM request_logs
       WHERE channel_id IS NOT NULL GROUP BY channel_id ORDER BY n DESC LIMIT 100`,
    )
    .all() as { channel_id: number; channel_name: string; n: number }[]
  const keys = db
    .prepare(
      `SELECT key_id, MAX(key_name) AS key_name, COUNT(*) AS n FROM request_logs
       WHERE key_id IS NOT NULL GROUP BY key_id ORDER BY n DESC LIMIT 100`,
    )
    .all() as { key_id: number; key_name: string; n: number }[]
  const payload = { models, channels, keys }
  facetsCache = { rev, expiresAt: now + FACETS_TTL_MS, payload }
  res.json(payload)
})

// 单条详情：fields 为空时只取元数据，省略时维持完整详情接口。
logsRouter.get('/:id', (req, res) => {
  let fields: LogBodyField[] | undefined
  if (req.query.fields !== undefined) {
    if (typeof req.query.fields !== 'string') return res.status(400).json({ error: 'fields 必须为逗号分隔的字段名' })
    const names = req.query.fields === '' ? [] : req.query.fields.split(',')
    if (names.some(field => !LOG_BODY_FIELDS.includes(field as LogBodyField))) return res.status(400).json({ error: '未知日志正文字段' })
    fields = [...new Set(names)] as LogBodyField[]
  }
  const row = db.prepare(`SELECT *, ${USER_NAME}, ${USER_DISCORD_NAME} FROM request_logs WHERE id = ?`).get(Number(req.params.id))
  if (!row) return res.status(404).json({ error: 'not found' })
  res.json(hydrateLogRow(row, fields))
})

// 删除单条
logsRouter.delete('/:id', (req, res) => {
  if (db.prepare('DELETE FROM request_logs WHERE id = ?').run(Number(req.params.id)).changes > 0) bumpLogsVersion()
  res.json({ ok: true })
})

// 清空日志
logsRouter.delete('/', (_req, res) => {
  clearAllLogs()
  res.json({ ok: true })
})
