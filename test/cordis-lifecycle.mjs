import { createTestSandbox, installFetchGuard } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const sandbox = createTestSandbox('cordis-lifecycle')
const fetchGuard = installFetchGuard()
const activeTimers = new Set()
const originalSetInterval = globalThis.setInterval
const originalClearInterval = globalThis.clearInterval
globalThis.setInterval = (callback, delay) => {
  const timer = originalSetInterval(callback, delay)
  activeTimers.add(timer)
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
  assert(fetchGuard.calls.length === 0 && fetchGuard.unexpected.length === 0, 'Cordis 生命周期测试无网络请求')
  console.log('\nALL CORDIS LIFECYCLE TESTS PASSED')
} finally {
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
  fetchGuard.restore()
  await ctx?.dispose?.()
  sandbox.cleanup()
}
