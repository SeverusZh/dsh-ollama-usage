import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createTestSandbox, installFetchGuard } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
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
  if (typeof node === 'object') {
    if (typeof node.type === 'function') return textOf(node.type(node.props))
    return (node.children ?? []).map(textOf).join('')
  }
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

function makeConnection(handler) {
  const calls = []
  return {
    calls,
    rpc: {
      call(channel, endpoint, payload) {
        calls.push({ channel, endpoint, payload })
        return handler(channel, endpoint, payload)
      },
    },
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const snapshotValue = {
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
}
const snapshotOk = () => Promise.resolve({ ok: true, value: snapshotValue })

const sandbox = createTestSandbox('client-contract')
const fetchGuard = installFetchGuard()
const unhandled = []
const onUnhandled = (reason) => { unhandled.push(reason) }
process.on('unhandledRejection', onUnhandled)
try {
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let registration = null
  const vmSandbox = {
    window: { __ModuleLoader__: { load(entry) { registration = entry } } },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(clientSource, vmSandbox, { filename: 'lib/client.js' })
  assert(registration !== null && registration.id === 'dsh-ollama-usage', 'client bundle 通过 __ModuleLoader__.load 注册')
  assert(typeof registration.factory === 'function', 'client factory 可用')

  const mod = registration.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require: ${specifier}`)
  })
  assert(Array.isArray(mod.inject) && mod.inject.join(',') === 'slots,connection,timer', 'Cordis inject 声明 slots/connection/timer')

  const slots = makeSlots()
  const intervals = []
  const connection = makeConnection(snapshotOk)
  mod.apply(makeCtx({ slots, connection, intervals }))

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
  assert(textOf(panel.tree).includes('⚡ Ollama 用量') && textOf(panel.tree).includes('dsh-ollama-usage · v0.1.18-beta.0'), '详情页面板渲染标题与 beta 候选版本号')
  assert(panel.effects.length === 1, '详情页面板注册首次 snapshot effect')
  const cleanupPanel = panel.effects[0]()
  await flush()
  assert(connection.calls.length === 1 && connection.calls[0].channel === '/ollama-usage' && connection.calls[0].endpoint === 'snapshot', '详情面板 effect 真实执行 connection.rpc.call snapshot')
  assert(JSON.stringify(connection.calls[0].payload) === '{}', '详情面板 snapshot payload 为对象')
  assert(intervals.length === 1 && intervals[0].ms === 60000, '详情面板定时刷新 60s')
  const panelLoaded = render(panelElement.type, panelElement.props, panelStore)
  const panelLoadedText = textOf(panelLoaded.tree)
  assert(panelLoadedText.includes('会话用量（每 5 小时）') && panelLoadedText.includes('已用 42.5%'), '详情面板 effect 结果渲染用量进度')
  assert(panelLoadedText.includes('✓ 已持久化到本地'), '详情面板渲染持久化状态')
  cleanupPanel()
  assert(intervals[0].cleared === 1, '详情面板卸载时清理定时器')

  const rejectedIntervals = []
  const rejectedConnection = makeConnection(() => Promise.reject(new Error('snapshot rejected')))
  const rejectedSlots = makeSlots()
  mod.apply(makeCtx({ slots: rejectedSlots, connection: rejectedConnection, intervals: rejectedIntervals }))
  const rejectedRegistered = Object.fromEntries(rejectedSlots.registered.map((entry) => [entry.options.name, entry]))
  const rejectedPanelElement = render(rejectedRegistered['plugins.bundle.config'].component, { view: 'page' }).tree
  const rejectedStore = { states: [], effects: [] }
  const rejectedPanel = render(rejectedPanelElement.type, rejectedPanelElement.props, rejectedStore)
  const cleanupRejected = rejectedPanel.effects[0]()
  await flush()
  assert(rejectedConnection.calls.length === 1, '异常 RPC 拒绝路径触发一次 snapshot 调用')
  const rejectedLoaded = render(rejectedPanelElement.type, rejectedPanelElement.props, rejectedStore)
  assert(textOf(rejectedLoaded.tree).includes('尚未登录 Ollama 账号'), 'RPC 拒绝异常降级到登录引导而不崩溃')
  cleanupRejected()
  assert(rejectedIntervals.length === 1 && rejectedIntervals[0].cleared === 1, '异常 RPC 后卸载仍清理详情面板定时器')

  const errorIntervals = []
  const errorConnection = makeConnection(() => Promise.resolve({ ok: false, error: { code: 'internal', message: 'rpc failed', details: {} } }))
  const errorSlots = makeSlots()
  mod.apply(makeCtx({ slots: errorSlots, connection: errorConnection, intervals: errorIntervals }))
  const errorWrapper = Object.fromEntries(errorSlots.registered.map((entry) => [entry.options.name, entry]))['sidebar.footer.action'].component
  const errorBarsElement = errorWrapper({ wide: true })
  const errorStore = { states: [], effects: [] }
  const errorBars = render(errorBarsElement.type, errorBarsElement.props, errorStore)
  const cleanupErrorBars = errorBars.effects[0]()
  await flush()
  const errorLoaded = render(errorBarsElement.type, errorBarsElement.props, errorStore)
  assert(textOf(errorLoaded.tree).includes('Ollama 未登录'), 'RPC 失败结果对象使侧栏降级为空态')
  cleanupErrorBars()
  assert(errorIntervals.length === 1 && errorIntervals[0].cleared === 1, 'RPC 失败后侧栏卸载清理定时器')

  const barsWrapper = registered['sidebar.footer.action'].component
  const barsElement = barsWrapper({ wide: true })
  assert(typeof barsElement.type === 'function', 'sidebar slot 包装组件转发到 UsageBars')
  const barsStore = { states: [], effects: [] }
  const barsConnection = makeConnection(snapshotOk)
  const barsSlots = makeSlots()
  const barsIntervals = []
  mod.apply(makeCtx({ slots: barsSlots, connection: barsConnection, intervals: barsIntervals }))
  const barsRegistered = Object.fromEntries(barsSlots.registered.map((entry) => [entry.options.name, entry]))
  const liveBarsElement = barsRegistered['sidebar.footer.action'].component({ wide: true })
  const barsInitial = render(liveBarsElement.type, liveBarsElement.props, barsStore)
  assert(textOf(barsInitial.tree).includes('Ollama 未登录'), '无快照时侧栏显示未登录占位')
  assert(barsInitial.effects.length === 1, '侧栏组件注册 snapshot effect')
  const cleanupBars = barsInitial.effects[0]()
  await flush()
  assert(barsConnection.calls.length === 1 && barsConnection.calls[0].channel === '/ollama-usage' && barsConnection.calls[0].endpoint === 'snapshot', '侧栏经 connection.rpc.call 请求 snapshot')
  assert(JSON.stringify(barsConnection.calls[0].payload) === '{}', '侧栏 snapshot payload 为对象')
  assert(barsIntervals.length === 1 && barsIntervals[0].ms === 60000, '侧栏定时刷新 60s')
  const barsLoaded = render(liveBarsElement.type, liveBarsElement.props, barsStore)
  const barsText = textOf(barsLoaded.tree)
  assert(barsText.includes('会话 5h') && barsText.includes('42.5%') && barsText.includes('72%'), '侧栏渲染会话/周用量进度')
  cleanupBars()
  assert(barsIntervals[0].cleared === 1, '组件卸载时清理侧栏定时器')

  const noConnSlots = makeSlots()
  const noConnIntervals = []
  mod.apply(makeCtx({ slots: noConnSlots, connection: undefined, intervals: noConnIntervals }))
  const fallbackWrapper = Object.fromEntries(noConnSlots.registered.map((entry) => [entry.options.name, entry]))['sidebar.footer.action'].component
  const fallbackElement = fallbackWrapper({ wide: true })
  const fallbackStore = { states: [], effects: [] }
  const fallbackInitial = render(fallbackElement.type, fallbackElement.props, fallbackStore)
  const cleanupFallback = fallbackInitial.effects[0]()
  await flush()
  const fallbackLoaded = render(fallbackElement.type, fallbackElement.props, fallbackStore)
  assert(textOf(fallbackLoaded.tree).includes('Ollama 未登录'), 'connection 缺失时侧栏降级不抛错')
  cleanupFallback()
  assert(noConnIntervals[0].cleared === 1, 'connection 缺失路径仍清理定时器')

  await flush()
  assert(unhandled.length === 0, '异常 RPC 路径没有未处理的 Promise 拒绝')
  assert(fetchGuard.calls.length === 0 && fetchGuard.unexpected.length === 0, '客户端契约测试无网络请求')
  console.log('\nALL CLIENT CONTRACT TESTS PASSED')
} finally {
  process.off('unhandledRejection', onUnhandled)
  fetchGuard.restore()
  sandbox.cleanup()
}
