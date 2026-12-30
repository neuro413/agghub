import type {
  Announcement,
  AnnouncementInput,
  ApiKeyInput,
  ApiKeyView,
  BillingPreviewInput,
  BillingPreviewResult,
  Channel,
  ChannelGroup,
  ChannelKeyStatus,
  ChannelGroupInput,
  ChannelGroupView,
  CompressionTestResult,
  CompressionUnsupported,
  DiscordGuild,
  DiscordGuildRanking,
  KeyQuotaOp,
  KeyUsageDay,
  UserListResult,
  UserView,
  LogDetail,
  LogBodyField,
  OpenRouterPrice,
  PartialLogDetail,
  LogFacets,
  LogItem,
  PackTestResult,
  ParamRule,
  ParamTestResult,
  RegexPack,
  Settings,
  Stats,
  SystemInfo,
  TestResult,
  ThinkingDetail,
  ThinkingEntry,
  DelayResult,
  PoolBatchAction,
  PoolCoreStatus,
  PoolImportResult,
  PoolMatch,
  PoolNodeView,
  PoolSettings,
  PoolStatus,
  PoolSubscription,
  PoolSubscriptionInput,
  PoolTestProgress,
} from '../types'

const BASE = '/api'
const TOKEN_KEY = 'agghub_token'

function getStoredToken(): string {
  return localStorage.getItem(TOKEN_KEY) || ''
}

export function setStoredToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
}

// 服务端设置了访问令牌而本地没有/不对时，由 App 弹出令牌输入
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn
}

async function req<T>(path: string, opts?: RequestInit): Promise<T> {
  const token = getStoredToken()
  const r = await fetch(BASE + path, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-api-key': token } : {}),
      ...(opts?.headers as Record<string, string> | undefined),
    },
  })
  opts?.signal?.throwIfAborted()
  if (r.status === 401) {
    onUnauthorized?.()
    throw new Error('需要访问令牌')
  }
  if (!r.ok) {
    let msg = `HTTP ${r.status}`
    try {
      const j: any = await r.json()
      msg = typeof j.error === 'string' ? j.error : j.error?.message || j.message || msg
    } catch {}
    throw new Error(msg)
  }
  if (r.status === 204) return undefined as T
  return r.json()
}

export const api = {
  // ── 渠道 ──
  listChannels: (signal?: AbortSignal) => req<Channel[]>('/channels', { signal }),
  createChannel: (data: Partial<Channel>) => req<Channel>('/channels', { method: 'POST', body: JSON.stringify(data) }),
  updateChannel: (id: number, data: Partial<Channel>) =>
    req<Channel>(`/channels/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteChannel: (id: number) => req<{ ok: boolean }>(`/channels/${id}`, { method: 'DELETE' }),
  testChannel: (data: Partial<Channel>) =>
    req<TestResult>('/channels/test', { method: 'POST', body: JSON.stringify(data) }),
  channelKeys: (id: number) => req<ChannelKeyStatus[]>(`/channels/${id}/keys`),
  resetChannelKeys: (id: number, fingerprint?: string) =>
    req<ChannelKeyStatus[]>(`/channels/${id}/keys/reset`, { method: 'POST', body: JSON.stringify({ fingerprint }) }),
  testChannelCompression: (data: Partial<Channel> & { test_model?: string }) =>
    req<CompressionTestResult>('/channels/test-compression', { method: 'POST', body: JSON.stringify(data) }),
  resetChannelCompression: (id: number) =>
    req<{ unsupported: CompressionUnsupported[] }>(`/channels/${id}/compression/reset`, { method: 'POST' }),

  // ── 分发与令牌 ──
  listKeys: (signal?: AbortSignal) => req<ApiKeyView[]>('/keys', { signal }),
  createKey: (data: ApiKeyInput) => req<ApiKeyView>('/keys', { method: 'POST', body: JSON.stringify(data) }),
  updateKey: (id: number, data: ApiKeyInput) => req<ApiKeyView>(`/keys/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteKey: (id: number) => req<{ ok: boolean }>(`/keys/${id}`, { method: 'DELETE' }),
  regenerateKey: (id: number) => req<ApiKeyView>(`/keys/${id}/regenerate`, { method: 'POST' }),
  keyQuota: (id: number, op: KeyQuotaOp) => req<ApiKeyView>(`/keys/${id}/quota`, { method: 'POST', body: JSON.stringify(op) }),
  keyUsage: (id: number, days: number, signal?: AbortSignal) => req<KeyUsageDay[]>(`/keys/${id}/usage?days=${days}`, { signal }),
  getSystem: (signal?: AbortSignal) => req<SystemInfo>('/system', { signal }),
  billingPreview: (data: BillingPreviewInput) => req<BillingPreviewResult>('/billing/preview', { method: 'POST', body: JSON.stringify(data) }),
  openRouterPrices: (signal?: AbortSignal) => req<OpenRouterPrice[]>('/billing/openrouter', { signal }),

  // ── 分组 ──
  listGroups: (signal?: AbortSignal) => req<ChannelGroupView[]>('/groups', { signal }),
  createGroup: (data: ChannelGroupInput) => req<ChannelGroup>('/groups', { method: 'POST', body: JSON.stringify(data) }),
  updateGroup: (name: string, data: ChannelGroupInput) =>
    req<ChannelGroup>(`/groups/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteGroup: (name: string) => req<{ ok: boolean }>(`/groups/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // ── 门户公告（通知正文走设置项 portal_notice）──
  listAnnouncements: (signal?: AbortSignal) => req<Announcement[]>('/announcements', { signal }),
  createAnnouncement: (data: AnnouncementInput) => req<Announcement>('/announcements', { method: 'POST', body: JSON.stringify(data) }),
  updateAnnouncement: (id: number, data: AnnouncementInput) =>
    req<Announcement>(`/announcements/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAnnouncement: (id: number) => req<{ ok: boolean }>(`/announcements/${id}`, { method: 'DELETE' }),

  // ── 门户用户 ──
  listUsers: (p: { q?: string; page?: number; size?: number }, signal?: AbortSignal) => {
    const query = new URLSearchParams()
    if (p.q) query.set('q', p.q)
    if (p.page) query.set('page', String(p.page))
    if (p.size) query.set('size', String(p.size))
    return req<UserListResult>(`/users?${query.toString()}`, { signal })
  },
  setUserStatus: (id: number, status: number) => req<UserView>(`/users/${id}`, { method: 'PUT', body: JSON.stringify({ status }) }),
  setUserGroups: (id: number, groups: string[]) => req<UserView>(`/users/${id}/groups`, { method: 'PUT', body: JSON.stringify({ groups }) }),
  adjustUserQuota: (id: number, delta: number) => req<UserView>(`/users/${id}/quota`, { method: 'POST', body: JSON.stringify({ delta }) }),
  resetUserPassword: (id: number, password: string) => req<{ ok: boolean }>(`/users/${id}/password`, { method: 'POST', body: JSON.stringify({ password }) }),
  deleteUser: (id: number) => req<{ ok: boolean }>(`/users/${id}`, { method: 'DELETE' }),
  clearUsers: () => req<{ ok: boolean; deleted: number }>('/users', { method: 'DELETE' }),
  listUserKeys: (id: number, signal?: AbortSignal) => req<ApiKeyView[]>(`/users/${id}/keys`, { signal }),
  listUserDiscordGuilds: (id: number, signal?: AbortSignal) => req<DiscordGuild[]>(`/users/${id}/discord-guilds`, { signal }),

  // ── 设置 ──
  getSettings: (signal?: AbortSignal) => req<Settings>('/settings', { signal }),
  updateSettings: (data: Partial<Settings>) => req<Settings>('/settings', { method: 'PUT', body: JSON.stringify(data) }),
  uploadBrandIcon: (data: string) => req<Settings>('/settings/brand-icon', { method: 'PUT', body: JSON.stringify({ data }) }),
  uploadBackground: (data: string) => req<Settings>('/settings/background', { method: 'PUT', body: JSON.stringify({ data }) }),

  // ── 统计 ──
  getStats: (range: string, signal?: AbortSignal, filters: { key_id?: number; source?: string } = {}) => {
    const query = new URLSearchParams({ range })
    if (filters.key_id != null) query.set('key_id', String(filters.key_id))
    if (filters.source) query.set('source', filters.source)
    return req<Stats>(`/stats?${query.toString()}`, { signal })
  },
  getDiscordGuildRanking: (signal?: AbortSignal) => req<DiscordGuildRanking>('/stats/discord-guilds', { signal }),

  // ── 日志 ──
  listLogs: (
    p: {
      limit?: number
      offset?: number
      status?: string
      channel_id?: number
      model?: string
      entry_format?: string
      is_stream?: string
      q?: string
      key_id?: number
      source?: string
    } = {},
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams()
    if (p.limit != null) query.set('limit', String(p.limit))
    if (p.offset != null) query.set('offset', String(p.offset))
    if (p.status) query.set('status', p.status)
    if (p.channel_id != null) query.set('channel_id', String(p.channel_id))
    if (p.model) query.set('model', p.model)
    if (p.entry_format) query.set('entry_format', p.entry_format)
    if (p.is_stream) query.set('is_stream', p.is_stream)
    if (p.q) query.set('q', p.q)
    if (p.key_id != null) query.set('key_id', String(p.key_id))
    if (p.source) query.set('source', p.source)
    return req<{ total: number; limit: number; offset: number; items: LogItem[] }>(`/logs?${query.toString()}`, { signal })
  },
  getLog: (id: number, signal?: AbortSignal) => req<LogDetail>(`/logs/${id}`, { signal }),
  getLogFields: (id: number, fields: LogBodyField[], signal?: AbortSignal) =>
    req<PartialLogDetail>(`/logs/${id}?${new URLSearchParams({ fields: fields.join(',') })}`, { signal }),
  getLogFacets: (signal?: AbortSignal) => req<LogFacets>('/logs/facets', { signal }),
  deleteLog: (id: number) => req<{ ok: boolean }>(`/logs/${id}`, { method: 'DELETE' }),
  clearLogs: () => req<{ ok: boolean }>('/logs', { method: 'DELETE' }),

  // ── 思维链存储 ──
  listThinking: (p: { limit?: number; offset?: number } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams()
    if (p.limit != null) query.set('limit', String(p.limit))
    if (p.offset != null) query.set('offset', String(p.offset))
    return req<{ total: number; items: ThinkingEntry[] }>(`/thinking?${query.toString()}`, { signal })
  },
  getThinking: (sig: string, signal?: AbortSignal) => req<ThinkingDetail>(`/thinking/${encodeURIComponent(sig)}`, { signal }),
  deleteThinking: (sigs: string[]) =>
    req<{ ok: boolean; deleted: number }>('/thinking', { method: 'DELETE', body: JSON.stringify({ signatures: sigs }) }),

  // ── 参数修改规则试运行 ──
  testParamRule: (data: { rule: ParamRule; body: string }) =>
    req<ParamTestResult>('/preprocess/param-test', { method: 'POST', body: JSON.stringify(data) }),

  // ── 正则包试运行（包里的模板与脚本会在服务端真实执行）──
  testPack: (data: { pack: RegexPack; body: string; ua?: string; model?: string; entryFormat?: string; passthrough?: boolean }) =>
    req<PackTestResult>('/preprocess/pack-test', { method: 'POST', body: JSON.stringify(data) }),
  getBuiltinPacks: (signal?: AbortSignal) => req<RegexPack[]>('/preprocess/builtin-packs', { signal }),

  // ── 代理池 ──
  poolStatus: (signal?: AbortSignal) => req<PoolStatus>('/pool/status', { signal }),
  poolSaveSettings: (patch: Partial<Omit<PoolSettings, 'secret'>>) =>
    req<PoolStatus>('/pool/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  poolDownloadCore: () => req<{ version: string; core: PoolCoreStatus }>('/pool/core/download', { method: 'POST' }),
  poolRestartCore: () => req<PoolCoreStatus>('/pool/core/restart', { method: 'POST' }),
  poolCoreLogs: () => req<{ lines: string[] }>('/pool/core/logs'),
  poolNodes: (signal?: AbortSignal) => req<{ nodes: PoolNodeView[] }>('/pool/nodes', { signal }),
  poolNodeRaw: (id: number) => req<{ raw: string | null; config: Record<string, unknown> }>(`/pool/nodes/${id}/raw`),
  poolImport: (text: string) => req<PoolImportResult>('/pool/nodes/import', { method: 'POST', body: JSON.stringify({ text }) }),
  poolBatch: (ids: number[], action: PoolBatchAction) =>
    req<{ ok: boolean; count: number }>('/pool/nodes/batch', { method: 'POST', body: JSON.stringify({ ids, action }) }),
  poolDeleteDisabled: () => req<{ deleted: number }>('/pool/nodes/delete-disabled', { method: 'POST' }),
  poolTestNode: (id: number) => req<DelayResult>(`/pool/nodes/${id}/test`, { method: 'POST' }),
  poolStartTest: (ids: number[] | undefined, disableFailed: boolean) =>
    req<PoolTestProgress>('/pool/test', { method: 'POST', body: JSON.stringify({ ids, disable_failed: disableFailed }) }),
  poolTestControl: (action: 'pause' | 'resume' | 'stop') => req<PoolTestProgress>(`/pool/test/${action}`, { method: 'POST' }),
  poolTestEntry: () => req<DelayResult>('/pool/entry/test', { method: 'POST' }),
  poolMatch: (include: string, exclude: string, signal?: AbortSignal) =>
    req<PoolMatch>(`/pool/match?${new URLSearchParams({ include, exclude })}`, { signal }),
  poolSubscriptions: (signal?: AbortSignal) => req<{ list: PoolSubscription[]; updating: number[] }>('/pool/subscriptions', { signal }),
  poolCreateSubscription: (data: PoolSubscriptionInput) =>
    req<PoolSubscription>('/pool/subscriptions', { method: 'POST', body: JSON.stringify(data) }),
  poolUpdateSubscription: (id: number, data: PoolSubscriptionInput) =>
    req<PoolSubscription>(`/pool/subscriptions/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  poolDeleteSubscription: (id: number, deleteNodes: boolean) =>
    req<{ ok: boolean }>(`/pool/subscriptions/${id}${deleteNodes ? '?delete_nodes=1' : ''}`, { method: 'DELETE' }),
  poolRefreshSubscription: (id: number) => req<{ triggered: boolean }>(`/pool/subscriptions/${id}/update`, { method: 'POST' }),
  poolRefreshAll: () => req<{ triggered: number }>('/pool/subscriptions/update-all', { method: 'POST' }),

  // ── 实时请求 ──
  abortLive: (requestId: string) => req<{ ok: boolean }>(`/live/${encodeURIComponent(requestId)}/abort`, { method: 'POST' }),
}

/** 打开实时请求的 SSE 推送；带上访问令牌，返回原始响应供调用方逐行读取 */
export async function openLiveStream(signal: AbortSignal): Promise<Response> {
  const token = getStoredToken()
  const r = await fetch(BASE + '/live/stream', { signal, headers: token ? { 'x-api-key': token } : {} })
  if (r.status === 401) {
    onUnauthorized?.()
    throw new Error('需要访问令牌')
  }
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`)
  return r
}
