/**
 * dsh-ollama-usage 用量来源回归测试(GET /api/balance)。
 *
 * 本测试不联网:用真实抓取的响应体替身 globalThis.fetch,驱动桥接的
 * /ollama-usage/check 端点,断言百分比换算、重置时间透传与持久化结果。
 *
 * 运行: node test/balance-parse.mjs
 */
import { Readable } from 'node:stream'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestSandbox, installFetchGuard } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) {
    console.error('FAIL:', msg)
    throw new Error(`FAIL: ${msg}`)
  }
  console.log('ok:', msg)
}

const BALANCE_LEGACY = JSON.stringify({
  included: {
    session: { remaining_percent: 96.52, resets_at: '2026-10-08T09:00:00Z' },
    weekly: { remaining_percent: 97.87, resets_at: '2026-10-12T00:00:00Z' },
  },
  purchased: { balance_usd: 0 },
})

const BALANCE_USD = JSON.stringify({
  included: {
    balance_usd: 72.5,
    allowance_usd: 100,
    period: { from: '2026-09-15T09:30:00Z', until: '2026-10-15T09:30:00Z' },
  },
  purchased: { balance_usd: 25 },
})

const USAGE_BUCKETS = JSON.stringify({
  range: '7d',
  scope: 'self',
  granularity: 'day',
  totals: { request_count: 505 },
  buckets: [{ from: '2026-10-01T00:00:00Z', until: '2026-10-02T00:00:00Z', request_count: 32 }],
})

const sandbox = createTestSandbox('balance')
const fetchGuard = installFetchGuard()
try {
  const { default: plugin } = await import('../lib/index.js')

  const usageDir = sandbox.assertInside(join(sandbox.dshHome, 'storages', 'ollama-usage'))
  mkdirSync(usageDir, { recursive: true })
  const usageFile = join(usageDir, 'usage.json')

  let capturedHandler = null
  const fakeCtx = {
    fiber: { state: 2 },
    webServer: {
      register(route) {
        capturedHandler = route.handler
        return () => {}
      },
    },
    get(name) {
      return name === 'webServer' ? this.webServer : undefined
    },
    effect(fn) {
      return fn()
    },
    inject(keys, callback) {
      if (keys.includes('std:timer') || keys.includes('timer')) callback(this)
      return { dispose() {} }
    },
    interval() {
      return () => {}
    },
  }
  plugin.apply(fakeCtx)
  assert(capturedHandler !== null, '已捕获 /ollama-usage 路由 handler')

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
    const envelope = { type: 'client-request', rpcId: `b${++rpcSeq}`, method: endpoint, payload: payload === undefined ? {} : payload }
    await capturedHandler(fakeReq(envelope, `/ollama-usage/${endpoint}`), res)
    return JSON.parse(res.body)
  }

  fetchGuard.queue(200, BALANCE_LEGACY)
  let r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === true, 'check legacy balance → ok')
  assert(fetchGuard.calls.length === 1 && fetchGuard.calls[0].url === 'https://ollama.com/api/balance', '只请求 /api/balance')
  assert(fetchGuard.calls[0].auth === 'Bearer ollama-test-key', '带上 Bearer 凭证')
  assert(r.result.value.usage.sessionPercent === 3.5, '会话 5h 已用 = 100 - 96.52 = 3.5')
  assert(r.result.value.usage.weeklyPercent === 2.1, '周已用 = 100 - 97.87 = 2.1')
  assert(r.result.value.usage.sessionResetAt === '2026-10-08T09:00:00Z', '透传 session resets_at')
  assert(r.result.value.usage.weeklyResetAt === '2026-10-12T00:00:00Z', '透传 weekly resets_at')

  const saved = JSON.parse(readFileSync(usageFile, 'utf8'))
  assert(saved.token === 'ollama-test-key', 'token 已持久化')
  assert(saved.usage.sessionPercent === 3.5 && saved.usage.weeklyPercent === 2.1, '快照写入非 null 百分比')
  assert(saved.history.length === 1 && saved.history[0].sessionPercent === 3.5, '历史记录带会话百分比')

  r = await call('snapshot', {})
  assert(r.result.ok === true, 'snapshot → ok')
  assert(r.result.value.usage.sessionPercent === 3.5 && r.result.value.usage.weeklyPercent === 2.1, 'snapshot 返回双横条所需的百分比')

  fetchGuard.queue(200, BALANCE_LEGACY)
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === true && r.result.value.history.length === 2, '第二次 check 追加历史')

  fetchGuard.queue(200, BALANCE_USD)
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === true, 'check balance_usd 套餐 → ok(不是错误)')
  assert(r.result.value.usage.sessionPercent === null && r.result.value.usage.weeklyPercent === null, '无限额套餐 → 百分比为 null(面板显示“暂无数据”)')

  fetchGuard.queue(200, USAGE_BUCKETS)
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === true && r.result.value.usage.sessionPercent === null, '/api/usage 分桶响应 → 百分比 null 而非崩溃')

  fetchGuard.queue(200, '<html>502</html>')
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === false && r.result.error.code === 'internal', '非 JSON 响应 → internal')

  fetchGuard.queue(401, '{"error":"invalid credentials"}')
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === false && r.result.error.code === 'unauthorized', '401 → unauthorized')
  assert(JSON.parse(readFileSync(usageFile, 'utf8')).token === null, '401 后持久化 token 被清除')
  fetchGuard.queue(403, '{"error":"suspended"}')
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === false && r.result.error.code === 'unauthorized', '403 → unauthorized')

  fetchGuard.queueError('getaddrinfo ENOTFOUND ollama.com')
  r = await call('check', { token: 'ollama-test-key' })
  assert(r.result.ok === false && r.result.error.code === 'network', '网络异常 → network')

  assert(fetchGuard.unexpected.length === 0, '没有未预期的网络请求')
  assert(fetchGuard.pending() === 0, '本地替身队列全部消费')
  console.log('\nALL BALANCE PARSE TESTS PASSED')
} finally {
  fetchGuard.restore()
  sandbox.cleanup()
}
