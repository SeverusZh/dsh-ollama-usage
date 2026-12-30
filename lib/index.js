/**
 * dsh-ollama-usage 宿主插件。
 *
 * 单一 Loader 行(见 cordis.patch.yml)挂载本模块,职责:
 *  1. 读取 Ollama 凭证:优先持久化的 API Key(settings 面板检测成功后写入),
 *     兼容旧版 CLI 的 ~/.ollama/auth.json;
 *  2. 请求 https://ollama.com/api/balance 获取余量:按会话(每 5 小时)与周
 *     限额的「legacy plan」在 included.session / included.weekly 返回
 *     { remaining_percent, resets_at },换算成已用进度与重置时间;
 *  3. 把 Key / 用量快照 / 历史记录持久化到
 *     $DSH_HOME/storages/ollama-usage/usage.json(权限 0600),跨对话/重启恢复;
 *  4. 每 10 分钟自动刷新一次(浏览器页面关闭也持续,Key 失效自动清除);
 *  5. 在 webServer 上注册 /ollama-usage 前缀路由,与客户端走 Connection RPC
 *     信封协议(check / snapshot / forget / auth-state 四个端点)。
 *
 * 纯 JavaScript(ESM),仅依赖 node: 内建能力(含全局 fetch,Node >= 18)与
 * @deepseek-ai/dsh-home-paths。
 */

import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm as rmAsync, stat as statAsync } from 'node:fs/promises'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

export const name = 'ollama-usage'

const RPC_CHANNEL = '/ollama-usage'
const BALANCE_URL = 'https://ollama.com/api/balance'
const FETCH_TIMEOUT_MS = 20000
const AUTO_REFRESH_MS = 10 * 60 * 1000
const HISTORY_CAP = 24
const BODY_LIMIT = 64 * 1024

/* ------------------------------------------------------------------ *
 * 持久化($DSH_HOME/storages/ollama-usage/usage.json)
 * 文件结构:{ token, updatedAt, usage, history[] }
 * ------------------------------------------------------------------ */

function stateDir() {
  return join(resolveDshHome(), 'storages', 'ollama-usage')
}

function filePath() {
  return join(stateDir(), 'usage.json')
}

function readFile() {
  try {
    const parsed = JSON.parse(readFileSync(filePath(), 'utf8'))
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    /* 文件不存在或损坏 */
  }
  return null
}

function tryAcquireLock(lockPath, token) {
  try {
    mkdirSync(lockPath)
    writeFileSync(join(lockPath, 'owner'), token, { mode: 0o600 })
    return true
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    return false
  }
}

function releaseLock(lockPath, token) {
  try {
    if (readFileSync(join(lockPath, 'owner'), 'utf8') !== token) return
    rmSync(lockPath, { recursive: true, force: true })
  } catch {}
}

async function acquireLockAsync(lockPath, token) {
  const started = Date.now()
  while (!tryAcquireLock(lockPath, token)) {
    try {
      const info = await statAsync(lockPath)
      if (Date.now() - info.mtimeMs > 30000) {
        await rmAsync(lockPath, { recursive: true, force: true })
        continue
      }
    } catch {}
    if (Date.now() - started >= 5000) throw new Error('state lock timeout')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function writeState(disk) {
  mkdirSync(stateDir(), { recursive: true })
  const tmp = filePath() + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  try {
    writeFileSync(tmp, JSON.stringify(disk), { mode: 0o600 })
    renameSync(tmp, filePath())
    return true
  } catch {
    try { unlinkSync(tmp) } catch {}
    return false
  }
}

function updateState(fn) {
  mkdirSync(stateDir(), { recursive: true })
  const lockPath = filePath() + '.lock'
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const run = () => {
    try { return fn(readFile() ?? {}) } finally { releaseLock(lockPath, token) }
  }
  if (tryAcquireLock(lockPath, token)) return run()
  return acquireLockAsync(lockPath, token).then(run)
}

/* ------------------------------------------------------------------ *
 * 凭证
 * ------------------------------------------------------------------ */

/** 兼容旧版 ollama CLI:~/.ollama/auth.json 里的 { "token": "..." }。 */
function readLocalToken() {
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), '.ollama', 'auth.json'), 'utf8'))
    const token = parsed && typeof parsed.token === 'string' ? parsed.token.trim() : ''
    return token || null
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * 用量查询与解析
 * ------------------------------------------------------------------ */

function fetchSignal(signal) {
  const controller = new AbortController()
  const deadline = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : null
  const timer = deadline === null ? setTimeout(() => controller.abort(new Error('timeout')), FETCH_TIMEOUT_MS) : null
  const forward = (source) => () => controller.abort(source.reason)
  const onExternal = forward(signal)
  const onDeadline = deadline === null ? null : forward(deadline)
  if (signal.aborted) controller.abort(signal.reason)
  else signal.addEventListener('abort', onExternal, { once: true })
  if (deadline !== null) {
    if (deadline.aborted) controller.abort(deadline.reason)
    else deadline.addEventListener('abort', onDeadline, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      signal.removeEventListener('abort', onExternal)
      if (deadline !== null) deadline.removeEventListener('abort', onDeadline)
      if (timer !== null) clearTimeout(timer)
    },
  }
}

async function fetchBalance(token, signal) {
  const combined = fetchSignal(signal)
  try {
    const res = await fetch(BALANCE_URL, {
      headers: { Authorization: 'Bearer ' + token },
      signal: combined.signal,
    })
    return { status: res.status, body: await res.text() }
  } finally {
    combined.cleanup()
  }
}

/**
 * included.session|weekly.remaining_percent 是 0~100 的「剩余百分比」
 * (75 = 还剩 75%);面板展示的是已用进度,因此换算成 100 - remaining。
 */
function usedPercent(remaining) {
  let n = null
  if (typeof remaining === 'number' && Number.isFinite(remaining)) n = remaining
  else if (typeof remaining === 'string' && remaining.trim() !== '') {
    const c = Number(remaining)
    if (Number.isFinite(c)) n = c
  }
  if (n === null) return null
  return Math.round(Math.min(100, Math.max(0, 100 - n)) * 10) / 10
}

function resetAt(limit) {
  return typeof limit.resets_at === 'string' && limit.resets_at !== '' ? limit.resets_at : null
}

/**
 * 解析 GET /api/balance(契约见 https://docs.ollama.com/api/balance)。
 *
 * 带会话(每 5 小时)/周限额的 legacy plan 返回
 *   included.session|weekly = { remaining_percent, resets_at }
 * 按美元计费的套餐只返回 included.balance_usd / allowance_usd / period,
 * 没有 5h/周进度可展示 —— 此时两个百分比保持 null,面板显示“暂无数据”。
 *
 * /api/usage 自 2026-10 起只返回按小时/天的请求量分桶(不再有 limits /
 * activity / models 字段),因此限额进度一律以 /api/balance 为唯一来源。
 */
function parseBalance(body) {
  let json = null
  try {
    json = JSON.parse(body)
  } catch {
    return { ok: false, message: '响应不是合法 JSON' }
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { ok: false, message: '响应格式异常' }
  }
  const included = json.included && typeof json.included === 'object' ? json.included : {}
  const session = included.session && typeof included.session === 'object' ? included.session : null
  const weekly = included.weekly && typeof included.weekly === 'object' ? included.weekly : null
  return {
    ok: true,
    usage: {
      sessionPercent: session ? usedPercent(session.remaining_percent) : null,
      weeklyPercent: weekly ? usedPercent(weekly.remaining_percent) : null,
      sessionResetAt: session ? resetAt(session) : null,
      weeklyResetAt: weekly ? resetAt(weekly) : null,
      // 模型请求数仍留在快照结构里(客户端按非空才渲染),等官方
      // “usage breakdowns by model”(docs 标注 coming soon)上线后再填充。
      models: [],
    },
  }
}

let nextInstanceId = 0
let activeInstanceId = 0
const liveInstances = new Map()
const backgroundRefreshes = new Map()
let refreshSeq = 0

const storedToken = (disk) => (disk && typeof disk.token === 'string' && disk.token !== '' ? disk.token : null)

function instanceCurrent(instance) {
  const state = instance.fiber === undefined ? 0 : instance.fiber.state
  return !instance.disposed &&
    activeInstanceId === instance.instanceId &&
    (state === 1 || state === 2) &&
    instance.ctx.fiber === instance.fiber
}

function localCurrent(instance, run) {
  return instanceCurrent(instance) && run.instanceId === instance.instanceId && !run.signal.aborted
}

function abortStored(instance) {
  instance.storedController.abort()
  instance.storedController = new AbortController()
}

function disposeInstance(instance) {
  instance.disposed = true
  if (activeInstanceId === instance.instanceId) activeInstanceId = 0
  instance.storedController.abort()
  for (const controller of instance.candidates) controller.abort()
  instance.candidates.clear()
  liveInstances.delete(instance.instanceId)
}

async function runStoredRefresh(instance) {
  if (!instanceCurrent(instance)) return fail('stale', '刷新结果已过期')
  const rec = readFile()
  const token = storedToken(rec)
  if (token === null) return fail('no-token', '未检测到本地登录凭证')
  refreshSeq = Math.max(refreshSeq, Number(rec.lastAppliedSeq) || 0, Number(rec.issuedSeq) || 0, Date.now())
  const run = {
    instanceId: instance.instanceId,
    baseCredRev: Number(rec.credRev) || 0,
    seq: ++refreshSeq,
    token,
    signal: instance.storedController.signal,
  }
  if (!localCurrent(instance, run)) return fail('stale', '刷新结果已过期')
  let res
  try {
    res = await fetchBalance(run.token, run.signal)
  } catch (e) {
    return localCurrent(instance, run) ? fail('network', String((e && e.message) || e)) : fail('stale', '刷新结果已过期')
  }
  if (!localCurrent(instance, run)) return fail('stale', '刷新结果已过期')
  if (res.status === 401 || res.status === 403) {
    const outcome = await updateState((disk) => {
      if (!localCurrent(instance, run)) return { stale: true }
      const credRev = Number(disk.credRev) || 0
      if (storedToken(disk) !== run.token || credRev !== run.baseCredRev || run.seq < (Number(disk.lastAppliedSeq) || 0)) return { stale: true }
      disk.token = null
      disk.credRev = credRev + 1
      writeState(disk)
      return { stale: false }
    })
    if (outcome.stale) return fail('stale', '刷新结果已过期')
    abortStored(instance)
    return fail('unauthorized', '凭证无效或已过期(' + res.status + '),请重新登录或更换 API Key')
  }
  if (res.status >= 400) return fail('http-error', res.body || ('HTTP ' + res.status))
  const parsed = parseBalance(res.body)
  if (!parsed.ok) return fail('internal', parsed.message)
  const now = new Date().toISOString()
  const outcome = await updateState((disk) => {
    if (!localCurrent(instance, run)) return { stale: true }
    const credRev = Number(disk.credRev) || 0
    if (storedToken(disk) !== run.token || credRev !== run.baseCredRev || run.seq < (Number(disk.lastAppliedSeq) || 0)) return { stale: true }
    const history = Array.isArray(disk.history) ? disk.history.slice() : []
    history.push({ at: now, sessionPercent: parsed.usage.sessionPercent, weeklyPercent: parsed.usage.weeklyPercent })
    const trimmed = history.length > HISTORY_CAP ? history.slice(history.length - HISTORY_CAP) : history
    disk.token = run.token
    disk.credRev = credRev
    disk.lastAppliedSeq = run.seq
    disk.updatedAt = now
    disk.usage = parsed.usage
    disk.history = trimmed
    const persisted = writeState(disk)
    return { stale: false, persisted, trimmed }
  })
  if (outcome.stale) return fail('stale', '刷新结果已过期')
  return { ok: true, value: { usage: parsed.usage, updatedAt: now, persisted: outcome.persisted, history: outcome.trimmed.slice(-5) } }
}

async function refreshStored(instance, background = false) {
  if (!instanceCurrent(instance)) return fail('stale', '刷新结果已过期')
  if (!background) return runStoredRefresh(instance)
  const rec = readFile()
  const token = storedToken(rec)
  if (token === null) return fail('no-token', '未检测到本地登录凭证')
  const key = filePath() + '\0' + instance.instanceId + '\0' + token + '\0' + (Number(rec.credRev) || 0)
  let entry = backgroundRefreshes.get(key)
  if (entry === undefined) {
    const promise = runStoredRefresh(instance).finally(() => {
      if (backgroundRefreshes.get(key)?.promise === promise) backgroundRefreshes.delete(key)
    })
    entry = { promise }
    backgroundRefreshes.set(key, entry)
  }
  return entry.promise
}

/** 自动刷新:读持久化 token 重新查询(页面关闭也持续)。 */
async function refreshStoredToken(instance) {
  try {
    if (!instanceCurrent(instance)) return
    const rec = readFile()
    if (!rec || !rec.token) return
    await refreshStored(instance, true)
  } catch {
    /* 静默失败,下一轮再试 */
  }
}

async function validateCandidate(instance, token) {
  if (!instanceCurrent(instance)) return fail('stale', '刷新结果已过期')
  abortStored(instance)
  const controller = new AbortController()
  instance.candidates.add(controller)
  const run = { instanceId: instance.instanceId, signal: controller.signal }
  try {
    let res
    try {
      res = await fetchBalance(token, controller.signal)
    } catch (e) {
      return localCurrent(instance, run) ? fail('network', String((e && e.message) || e)) : fail('stale', '刷新结果已过期')
    }
    if (!localCurrent(instance, run)) return fail('stale', '刷新结果已过期')
    if (res.status === 401 || res.status === 403) {
      const outcome = await updateState((disk) => {
        if (!localCurrent(instance, run)) return { stale: true, cleared: false }
        if (storedToken(disk) !== token) return { stale: false, cleared: false }
        disk.token = null
        disk.credRev = (Number(disk.credRev) || 0) + 1
        writeState(disk)
        return { stale: false, cleared: true }
      })
      if (outcome.stale) return fail('stale', '刷新结果已过期')
      if (outcome.cleared) abortStored(instance)
      return fail('unauthorized', '凭证无效或已过期(' + res.status + '),请重新登录或更换 API Key')
    }
    if (res.status >= 400) return fail('http-error', res.body || ('HTTP ' + res.status))
    const parsed = parseBalance(res.body)
    if (!parsed.ok) return fail('internal', parsed.message)
    const now = new Date().toISOString()
    const saved = await updateState((disk) => {
      if (!localCurrent(instance, run)) return { stale: true }
      disk.token = token
      disk.credRev = (Number(disk.credRev) || 0) + 1
      const history = Array.isArray(disk.history) ? disk.history.slice() : []
      history.push({ at: now, sessionPercent: parsed.usage.sessionPercent, weeklyPercent: parsed.usage.weeklyPercent })
      const trimmed = history.length > HISTORY_CAP ? history.slice(history.length - HISTORY_CAP) : history
      disk.updatedAt = now
      disk.usage = parsed.usage
      disk.history = trimmed
      const persisted = writeState(disk)
      return { stale: false, persisted, trimmed }
    })
    if (saved.stale) return fail('stale', '刷新结果已过期')
    abortStored(instance)
    return { ok: true, value: { usage: parsed.usage, updatedAt: now, persisted: saved.persisted, history: saved.trimmed.slice(-5) } }
  } finally {
    instance.candidates.delete(controller)
  }
}

/* ------------------------------------------------------------------ *
 * RPC 端点分派
 * ------------------------------------------------------------------ */

/**
 * Canonical Connection RPC failure result (mirrors alpha.4's
 * ConnectionRpcFailure: code + message + details object). The alpha.4
 * browser caller (dsh-client-connection parseConnectionResponse) REJECTS
 * failures without a `details` object (`TypeError: connection: invalid
 * server-response failure`), so every error result must carry one.
 */
function fail(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

async function dispatch(instance, endpoint, payload) {
  if (endpoint === 'check') {
    const manual = payload && typeof payload.token === 'string' ? payload.token.trim() : ''
    if (manual) return validateCandidate(instance, manual)
    const rec = readFile()
    if (storedToken(rec) !== null) return refreshStored(instance, false)
    const local = readLocalToken()
    if (!local) return fail('no-token', '未检测到本地登录凭证,也未提供 API Key')
    return validateCandidate(instance, local)
  }
  if (endpoint === 'snapshot') {
    const rec = readFile()
    if (!rec || !rec.usage) return fail('no-data', '暂无持久化的用量数据')
    const usage = rec.usage
    // snapshot 数据读自磁盘文件(插件无内存缓存),必然已持久化;与 check 端点一致地报告 persisted
    return { ok: true, value: { tokenPersisted: !!rec.token, persisted: true, updatedAt: rec.updatedAt, history: (rec.history || []).slice(-5), usage } }
  }
  if (endpoint === 'forget') {
    if (!instanceCurrent(instance)) return fail('stale', '刷新结果已过期')
    abortStored(instance)
    await updateState((disk) => {
      disk.token = null
      disk.credRev = (Number(disk.credRev) || 0) + 1
      writeState(disk)
    })
    return { ok: true, value: null }
  }
  if (endpoint === 'auth-state') {
    const rec = readFile()
    return { ok: true, value: { localTokenPresent: !!(rec && rec.token) } }
  }
  throw new Error('unknown bridge endpoint ' + JSON.stringify(endpoint))
}

/* ------------------------------------------------------------------ *
 * HTTP 桥(镜像 Connection RPC 信封协议,参照 dsh-yolo-mode)
 * 请求:  POST /ollama-usage/<endpoint>  { type:'client-request', rpcId, method, payload }
 * 响应:  { type:'server-response', rpcId, result:{ ok, value|error } }
 * ------------------------------------------------------------------ */

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (err) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buf.length
      if (size > limit) {
        fail(Object.assign(new Error('request body too large'), { code: 'LIMIT' }))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => fail(err))
  })
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
    parts[0] === '127'
  )
}

function isLoopbackHost(rawHost) {
  let host = typeof rawHost === 'string' ? rawHost.trim() : ''
  if (host.length === 0) return false
  if (host.startsWith('[')) {
    const close = host.indexOf(']')
    if (close === -1) return false
    host = host.slice(0, close + 1)
  } else {
    const colon = host.indexOf(':')
    if (colon !== -1) host = host.slice(0, colon)
  }
  return isLoopbackHostname(host)
}

function endpointFromPath(channel, pathname) {
  if (!pathname.startsWith(channel + '/')) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  if (endpoint.length === 0) return undefined
  if (endpoint.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return undefined
  }
  return endpoint
}

function sendPlain(res, status, text) {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end(text)
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

function buildServerResponse(rpcId, result) {
  return { type: 'server-response', rpcId, result }
}

function buildBadRequestResponse(rpcId) {
  return buildServerResponse(rpcId, {
    ok: false,
    error: { code: 'bad-request', message: 'invalid client-request message', details: { issues: [] } },
  })
}

async function handleBridgeRequest(req, res, instance) {
  if (typeof req.method !== 'string' || req.method !== 'POST') {
    sendPlain(res, 404, 'not found')
    return
  }
  const contentType = (req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    sendPlain(res, 415, 'content type must be application/json')
    return
  }
  const hostHeader = req.headers.host
  if (hostHeader === undefined || !isLoopbackHost(hostHeader)) {
    sendPlain(res, 403, 'forbidden')
    return
  }
  let raw
  try {
    raw = await readRequestBody(req, BODY_LIMIT)
  } catch (err) {
    if (err && err.code === 'LIMIT') {
      sendPlain(res, 413, 'request body too large')
    } else {
      sendPlain(res, 400, 'body is not JSON')
    }
    return
  }
  let body
  try {
    body = raw.length === 0 ? {} : JSON.parse(raw)
  } catch {
    sendPlain(res, 400, 'body is not JSON')
    return
  }
  const envelope = body
  if (
    envelope === null ||
    typeof envelope !== 'object' ||
    Array.isArray(envelope) ||
    envelope.type !== 'client-request' ||
    typeof envelope.rpcId !== 'string' ||
    typeof envelope.method !== 'string'
  ) {
    sendJson(res, 200, buildBadRequestResponse('invalid-request'))
    return
  }
  const rawUrl = typeof req.url === 'string' ? req.url : '/'
  const pathname = new URL(rawUrl, 'http://dsh.internal').pathname
  const endpoint = endpointFromPath(RPC_CHANNEL, pathname)
  if (endpoint === undefined || envelope.method !== endpoint) {
    sendJson(res, 200, buildBadRequestResponse(envelope.rpcId))
    return
  }
  const result = await dispatch(instance, endpoint, envelope.payload)
  sendJson(res, 200, buildServerResponse(envelope.rpcId, result))
}

/* ------------------------------------------------------------------ *
 * 插件入口
 * ------------------------------------------------------------------ */

export default {
  // webServer 必须经 inject 声明:宿主 webServer 服务只能经 cordis inject 拿到,
  // 启动时序上 ctx.get('webServer') 可能拿到 undefined(提供方 fiber 尚未激活),
  // 导致 RPC 路由注册被跳过(参照 dsh-yolo-mode bridge-entry 头注与
  // dsh-client-connection 的 inject: ['webServer'])。声明后 Cordis 会等
  // webServer 可用再调用 apply,路由注册不再依赖启动顺序。
  inject: ['webServer'],
  apply(ctx) {
    const instance = {
      instanceId: ++nextInstanceId,
      storedController: new AbortController(),
      candidates: new Set(),
      disposed: false,
      routeDisposer: null,
      ctx,
      fiber: ctx.fiber,
    }
    activeInstanceId = instance.instanceId
    liveInstances.set(instance.instanceId, instance)
    ctx.effect(() => () => disposeInstance(instance), 'ollama-usage: lifecycle')
    tryRegisterRoute(instance)
    const autoRefresh = () => refreshStoredToken(instance)
    // 2) 自动刷新:DSH 0.4 提供 std:timer,旧宿主(timer 1.3.1/1.3.2-alpha.3)提供 timer
    let timerStarted = false
    for (const key of ['std:timer', 'timer']) {
      ctx.inject([key], (timerCtx) => {
        if (timerStarted) return
        timerStarted = true
        try {
          timerCtx.effect(() => {
            const dispose = timerCtx.interval(autoRefresh, AUTO_REFRESH_MS)
            return () => {
              timerStarted = false
              dispose()
            }
          }, 'ollama-usage: auto refresh')
          console.log('[ollama-usage] 自动刷新定时器已启动: ' + key)
        } catch (e) {
          timerStarted = false
          console.error('[ollama-usage] 自动刷新定时器不可用: ' + String((e && e.message) || e))
        }
      })
    }
    autoRefresh().catch((e) => {
      console.error('[ollama-usage] 首次自动刷新失败: ' + String((e && e.message) || e))
    })
  },
}

function tryRegisterRoute(instance) {
  if (instance.routeDisposer !== null || !instanceCurrent(instance)) return
  try {
    const route = { kind: 'prefix', path: RPC_CHANNEL, auth: 'required', handler: (req, res) => handleBridgeRequest(req, res, instance) }
    const disposeRoute = instance.ctx.webServer.register(route)
    instance.routeDisposer = disposeRoute
    instance.ctx.effect(() => () => {
      if (instance.routeDisposer !== disposeRoute) return
      instance.routeDisposer = null
      try { disposeRoute() } catch {}
      promoteRoute(instance)
    }, 'ollama-usage: rpc bridge')
    console.log('[ollama-usage] RPC 路由已注册: ' + RPC_CHANNEL)
  } catch (e) {
    console.error('[ollama-usage] 路由注册失败: ' + String((e && e.message) || e))
  }
}

function promoteRoute(previous) {
  const candidate = [...liveInstances.values()]
    .filter((item) => item !== previous && !item.disposed && item.routeDisposer === null)
    .sort((a, b) => b.instanceId - a.instanceId)[0]
  if (candidate !== undefined) tryRegisterRoute(candidate)
}
