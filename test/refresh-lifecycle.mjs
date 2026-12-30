import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createTestSandbox } from './sandbox.mjs'
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) } console.log('ok:', msg) }
const sandbox = createTestSandbox('refresh-lifecycle'); const usageDir = sandbox.assertInside(join(sandbox.dshHome, 'storages', 'ollama-usage'))
mkdirSync(usageDir, { recursive: true })
const usageFile = join(usageDir, 'usage.json'); const writeUsage = (token, percent = 10, extra = {}) => writeFileSync(usageFile, JSON.stringify({
  token,
  updatedAt: '2026-08-20T10:00:00.000Z',
  usage: { sessionPercent: percent, weeklyPercent: percent + 5 },
  history: [{ at: '2026-08-20T09:00:00.000Z', sessionPercent: percent, weeklyPercent: percent + 5 }],
  ...extra,
}))
const readUsage = () => JSON.parse(readFileSync(usageFile, 'utf8')); const flush = () => new Promise((resolve) => setTimeout(resolve, 20))
const balanceResponse = (status, remaining) => new Response(JSON.stringify({ included: { session: { remaining_percent: remaining }, weekly: { remaining_percent: remaining } } }), { status })
const plans = []; const requests = []
const originalFetch = globalThis.fetch
globalThis.fetch = (url, init) => {
  if (url !== 'https://ollama.com/api/balance') throw new Error(`unexpected fetch url: ${url}`)
  const plan = plans.shift()
  if (plan === undefined) throw new Error('unexpected fetch without queued response')
  plan.signal = init.signal
  const record = { token: init.headers.Authorization, signal: init.signal, plan }
  requests.push(record)
  if (plan.kind === 'deferred') return plan.promise
  return Promise.resolve(balanceResponse(plan.status, plan.remaining))
}
const immediate = (remaining = 50, status = 200) => ({ kind: 'immediate', status, remaining })
const deferred = () => {; let resolve
  const promise = new Promise((res) => { resolve = res })
  return { kind: 'deferred', promise, resolve }
} 
const activeIntervals = new Set(); const intervalRecords = []
const originalSetInterval = globalThis.setInterval; const originalClearInterval = globalThis.clearInterval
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
const routes = new Set(); const contexts = []
let ctx = null
try {
  const { Context, Service } = await import('@deepseek-ai/cordis'); const { default: TimerService } = await import('@deepseek-ai/cordis-plugin-timer')
  const { default: plugin } = await import('../lib/index.js')
  class FakeWebServer extends Service {
    constructor(serviceCtx) { super(serviceCtx, 'webServer') }
    register(route) {
      if ([...routes].some((item) => item.path === route.path)) throw new Error(`duplicate prefix route: ${route.path}`)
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
    const req = Object.assign(Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload })]), { method: 'POST', url: `/ollama-usage/${method}`, headers: { host: 'localhost', 'content-type': 'application/json' } })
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
  async function waitForPlan(plan) {
    for (let i = 0; i < 100 && !requests.some((item) => item.plan === plan); i++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert(requests.some((item) => item.plan === plan), '请求已发起')
  }
  function currentInterval() {
    const record = [...intervalRecords].reverse().find((item) => item.delay === 600000 && activeIntervals.has(item.timer))
    assert(record !== undefined, '存在活动的 10 分钟自动刷新定时器')
    return record
  }
  async function setupWithToken(targetCtx, token) {
    writeUsage(null)
    const fiber = await startInstance(targetCtx)
    plans.push(immediate(80)); const checked = await rpc('check', { token })
    assert(checked.ok === true, `初始化凭证 ${token} 成功`)
    return fiber
  }
  ctx = await createContext()
  let fiber = await setupWithToken(ctx, 'dummy-old'); const beforeOld = readUsage()
  const oldPending = deferred(); plans.push(oldPending)
  const oldRefresh = currentInterval().callback()
  await waitForPlan(oldPending)
  assert(requests.at(-1).plan === oldPending, '周期刷新发起挂起请求')
  await fiber.dispose()
  assert(oldPending.signal.aborted === true, '卸载旧实例立即 abort 在途 fetch'); assert(routes.size === 0 && activeIntervals.size === 0, '旧实例卸载清理路由与定时器')
  plans.push(immediate(70))
  fiber = await startInstance(ctx)
  plans.push(immediate(60)); const switched = await rpc('check', { token: 'dummy-new' })
  assert(switched.ok === true, '新实例换 Key 成功')
  const beforeLate = readUsage()
  assert(beforeLate.token === 'dummy-new' && beforeLate.usage.sessionPercent === 40, '新实例凭证与快照已写入')
  oldPending.resolve(balanceResponse(200, 10))
  await oldRefresh
  await flush()
  const afterLate = readUsage()
  assert(afterLate.token === 'dummy-new', '旧实例迟到 200 不覆盖新实例凭证'); assert(afterLate.usage.sessionPercent === beforeLate.usage.sessionPercent, '旧实例迟到 200 不覆盖新实例快照'); assert(afterLate.history.length === beforeLate.history.length, '旧实例迟到 200 不追加历史'); assert(beforeOld.token === 'dummy-old', '旧实例初始凭证基线正确')
  const forgetPending = deferred(); plans.push(forgetPending)
  const forgetRefresh = currentInterval().callback()
  await waitForPlan(forgetPending)
  assert(requests.at(-1).plan === forgetPending, '同实例周期刷新发起挂起请求')
  const beforeForget = readUsage(); const forgotten = await rpc('forget')
  assert(forgotten.ok === true && readUsage().token === null, 'forget 清除凭证'); assert(forgetPending.signal.aborted === true, 'forget 立即 abort 在途 fetch')
  forgetPending.resolve(balanceResponse(200, 5))
  await forgetRefresh
  await flush()
  const afterForget = readUsage()
  assert(afterForget.token === null, 'forget 后迟到 200 不恢复凭证'); assert(afterForget.usage.sessionPercent === beforeForget.usage.sessionPercent && afterForget.history.length === beforeForget.history.length, 'forget 后迟到 200 不改写快照与历史')
  await fiber.dispose()
  for (const status of [401, 403]) {
    fiber = await setupWithToken(ctx, 'dummy-old')
    const pending = deferred(); plans.push(pending)
    const refresh = currentInterval().callback()
    await waitForPlan(pending)
    const beforeReplace = readUsage()
    plans.push(immediate(50)); const replaced = await rpc('check', { token: 'dummy-new' })
    assert(replaced.ok === true && readUsage().token === 'dummy-new', `换 Key 成功(${status} 场景)`)
    const beforeLateAuth = readUsage()
    assert(pending.signal.aborted === true, `换 Key 立即 abort 旧 fetch(${status})`)
    pending.resolve(balanceResponse(status, 10))
    await refresh
    await flush()
    const afterLateAuth = readUsage()
    assert(afterLateAuth.token === 'dummy-new', `迟到 ${status} 不清除新 Key`); assert(afterLateAuth.usage.sessionPercent === beforeLateAuth.usage.sessionPercent && afterLateAuth.history.length === beforeLateAuth.history.length, `迟到 ${status} 不改写快照与历史`); assert(beforeReplace.token === 'dummy-old', `换 Key 前旧凭证基线正确(${status})`)
    await fiber.dispose()
  }
  writeUsage('dummy-old', 10)
  const initialPending = deferred(); plans.push(initialPending)
  fiber = await startInstance(ctx)
  await waitForPlan(initialPending)
  assert(requests.at(-1).plan === initialPending, '首次自动刷新发起挂起请求')
  const beforeInitialForget = readUsage(); const initialForget = await rpc('forget')
  assert(initialForget.ok === true && readUsage().token === null, '首次刷新挂起时 forget 清除凭证'); assert(initialPending.signal.aborted === true, 'forget 立即 abort 首次刷新 fetch')
  initialPending.resolve(balanceResponse(200, 5))
  await flush()
  const afterInitialForget = readUsage()
  assert(afterInitialForget.token === null && afterInitialForget.usage.sessionPercent === beforeInitialForget.usage.sessionPercent, '首次刷新迟到 200 不恢复或改写状态')
  await fiber.dispose()
  writeUsage('dummy-old', 10)
  const oldInstancePending = deferred(); plans.push(oldInstancePending)
  const oldInstance = await startInstance(ctx)
  await waitForPlan(oldInstancePending)
  const beforeOverlap = readUsage(); const newInstancePending = deferred(); plans.push(newInstancePending)
  const newInstance = await startInstance(ctx)
  await waitForPlan(newInstancePending)
  assert(requests.at(-1).plan === newInstancePending && newInstancePending.signal.aborted === false, '新实例在途请求独立于旧实例'); assert((await rpc('snapshot')).ok === true && (await rpc('auth-state')).ok === true, '重叠实例期间旧路由端点读写正常')
  await oldInstance.dispose()
  assert(oldInstancePending.signal.aborted === true, '旧实例卸载只 abort 自己的在途请求'); assert(newInstancePending.signal.aborted === false, '旧实例卸载不 abort 同进程新实例请求')
  newInstancePending.resolve(balanceResponse(200, 40))
  await flush()
  const afterOverlap = readUsage()
  assert(afterOverlap.token === 'dummy-old' && afterOverlap.usage.sessionPercent === 60, '新实例在途响应成功写入'); assert(beforeOverlap.usage.sessionPercent === 10, '重叠前磁盘基线正确'); assert(newInstance.state === 2 && routes.size === 1 && activeIntervals.size === 1, '旧实例卸载后新实例仍活跃'); assert((await rpc('auth-state')).ok === true, '旧实例卸载后新实例接管 RPC 路由')
  plans.push(immediate(70)); const takeoverCheck = await rpc('check', { token: 'dummy-takeover' })
  assert(takeoverCheck.ok === true && readUsage().token === 'dummy-takeover', '旧实例先退后新路由可写'); assert((await rpc('forget')).ok === true && readUsage().token === null, '旧实例先退后新路由 forget 正常')
  await newInstance.dispose()
  assert(routes.size === 0 && activeIntervals.size === 0, '最终卸载无路由与定时器残留')
  writeUsage('dummy-old', 10)
  const oldStayPending = deferred(); plans.push(oldStayPending)
  const oldStay = await startInstance(ctx)
  await waitForPlan(oldStayPending)
  const newFirstPending = deferred(); plans.push(newFirstPending)
  const newFirst = await startInstance(ctx)
  await waitForPlan(newFirstPending)
  assert((await rpc('snapshot')).ok === true && (await rpc('auth-state')).ok === true, '新实例先退前旧路由端点正常')
  await newFirst.dispose()
  assert(newFirstPending.signal.aborted === true && oldStayPending.signal.aborted === false && routes.size === 1 && activeIntervals.size === 1, '新实例先退不影响旧实例路由与在途请求')
  plans.push(immediate(70)); const oldWrote = await rpc('check', { token: 'dummy-old-after-new' })
  assert(oldWrote.ok === true && readUsage().token === 'dummy-old-after-new' && readUsage().usage.sessionPercent === 30, '新实例先退后旧实例继续正常写')
  oldStayPending.resolve(balanceResponse(200, 40))
  await flush()
  assert(readUsage().token === 'dummy-old-after-new' && readUsage().usage.sessionPercent === 30, '旧实例迟到刷新 stale 不覆盖新保存'); assert((await rpc('forget')).ok === true && readUsage().token === null && (await rpc('auth-state')).value.localTokenPresent === false, '新实例先退后旧路由 forget/auth-state 一致')
  await oldStay.dispose()
  assert(routes.size === 0 && activeIntervals.size === 0, '新实例先退路径最终卸载无路由与定时器残留')
  for (const status of [200, 401, 403]) {
    fiber = await setupWithToken(ctx, 'dummy-new')
    const firstPending = deferred(); plans.push(firstPending)
    const first = rpc('check')
    await waitForPlan(firstPending)
    plans.push(immediate(80)); const second = await rpc('check')
    assert(second.ok === true && readUsage().usage.sessionPercent === 20, `同 Key 后发请求成功(${status})`)
    const before = readUsage()
    firstPending.resolve(balanceResponse(status, 10))
    const late = await first
    await flush()
    const after = readUsage()
    assert(late.error?.code === 'stale' && after.token === 'dummy-new' && after.usage.sessionPercent === 20 && after.history.length === before.history.length, `同 Key 迟到 ${status} 不覆盖快照或清除凭证`)
    await fiber.dispose()
  }
  for (const status of [401, 403]) {
    fiber = await setupWithToken(ctx, 'dummy-new')
    const before = readUsage(); const pending = deferred(); plans.push(pending)
    const attempted = rpc('check', { token: 'dummy-candidate-invalid' })
    await waitForPlan(pending)
    pending.resolve(balanceResponse(status, 10))
    const result = await attempted
    assert(result.error?.code === 'unauthorized' && JSON.stringify(readUsage()) === JSON.stringify(before), `无效候选 ${status} 不删除已存凭证`)
    await fiber.dispose()
  }
  fiber = await setupWithToken(ctx, 'dummy-old')
  const manualPending = deferred(); plans.push(manualPending)
  const manual = rpc('check', { token: 'dummy-manual-replacement' })
  await waitForPlan(manualPending)
  plans.push(immediate(80))
  await currentInterval().callback()
  manualPending.resolve(balanceResponse(200, 31))
  const manualResult = await manual
  assert(manualPending.signal.aborted === false && manualResult.ok === true && readUsage().token === 'dummy-manual-replacement' && readUsage().usage.sessionPercent === 69, '手动换 Key 期间周期刷新不取消候选请求')
  await fiber.dispose()
  console.log('\nALL REFRESH LIFECYCLE TESTS PASSED')
} finally {
  globalThis.fetch = originalFetch
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
  for (const timer of activeIntervals) originalClearInterval(timer)
  for (const item of contexts) await item?.fiber?.dispose?.()
  sandbox.cleanup()
}
