import { Context, Service } from '@deepseek-ai/cordis'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import plugin from '../lib/index.js'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
  console.log('ok:', msg)
}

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
class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
  }
  register(route) {
    routes.push(route)
    return () => {
      const index = routes.indexOf(route)
      if (index !== -1) routes.splice(index, 1)
    }
  }
}

const ctx = new Context()
try {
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
} finally {
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
}

console.log('\nALL CORDIS LIFECYCLE TESTS PASSED')
