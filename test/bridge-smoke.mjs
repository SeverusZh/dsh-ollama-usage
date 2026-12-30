/**
 * dsh-ollama-usage 冒烟测试:用假 ctx / 假 webServer 捕获 /ollama-usage 前缀路由,
 * 以真实 Connection RPC 信封协议驱动 check / snapshot / forget / auth-state 端点,
 * 并用本轮独占的临时 DSH_HOME / HOME 验证持久化与凭证读取。
 *
 * 运行: node test/bridge-smoke.mjs
 */
import { Readable } from 'node:stream'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createTestSandbox, installFetchGuard } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const sandbox = createTestSandbox('bridge')
const fetchGuard = installFetchGuard()
try {
  const { default: plugin } = await import('../lib/index.js')
  const { resolveDshHome } = await import('@deepseek-ai/dsh-home-paths')

  let capturedHandler = null
  let intervalStarted = false
  const fakeCtx = {
    fiber: { state: 2 },
    webServer: {
      register(route) {
        assert(route.kind === 'prefix' && route.path === '/ollama-usage', '路由注册为 /ollama-usage prefix')
        assert(route.auth === 'required', '路由显式要求认证 auth=required')
        capturedHandler = route.handler
        return () => {}
      },
    },
    get(name) {
      if (name === 'webServer') return this.webServer
      return undefined
    },
    effect(fn, label) {
      const disposer = fn()
      assert(typeof disposer === 'function', `effect disposer: ${label}`)
      return disposer
    },
    inject(keys, callback) {
      if (keys.includes('std:timer') || keys.includes('timer')) callback(this)
      return { dispose() {} }
    },
    interval() {
      intervalStarted = true
      return () => {}
    },
  }

  plugin.apply(fakeCtx)
  assert(capturedHandler !== null, '已捕获路由 handler')
  assert(intervalStarted, '自动刷新定时器已注册')

  function fakeReq(body, url, host = 'localhost', method = 'POST', contentType = 'application/json') {
    const req = new Readable()
    req.push(body === undefined ? '' : JSON.stringify(body))
    req.push(null)
    req.method = method
    req.url = url
    req.headers = { 'content-type': contentType, host }
    return req
  }

  function fakeRes() {
    const res = { statusCode: 0, headers: {}, end() {} }
    res.setHeader = (k, v) => { res.headers[k] = v }
    res.end = (data) => { res.body = data }
    return res
  }

  let rpcSeq = 0
  async function call(endpoint, payload) {
    const res = fakeRes()
    const envelope = { type: 'client-request', rpcId: `t${++rpcSeq}`, method: endpoint, payload: payload === undefined ? {} : payload }
    await capturedHandler(fakeReq(envelope, `/ollama-usage/${endpoint}`), res)
    return JSON.parse(res.body)
  }

  const tmp = sandbox.dshHome
  const tmpHome = sandbox.home
  assert(resolveDshHome() === resolve(tmp), 'resolveDshHome 读取 DSH_HOME')
  assert(resolveDshHome(join(tmp, 'override'), { DSH_HOME: tmp }) === resolve(join(tmp, 'override')), 'resolveDshHome 显式配置优先于 DSH_HOME')
  assert(resolveDshHome(undefined, { DSH_HOME: '   ' }) === resolve(join(tmpHome, '.dsh')), 'resolveDshHome 空白 DSH_HOME 回退默认 ~/.dsh')
  const usageDir = sandbox.assertInside(join(tmp, 'storages', 'ollama-usage'))
  mkdirSync(usageDir, { recursive: true })
  const usageFile = join(usageDir, 'usage.json')

  let r = await call('check', {})
  assert(r.type === 'server-response' && r.result.ok === false && r.result.error.code === 'no-token', 'check 无凭证 → no-token')
  assert(fetchGuard.calls.length === 0, '无凭证不发起任何网络请求')

  const ollamaDir = sandbox.assertInside(join(tmpHome, '.ollama'))
  mkdirSync(ollamaDir, { recursive: true })
  writeFileSync(join(ollamaDir, 'auth.json'), JSON.stringify({ token: 'ollama-dummy-invalid' }))
  writeFileSync(usageFile, JSON.stringify({ token: 'ollama-dummy-invalid', updatedAt: '2026-08-20T00:00:00.000Z', usage: { sessionPercent: 1, weeklyPercent: 2 }, history: [] }))
  fetchGuard.queue(401, '{"error":"invalid credentials"}')
  r = await call('check', {})
  assert(r.result.ok === false && r.result.error.code === 'unauthorized', '本地替身 401 → unauthorized')
  assert(fetchGuard.calls.length === 1 && fetchGuard.calls[0].url === 'https://ollama.com/api/balance', '401 路径经本地替身而非外网')
  assert(fetchGuard.calls[0].auth === 'Bearer ollama-dummy-invalid', '请求带上本地合成 Bearer 凭证')
  assert(fetchGuard.pending() === 0, '401 响应被本地替身消费')
  const cleared = JSON.parse(readFileSync(usageFile, 'utf8'))
  assert(cleared.token === null, '401 后持久化 token 被清除(历史保留)')

  writeFileSync(usageFile, JSON.stringify({ token: 'ollama-dummy-invalid', updatedAt: '2026-08-20T00:00:00.000Z', usage: { sessionPercent: 1, weeklyPercent: 2 }, history: [] }))
  fetchGuard.queueError('getaddrinfo ENOTFOUND ollama.com')
  r = await call('check', {})
  assert(r.result.ok === false && r.result.error.code === 'network', '本地替身网络错误 → network')
  assert(fetchGuard.calls.length === 2, '网络错误路径仅使用本地替身')
  assert(JSON.parse(readFileSync(usageFile, 'utf8')).token === 'ollama-dummy-invalid', '网络错误不误清持久化 token')

  writeFileSync(usageFile, JSON.stringify({
    token: 'ollama-test-key',
    updatedAt: '2026-08-20T12:00:00.000Z',
    usage: { sessionPercent: 0.3, weeklyPercent: 21.3, sessionResetAt: null, weeklyResetAt: '2026-08-24T00:00:00.000Z', models: [] },
    history: [{ at: '2026-08-20T11:00:00.000Z', sessionPercent: 0.3, weeklyPercent: 21.3 }],
  }))
  r = await call('snapshot', {})
  assert(r.result.ok === true && r.result.value.usage.weeklyPercent === 21.3, 'snapshot 返回持久化用量')
  assert(r.result.value.tokenPersisted === true && r.result.value.history.length === 1, 'snapshot 带 tokenPersisted 与历史')
  assert(r.result.value.persisted === true, 'snapshot 报告 persisted: true(数据读自磁盘)')
  assert(r.result.value.usage.weeklyResetAt === '2026-08-24T00:00:00.000Z', 'snapshot 原样透传 API 下发的 weeklyResetAt')

  r = await call('forget', {})
  assert(r.result.ok === true, 'forget ok')
  const after = JSON.parse(readFileSync(usageFile, 'utf8'))
  assert(after.token === null && after.usage !== undefined, 'forget 后 token 清除、用量保留')

  r = await call('auth-state', {})
  assert(r.result.ok === true && r.result.value.localTokenPresent === false, 'auth-state 反映已清除')

  const bad = fakeRes()
  await capturedHandler(fakeReq({ type: 'nope' }, '/ollama-usage/check'), bad)
  assert(JSON.parse(bad.body).result.ok === false, '非法信封 → bad-request')
  const wrong = fakeRes()
  await capturedHandler(fakeReq({ type: 'client-request', rpcId: 'x', method: 'check' }, '/ollama-usage/other'), wrong)
  assert(JSON.parse(wrong.body).result.ok === false, '端点与方法不符 → bad-request')
  const notPost = fakeRes()
  await capturedHandler(fakeReq({}, '/ollama-usage/check', 'localhost', 'GET'), notPost)
  assert(notPost.statusCode === 404, '非 POST → 404')
  const badHost = fakeRes()
  await capturedHandler(fakeReq({ type: 'client-request', rpcId: 'h1', method: 'auth-state', payload: {} }, '/ollama-usage/auth-state', 'evil.example'), badHost)
  assert(badHost.statusCode === 403, '非回环 Host → 403')

  assert(fetchGuard.unexpected.length === 0, '没有未预期的网络请求')
  assert(fetchGuard.pending() === 0, '本地替身队列全部消费')
  console.log('\nALL BRIDGE SMOKE TESTS PASSED')
} finally {
  fetchGuard.restore()
  sandbox.cleanup()
}
