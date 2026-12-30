import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestSandbox, installFetchGuard } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const sandbox = createTestSandbox('cordis-lifecycle')
const fetchGuard = installFetchGuard()
const activeTimers = new Set()
const intervalDelays = []
const intervalRecords = []
const originalSetInterval = globalThis.setInterval
const originalClearInterval = globalThis.clearInterval
globalThis.setInterval = (callback, delay) => {
  const timer = originalSetInterval(callback, delay)
  activeTimers.add(timer)
  intervalDelays.push(delay)
  intervalRecords.push({ timer, callback, delay })
  return timer
}
globalThis.clearInterval = (timer) => {
  activeTimers.delete(timer)
  return originalClearInterval(timer)
}
const routes = []
let ctx = null

try {
  const { Context, Service } = await import('@deepseek-ai/cordis')
  const { default: TimerService } = await import('@deepseek-ai/cordis-plugin-timer')
  const { default: plugin } = await import('../lib/index.js')

  class FakeWebServer extends Service {
    constructor(serviceCtx) {
      super(serviceCtx, 'webServer')
    }
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index !== -1) routes.splice(index, 1)
      }
    }
  }

  ctx = new Context()
  const webFiber = ctx.plugin(FakeWebServer)
  await webFiber
  const timerFiber = ctx.plugin(TimerService)
  await timerFiber
  const pluginFiber = ctx.plugin(plugin)
  await pluginFiber

  assert(routes.length === 1 && routes[0].path === '/ollama-usage' && routes[0].auth === 'required', '真实 Cordis 中注册 /ollama-usage 路由并声明 required 认证')
  assert(activeTimers.size === 1, '真实 Cordis 中宿主定时器已创建')
  assert(intervalDelays.includes(600000), '宿主定时器按 10 分钟周期注册')

  await pluginFiber.dispose()
  assert(routes.length === 0, '插件卸载时路由 disposer 移除注册')
  assert(activeTimers.size === 0, '插件卸载时宿主定时器已清理')

  const reloaded = ctx.plugin(plugin)
  await reloaded
  assert(routes.length === 1 && activeTimers.size === 1, '插件重新加载可恢复路由与定时器')
  await reloaded.dispose()
  assert(routes.length === 0 && activeTimers.size === 0, '二次卸载同样清理干净')

  await timerFiber.dispose()
  await webFiber.dispose()
  assert(activeTimers.size === 0, '服务层卸载后无残留定时器')

  class LegacyTimerService extends Service {
    constructor(serviceCtx) {
      super(serviceCtx, 'timer')
      serviceCtx.mixin('timer', ['interval'])
    }
    interval(callback, delay) {
      return this.ctx.effect(() => {
        const timer = setInterval(callback, delay)
        return () => clearInterval(timer)
      }, 'legacy interval')
    }
  }

  const legacyCtx = new Context()
  const legacyWebFiber = legacyCtx.plugin(FakeWebServer)
  await legacyWebFiber
  const legacyTimerFiber = legacyCtx.plugin(LegacyTimerService)
  await legacyTimerFiber
  routes.length = 0
  const legacyPluginFiber = legacyCtx.plugin(plugin)
  await legacyPluginFiber
  assert(routes.length === 1 && activeTimers.size === 1, '旧宿主 timer 服务键可激活插件并创建定时器')
  await legacyPluginFiber.dispose()
  assert(routes.length === 0 && activeTimers.size === 0, '旧宿主键卸载后路由与定时器全部清理')
  await legacyTimerFiber.dispose()
  await legacyWebFiber.dispose()
  await legacyCtx.fiber.dispose()
  assert(activeTimers.size === 0, '旧宿主服务层卸载后无残留定时器')

  const usageDir = sandbox.assertInside(join(sandbox.dshHome, 'storages', 'ollama-usage'))
  mkdirSync(usageDir, { recursive: true })
  const usageFile = join(usageDir, 'usage.json')
  writeFileSync(usageFile, JSON.stringify({
    token: 'ollama-lifecycle-key',
    updatedAt: '2026-08-20T10:00:00.000Z',
    usage: { sessionPercent: 1, weeklyPercent: 2 },
    history: [],
  }))
  fetchGuard.queue(200, JSON.stringify({
    included: {
      session: { remaining_percent: 80, resets_at: '2026-08-20T15:00:00.000Z' },
      weekly: { remaining_percent: 60, resets_at: '2026-08-24T00:00:00.000Z' },
    },
  }))
  const refreshCtx = new Context()
  const refreshWebFiber = refreshCtx.plugin(FakeWebServer)
  await refreshWebFiber
  const refreshTimerFiber = refreshCtx.plugin(TimerService)
  await refreshTimerFiber
  routes.length = 0
  const recordsBeforeRefresh = intervalRecords.length
  const refreshFiber = refreshCtx.plugin(plugin)
  await refreshFiber
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert(fetchGuard.calls.length === 1, '首次自动刷新经本地 fetch 替身执行')
  const firstRec = JSON.parse(readFileSync(usageFile, 'utf8'))
  assert(firstRec.usage.sessionPercent === 20 && firstRec.usage.weeklyPercent === 40, '首次自动刷新写入换算后的用量')
  const refreshInterval = intervalRecords.slice(recordsBeforeRefresh).find((record) => record.delay === 600000)
  assert(refreshInterval !== undefined && typeof refreshInterval.callback === 'function', '定时器服务注册了 10 分钟自动刷新回调')
  fetchGuard.queue(200, JSON.stringify({
    included: {
      session: { remaining_percent: 70 },
      weekly: { remaining_percent: 50 },
    },
  }))
  refreshInterval.callback()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert(fetchGuard.calls.length === 2, '周期回调触发第二次自动刷新')
  const secondRec = JSON.parse(readFileSync(usageFile, 'utf8'))
  assert(secondRec.usage.sessionPercent === 30 && secondRec.usage.weeklyPercent === 50, '周期回调更新持久化用量')
  await refreshFiber.dispose()
  assert(routes.length === 0 && activeTimers.size === 0, '刷新测试卸载后路由与定时器全部清理')
  await refreshTimerFiber.dispose()
  await refreshWebFiber.dispose()
  await refreshCtx.fiber.dispose()
  assert(activeTimers.size === 0, '刷新测试服务层卸载后无残留定时器')
  assert(fetchGuard.calls.length === 2 && fetchGuard.unexpected.length === 0, 'Cordis 生命周期测试仅使用排队 fetch 替身')
  console.log('\nALL CORDIS LIFECYCLE TESTS PASSED')
} finally {
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
  fetchGuard.restore()
  await ctx?.dispose?.()
  sandbox.cleanup()
}
