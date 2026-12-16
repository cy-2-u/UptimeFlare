import { DurableObject } from 'cloudflare:workers'
import { Engine } from './engine'
import { settings } from './config'
import { detailPage, INTERVAL_OPTIONS, layout, loginPage, managePage, statusPage, TIMEOUT_OPTIONS, type DetailBoot, type StatusBoot } from './pages'
import { HttpError, type Monitor, type Storage } from './types'

type Env = {
  MONITOR_SCHEDULER_DO: DurableObjectNamespace<MonitorScheduler>
  MONITOR_TRIGGER_SECRET?: string
}
export class MonitorScheduler extends DurableObject<Env> {
  private engine: Engine
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const storage = ctx.storage as unknown as Storage
    this.engine = new Engine(storage, { now: Date.now, fetch: globalThis.fetch.bind(globalThis), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) }, settings)
  }
  async snapshot(id?: string, full?: boolean) {
    try { return { data: await this.engine.snapshot(id, full), error: undefined } }
    catch (error) {
      if (!(error instanceof HttpError)) throw error
      return { data: undefined, error: { message: error.message, status: error.status } }
    }
  }
  health() { return this.engine.health() }
  title() { return this.engine.title() }
  supervise() { return this.engine.supervise() }
  async request(method: string, path: string, input: Record<string, unknown>, cookie: string, secure: boolean) {
    try {
      const result = await this.engine.request(method, path, input, cookie, secure)
      return { body: JSON.stringify(result.data), cookie: result.cookie, status: 200 }
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      return { body: JSON.stringify({ error: error.message }), cookie: undefined, status: error.status }
    }
  }
  runNow() { return this.engine.run() }
  alarm() { return this.engine.run() }
}
const json = (data: unknown, status = 200, headers: HeadersInit = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } })
const html = (body: string, cacheControl: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': cacheControl } })
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } })
const stub = (env: Env) => env.MONITOR_SCHEDULER_DO.get(env.MONITOR_SCHEDULER_DO.idFromName('default'))

// The client boot payload: one shape feeds both the server-rendered HTML and
// the browser runtime, so SSR markup and JS rendering can never disagree.
const toTarget = (m: Monitor) => ({ id: m.id, name: m.name, target: m.target, group: m.group, timeout: m.timeout, intervalMinutes: m.intervalMinutes, ...(m.preview ? { preview: m.preview } : {}), ...(m.statusPageLink ? { statusPageLink: m.statusPageLink } : {}) })

type AdminInfo = { hasAdmin: boolean; isAuthenticated: boolean }

async function page(request: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405)
  const url = new URL(request.url)
  const cookie = request.headers.get('cookie') ?? ''
  const secure = url.protocol === 'https:'
  const backend = stub(env)
  const adminInfo = async (): Promise<AdminInfo | null> => {
    try { return JSON.parse((await backend.request('GET', '/api/admin', {}, cookie, secure)).body) as AdminInfo }
    catch { return null }
  }
  const siteTitle = async () => {
    try { return await backend.title() } catch { return settings.title }
  }
  if (path === '/manage') {
    // The monitors call is itself the auth check — no separate admin probe.
    const result = await backend.request('GET', '/api/monitors', {}, cookie, secure)
    if (result.status !== 200) return redirect('/login')
    const monitors = (JSON.parse(result.body) as { monitors: Monitor[] }).monitors
    const settingsResult = await backend.request('GET', '/api/settings', {}, cookie, secure)
    if (settingsResult.status !== 200) return redirect('/login')
    const settingsData = JSON.parse(settingsResult.body) as { title: string; timeZone: string; webhook: string }
    const boot = { timeoutOptions: TIMEOUT_OPTIONS, intervalOptions: INTERVAL_OPTIONS, monitors: monitors.map(toTarget) }
    return html(layout({ title: '站点管理', site: settingsData.title, isAdmin: true, manage: true, boot }, managePage(monitors, settingsData)), 'private, no-store')
  }
  if (path === '/login') {
    // hasAdmin is cookie-independent: the very visitor who needs this page
    // has no session yet. Only the redirect check cares about the cookie.
    const admin = await adminInfo()
    if (admin?.isAuthenticated === true) return redirect('/manage')
    const hasAdmin = admin?.hasAdmin === true
    // /api/settings requires a session — the /login visitor by definition has
    // none. A lightweight title read returns the live title without auth.
    return html(layout({ title: hasAdmin ? '管理员登录' : '设置管理员', site: await siteTitle(), isAdmin: false, login: true }, loginPage(hasAdmin)), 'private, no-store')
  }

  // / and /m/:id — anonymous visitors share one edge-cached render; a valid
  // admin session gets fresh HTML with the admin nav (never cached).
  const isAdmin = cookie ? (await adminInfo())?.isAuthenticated === true : false
  const id = path.startsWith('/m/') ? path.slice(3) : undefined
  if (id === '') return redirect('/')
  const key = url.origin + path
  if (!isAdmin) {
    const cached = await caches.default.match(key)
    if (cached) return cached
  }
  const result = await backend.snapshot(id)
  if (result.error) {
    if (result.error.status !== 404) throw new HttpError(result.error.message, result.error.status)
    return html(layout({ title: '未找到监测项', site: await siteTitle(), isAdmin }, detailPage(null, id ?? '')), 'private, no-store', 404)
  }
  const snap = result.data!
  if (id) {
    const item = snap.monitors[0]
    const boot: DetailBoot = { monitor: toTarget(item), up: item.up, incident: item.incidents, latency: item.latency ?? [], ...(item.startedAt > 0 ? { startedAt: item.startedAt } : {}), checkedAt: item.checkedAt }
    const body = layout({ title: `${item.name} - ${snap.title}`, site: snap.title, isAdmin, boot }, detailPage(boot, id))
    return finish(body, key, isAdmin, ctx)
  }
  const boot: StatusBoot = {
    title: snap.title,
    lastUpdate: snap.updatedAt,
    // Stale = rounds stopped while monitors exist (the cron supervisor would
    // normally prevent this; the banner is the honest last line of defense).
    stale: snap.monitors.length > 0 && snap.updatedAt > 0 && Math.floor(Date.now() / 1000) - snap.updatedAt > 1500,
    overallUp: snap.up,
    overallDown: snap.down,
    monitors: snap.monitors.map(toTarget),
    up: Object.fromEntries(snap.monitors.map(m => [m.id, m.up])),
    incident: Object.fromEntries(snap.monitors.map(m => [m.id, m.incidents])),
    startedAt: Object.fromEntries(snap.monitors.filter(m => m.startedAt > 0).map(m => [m.id, m.startedAt])),
    checkedAt: Object.fromEntries(snap.monitors.filter(m => m.checkedAt > 0).map(m => [m.id, m.checkedAt])),
    lastPing: Object.fromEntries(snap.monitors.filter(m => m.ping !== null).map(m => [m.id, m.ping as number])),
  }
  return finish(layout({ title: snap.title, site: snap.title, isAdmin, boot }, statusPage(boot)), key, isAdmin, ctx)
}
function finish(body: string, key: string, isAdmin: boolean, ctx: ExecutionContext) {
  const response = html(body, isAdmin ? 'private, no-store' : 'public, max-age=0, s-maxage=30')
  if (!isAdmin) ctx.waitUntil(caches.default.put(key, response.clone()))
  return response
}

export async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const backend = stub(env)
  try {
    if (path === '/health') {
      const health = await backend.health()
      return json(health, health.healthy ? 200 : 503, { 'cache-control': 'no-store' })
    }
    if (path === '/trigger') {
      const secret = env.MONITOR_TRIGGER_SECRET
      if (!secret || (request.headers.get('authorization') !== `Bearer ${secret}` && url.searchParams.get('secret') !== secret)) return json({ error: 'unauthorized' }, 401)
      ctx.waitUntil(backend.runNow())
      return json({ triggered: true }, 202, { 'cache-control': 'no-store' })
    }
    if (['/api/admin', '/api/monitors', '/api/settings'].includes(path)) {
      let input: Record<string, unknown> = {}
      if (request.method !== 'GET') {
        // Anonymous endpoint: bound the body before parsing it. The header
        // check rejects oversized payloads unread; the length check catches
        // chunked bodies that hide their size.
        if (Number(request.headers.get('content-length') ?? 0) > 1_000_000) throw new HttpError('请求体过大', 413)
        const raw = await request.text()
        if (raw.length > 1_000_000) throw new HttpError('请求体过大', 413)
        try { input = JSON.parse(raw) as Record<string, unknown> }
        catch { throw new HttpError('请求 JSON 无效') }
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError('请求需要 JSON 对象')
      }
      const result = await backend.request(request.method, path, input, request.headers.get('cookie') ?? '', url.protocol === 'https:')
      return new Response(result.body, { status: result.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(result.cookie ? { 'set-cookie': result.cookie } : {}) } })
    }
    if (['/', '/login', '/manage'].includes(path) || path.startsWith('/m/')) return await page(request, env, ctx, path)
    if (!['/api/view', '/api/data', '/api/status', '/api/badge'].includes(path)) return json({ error: 'not found' }, 404)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' } })
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405)
    const rawId = ['/api/status', '/api/view'].includes(path) ? url.searchParams.get('id') : null
    const id = rawId || undefined
    // Cache keys ignore cookies and irrelevant query parameters (and an empty
    // id is no id), and never cache admin responses.
    const key = new URL(url.origin + path)
    if (id) key.searchParams.set('id', id)
    if (path === '/api/badge') for (const name of ['id', 'label']) if (url.searchParams.has(name)) key.searchParams.set(name, url.searchParams.get(name)!)
    const cache = caches.default
    const cached = await cache.match(key.href)
    if (cached) return cached
    // /api/status is the history API: its latency map is populated for every
    // monitor even without an id filter.
    const result = await backend.snapshot(id, path === '/api/status')
    if (result.error) throw new HttpError(result.error.message, result.error.status)
    const snapshot = result.data!
    let data: unknown = snapshot
    if (path === '/api/data') data = {
      up: snapshot.up, down: snapshot.down, updatedAt: snapshot.updatedAt,
      monitors: Object.fromEntries(snapshot.monitors.map(m => [m.id, { up: m.up, checked: m.checkedAt, latency: m.ping, message: m.up === null ? 'Pending first check' : m.up ? 'OK' : m.error }])),
    }
    if (path === '/api/status') data = {
      lastUpdate: snapshot.updatedAt, overallUp: snapshot.up, overallDown: snapshot.down,
      incident: Object.fromEntries(snapshot.monitors.map(m => [m.id, m.incidents])),
      latency: Object.fromEntries(snapshot.monitors.map(m => [m.id, m.latency ?? []])),
    }
    if (path === '/api/badge') {
      const monitor = snapshot.monitors.find(m => m.id === url.searchParams.get('id'))
      data = { schemaVersion: 1, label: url.searchParams.get('label') ?? monitor?.name ?? 'status', message: monitor?.up === null || !monitor ? 'unknown' : monitor.up ? `${monitor.ping ?? 0} ms` : 'Down', color: monitor?.up == null ? 'lightgrey' : monitor.up ? '#4c1' : '#e05d44' }
    }
    const response = json(data, 200, { 'cache-control': 'public, max-age=0, s-maxage=30', 'access-control-allow-origin': '*' })
    ctx.waitUntil(cache.put(key.href, response.clone()))
    return response
  } catch (error) {
    console.error(error)
    const status = error instanceof HttpError ? error.status : 500
    return json({ error: error instanceof HttpError ? error.message : '服务暂不可用' }, status, { 'cache-control': 'no-store' })
  }
}
export default { fetch: handle, scheduled: (_event: ScheduledController, env: Env) => stub(env).supervise() } satisfies ExportedHandler<Env>
