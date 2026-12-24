import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
  console.log('ok:', msg)
}

const hooks = { current: null }
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useState(initial) {
    const frame = hooks.current
    const index = frame.cursor++
    if (!(index in frame.states)) frame.states[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      frame.states[index] = typeof next === 'function' ? next(frame.states[index]) : next
    }
    return [frame.states[index], set]
  },
  useEffect(fn) {
    hooks.current.effects.push(fn)
  },
}

function render(Component, props, store = { states: [], effects: [] }) {
  const previous = hooks.current
  const frame = { cursor: 0, states: store.states, effects: [] }
  hooks.current = frame
  let tree
  try {
    tree = Component(props)
  } finally {
    hooks.current = previous
  }
  store.effects = frame.effects
  return { tree, effects: frame.effects, store }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children ?? []).map(textOf).join('')
  return ''
}

function makeSlots() {
  const injected = []
  const registered = []
  return {
    injected,
    registered,
    inject(name, callback) {
      injected.push(name)
      return callback()
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  }
}

function makeCtx({ slots, connection, intervals }) {
  return {
    get(name) {
      if (name === 'slots') return slots
      if (name === 'connection') return connection
      return undefined
    },
    interval(callback, ms) {
      const record = { callback, ms, cleared: 0 }
      intervals.push(record)
      return () => { record.cleared++ }
    },
  }
}

let registration = null
const sandbox = {
  window: { __ModuleLoader__: { load(entry) { registration = entry } } },
  console,
  setTimeout,
  clearTimeout,
}
vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox, { filename: 'lib/client.js' })
assert(registration !== null && registration.id === 'dsh-ollama-usage', 'client bundle 通过 __ModuleLoader__.load 注册')
assert(typeof registration.factory === 'function', 'client factory 可用')

const calls = []
const connection = {
  rpc: {
    call(channel, endpoint, payload) {
      calls.push({ channel, endpoint, payload })
      return Promise.resolve({
        ok: true,
        value: {
          usage: {
            sessionPercent: 42.5,
            weeklyPercent: 72,
            sessionResetAt: '2026-08-20T13:00:00.000Z',
            weeklyResetAt: '2026-08-24T00:00:00.000Z',
            models: [],
          },
          updatedAt: '2026-08-20T12:00:00.000Z',
          history: [],
          persisted: true,
        },
      })
    },
  },
}
const slots = makeSlots()
const intervals = []
const ctx = makeCtx({ slots, connection, intervals })
const mod = registration.factory((specifier) => {
  if (specifier === 'react') return React
  throw new Error('unexpected require: ' + specifier)
})
assert(Array.isArray(mod.inject) && mod.inject.join(',') === 'slots,connection,timer', 'Cordis inject 声明 slots/connection/timer')
mod.apply(ctx)

assert(slots.injected.join(',') === 'tool.view.cordis,plugins.bundle.config,sidebar.footer.action', 'slots.inject 覆盖三个槽位')
const registered = Object.fromEntries(slots.registered.map((entry) => [entry.options.name, entry]))
assert(registered['tool.view.cordis'].options.key === 'self', 'tool.view.cordis 以 key=self 注册')
assert(registered['plugins.bundle.config'].options.key === 'dsh-ollama-usage', 'plugins.bundle.config 以包名为 key')
assert(registered['sidebar.footer.action'].options.id === 'olusa-bars' && registered['sidebar.footer.action'].options.order === -10, 'sidebar.footer.action 注册 id/order')

const summary = render(registered['plugins.bundle.config'].component, { view: 'summary' })
assert(summary.tree === null, 'plugins.bundle.config summary 视图不渲染面板')
const panelElement = render(registered['plugins.bundle.config'].component, { view: 'page' }).tree
assert(typeof panelElement.type === 'function', '插件详情页包装组件渲染 OllamaUsagePanel')
const panelStore = { states: [], effects: [] }
const panel = render(panelElement.type, panelElement.props, panelStore)
const panelText = textOf(panel.tree)
assert(panelText.includes('⚡ Ollama 用量') && panelText.includes('dsh-ollama-usage · v0.1.18'), '详情页面板渲染标题与 0.1.18 版本号')
assert(panel.effects.length === 1, '详情页面板注册首次 snapshot effect')

const barsWrapper = registered['sidebar.footer.action'].component
const barsElement = barsWrapper({ wide: true })
assert(typeof barsElement.type === 'function', 'sidebar slot 包装组件转发到 UsageBars')
const barsStore = { states: [], effects: [] }
const barsInitial = render(barsElement.type, barsElement.props, barsStore)
assert(textOf(barsInitial.tree).includes('Ollama 未登录'), '无快照时侧栏显示未登录占位')
assert(barsInitial.effects.length === 1, '侧栏组件注册 snapshot effect')
const cleanupBars = barsInitial.effects[0]()
await new Promise((resolve) => setTimeout(resolve, 0))
assert(calls.length === 1 && calls[0].channel === '/ollama-usage' && calls[0].endpoint === 'snapshot', '侧栏经 connection.rpc.call 请求 snapshot')
assert(JSON.stringify(calls[0].payload) === '{}', 'snapshot payload 为对象')
assert(intervals.length === 1 && intervals[0].ms === 60000, '侧栏定时刷新 60s')
const barsLoaded = render(barsElement.type, barsElement.props, barsStore)
const barsText = textOf(barsLoaded.tree)
assert(barsText.includes('会话 5h') && barsText.includes('42.5%') && barsText.includes('72%'), '侧栏渲染会话/周用量进度')
cleanupBars()
assert(intervals[0].cleared === 1, '组件卸载时清理侧栏定时器')

const noConnSlots = makeSlots()
const noConnIntervals = []
mod.apply(makeCtx({ slots: noConnSlots, connection: undefined, intervals: noConnIntervals }))
const fallbackWrapper = Object.fromEntries(noConnSlots.registered.map((entry) => [entry.options.name, entry]))['sidebar.footer.action'].component
const fallbackElement = fallbackWrapper({ wide: true })
const fallbackStore = { states: [], effects: [] }
const fallbackInitial = render(fallbackElement.type, fallbackElement.props, fallbackStore)
const cleanupFallback = fallbackInitial.effects[0]()
await new Promise((resolve) => setTimeout(resolve, 0))
const fallbackLoaded = render(fallbackElement.type, fallbackElement.props, fallbackStore)
assert(textOf(fallbackLoaded.tree).includes('Ollama 未登录'), 'connection 缺失时侧栏降级不抛错')
cleanupFallback()
assert(noConnIntervals[0].cleared === 1, 'connection 缺失路径仍清理定时器')

console.log('\nALL CLIENT CONTRACT TESTS PASSED')
