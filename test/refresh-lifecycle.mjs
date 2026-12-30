import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createTestSandbox } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const sandbox = createTestSandbox('refresh-lifecycle')
const usageDir = sandbox.assertInside(join(sandbox.dshHome, 'storages', 'ollama-usage'))
mkdirSync(usageDir, { recursive: true })
const usageFile = join(usageDir, 'usage.json')
const writeUsage = (token, percent = 10, extra = {}) => writeFileSync(usageFile, JSON.stringify({
  token,
  updatedAt: '2026-08-20T10:00:00.000Z',
  usage: { sessionPercent: percent, weeklyPercent: percent + 5 },
  history: [{ at: '2026-08-20T09:00:00.000Z', sessionPercent: percent, weeklyPercent: percent + 5 }],
  ...extra,
}))
const readUsage = () => JSON.parse(readFileSync(usageFile, 'utf8'))
const flush = () => new Promise((resolve) => setTimeout(resolve, 20))
const balanceResponse = (status, remaining) => new Response(JSON.stringify({
  included: {
    session: { remaining_percent: remaining },
    weekly: { remaining_percent: remaining },
  },
}), { status })

const plans = []
const requests = []
const originalFetch = globalThis.fetch
globalThis.fetch = (url, init) => {
  if (url !== 'https://ollama.com/api/balance') throw new Error('unexpected fetch url: ' + url)
  const plan = plans.shift()
  if (plan === undefined) throw new Error('unexpected fetch without queued response')
  plan.signal = init.signal
  const record = { token: init.headers.Authorization, signal: init.signal, plan }
  requests.push(record)
  if (plan.kind === 'deferred') return plan.promise
  return Promise.resolve(balanceResponse(plan.status, plan.remaining))
}
const immediate = (remaining = 50, status = 200) => ({ kind: 'immediate', status, remaining })
const deferred = () => {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { kind: 'deferred', promise, resolve }
}

const activeIntervals = new Set()
const intervalRecords = []
const originalSetInterval = globalThis.setInterval
const originalClearInterval = globalThis.clearInterval
globalThis.setInterval = (callback, delay) => {
  const timer = originalSetInterval(callback, delay)
  activeIntervals.add(timer)
  intervalRecords.push({ timer, callback, delay })
  return timer
}
globalThis.clearInterval = (timer) => {
  activeIntervals.delete(timer)
  return originalClearInterval(timer)
}

const routes = new Set()
const contexts = []
let ctx = null

try {
  const { Context, Service } = await import('@deepseek-ai/cordis')
  const { default: TimerService } = await import('@deepseek-ai/cordis-plugin-timer')
  const { default: plugin } = await import('../lib/index.js')

  class FakeWebServer extends Service {
    constructor(serviceCtx) { super(serviceCtx, 'webServer') }
    register(route) {
      routes.add(route)
      return () => { routes.delete(route) }
    }
  }

  async function createContext() {
    const instanceCtx = new Context()
    contexts.push(instanceCtx)
    const webFiber = instanceCtx.plugin(FakeWebServer)
    await webFiber
    const timerFiber = instanceCtx.plugin(TimerService)
    await timerFiber
    return instanceCtx
  }

  async function rpc(method, payload = {}) {
    const route = [...routes].at(-1)
    assert(route !== undefined, '存在 /ollama-usage 路由')
    const req = Object.assign(Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload })]), {
      method: 'POST',
      url: '/ollama-usage/' + method,
      headers: { host: 'localhost', 'content-type': 'application/json' },
    })
    let body = null
    await route.handler(req, { setHeader() {}, end(data) { body = data } })
    return JSON.parse(body).result
  }

  async function startInstance(targetCtx) {
    const fiber = targetCtx.plugin(plugin)
    await fiber
    await flush()
    return fiber
  }

  function currentInterval() {
    const record = [...intervalRecords].reverse().find((item) => item.delay === 600000 && activeIntervals.has(item.timer))
    assert(record !== undefined, '存在活动的 10 分钟自动刷新定时器')
    return record
  }

  async function setupWithToken(targetCtx, token) {
    writeUsage(null)
    const fiber = await startInstance(targetCtx)
    plans.push(immediate(80))
    const checked = await rpc('check', { token })
    assert(checked.ok === true, `初始化凭证 ${token} 成功`)
    return fiber
  }

  ctx = await createContext()
  let fiber = await setupWithToken(ctx, 'dummy-old')
  const beforeOld = readUsage()

  const oldPending = deferred()
  plans.push(oldPending)
  const oldRefresh = currentInterval().callback()
  assert(requests.length === 2 && requests[1].plan === oldPending, '周期刷新发起挂起请求')
  await fiber.dispose()
  assert(oldPending.signal.aborted === true, '卸载旧实例立即 abort 在途 fetch')
  assert(routes.size === 0 && activeIntervals.size === 0, '旧实例卸载清理路由与定时器')

  plans.push(immediate(70))
  fiber = await startInstance(ctx)
  plans.push(immediate(60))
  const switched = await rpc('check', { token: 'dummy-new' })
  assert(switched.ok === true, '新实例换 Key 成功')
  const beforeLate = readUsage()
  assert(beforeLate.token === 'dummy-new' && beforeLate.usage.sessionPercent === 40, '新实例凭证与快照已写入')
  oldPending.resolve(balanceResponse(200, 10))
  await oldRefresh
  await flush()
  const afterLate = readUsage()
  assert(afterLate.token === 'dummy-new', '旧实例迟到 200 不覆盖新实例凭证')
  assert(afterLate.usage.sessionPercent === beforeLate.usage.sessionPercent, '旧实例迟到 200 不覆盖新实例快照')
  assert(afterLate.history.length === beforeLate.history.length, '旧实例迟到 200 不追加历史')
  assert(beforeOld.token === 'dummy-old', '旧实例初始凭证基线正确')

  const forgetPending = deferred()
  plans.push(forgetPending)
  const forgetRefresh = currentInterval().callback()
  assert(requests.at(-1).plan === forgetPending, '同实例周期刷新发起挂起请求')
  const beforeForget = readUsage()
  const forgotten = await rpc('forget')
  assert(forgotten.ok === true && readUsage().token === null, 'forget 清除凭证')
  assert(forgetPending.signal.aborted === true, 'forget 立即 abort 在途 fetch')
  forgetPending.resolve(balanceResponse(200, 5))
  await forgetRefresh
  await flush()
  const afterForget = readUsage()
  assert(afterForget.token === null, 'forget 后迟到 200 不恢复凭证')
  assert(afterForget.usage.sessionPercent === beforeForget.usage.sessionPercent && afterForget.history.length === beforeForget.history.length, 'forget 后迟到 200 不改写快照与历史')

  await fiber.dispose()

  for (const status of [401, 403]) {
    fiber = await setupWithToken(ctx, 'dummy-old')
    const pending = deferred()
    plans.push(pending)
    const refresh = currentInterval().callback()
    const beforeReplace = readUsage()
    plans.push(immediate(50))
    const replaced = await rpc('check', { token: 'dummy-new' })
    assert(replaced.ok === true && readUsage().token === 'dummy-new', `换 Key 成功(${status} 场景)`)
    const beforeLateAuth = readUsage()
    assert(pending.signal.aborted === true, `换 Key 立即 abort 旧 fetch(${status})`)
    pending.resolve(balanceResponse(status, 10))
    await refresh
    await flush()
    const afterLateAuth = readUsage()
    assert(afterLateAuth.token === 'dummy-new', `迟到 ${status} 不清除新 Key`)
    assert(afterLateAuth.usage.sessionPercent === beforeLateAuth.usage.sessionPercent && afterLateAuth.history.length === beforeLateAuth.history.length, `迟到 ${status} 不改写快照与历史`)
    assert(beforeReplace.token === 'dummy-old', `换 Key 前旧凭证基线正确(${status})`)
    await fiber.dispose()
  }

  writeUsage('dummy-old', 10)
  const initialPending = deferred()
  plans.push(initialPending)
  fiber = await startInstance(ctx)
  assert(requests.at(-1).plan === initialPending, '首次自动刷新发起挂起请求')
  const beforeInitialForget = readUsage()
  const initialForget = await rpc('forget')
  assert(initialForget.ok === true && readUsage().token === null, '首次刷新挂起时 forget 清除凭证')
  assert(initialPending.signal.aborted === true, 'forget 立即 abort 首次刷新 fetch')
  initialPending.resolve(balanceResponse(200, 5))
  await flush()
  const afterInitialForget = readUsage()
  assert(afterInitialForget.token === null && afterInitialForget.usage.sessionPercent === beforeInitialForget.usage.sessionPercent, '首次刷新迟到 200 不恢复或改写状态')
  await fiber.dispose()

  writeUsage('dummy-old', 10)
  const oldInstancePending = deferred()
  plans.push(oldInstancePending)
  const oldInstance = await startInstance(ctx)
  const beforeOverlap = readUsage()
  const newInstancePending = deferred()
  plans.push(newInstancePending)
  const newInstance = await startInstance(ctx)
  assert(requests.at(-1).plan === newInstancePending && newInstancePending.signal.aborted === false, '新实例在途请求独立于旧实例')
  await oldInstance.dispose()
  assert(oldInstancePending.signal.aborted === true, '旧实例卸载只 abort 自己的在途请求')
  assert(newInstancePending.signal.aborted === false, '旧实例卸载不 abort 同进程新实例请求')
  newInstancePending.resolve(balanceResponse(200, 40))
  await flush()
  const afterOverlap = readUsage()
  assert(afterOverlap.token === 'dummy-old' && afterOverlap.usage.sessionPercent === 60, '新实例在途响应成功写入')
  assert(beforeOverlap.usage.sessionPercent === 10, '重叠前磁盘基线正确')
  assert(newInstance.state === 2 && routes.size === 1 && activeIntervals.size === 1, '旧实例卸载后新实例仍活跃')
  await newInstance.dispose()
  assert(routes.size === 0 && activeIntervals.size === 0, '最终卸载无路由与定时器残留')

  console.log('\nALL REFRESH LIFECYCLE TESTS PASSED')
} finally {
  globalThis.fetch = originalFetch
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
  for (const timer of activeIntervals) originalClearInterval(timer)
  for (const item of contexts) await item?.fiber?.dispose?.()
  sandbox.cleanup()
}
