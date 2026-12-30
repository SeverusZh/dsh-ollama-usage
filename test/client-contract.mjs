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
  useRef(initial) {
    return { current: initial }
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

function findNode(node, predicate) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const item of node) { const hit = findNode(item, predicate); if (hit) return hit } return null }
  if (predicate(node)) return node
  return node.children ? findNode(node.children, predicate) : null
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

function makeCtx({ slots, connection, intervals, timerKey = 'std:timer', deferTimer = false }) {
  const injected = []
  const deferred = []
  const timerCtx = {
    effect(fn) {
      return fn()
    },
    interval(callback, ms) {
      const record = { callback, ms, cleared: 0 }
      intervals.push(record)
      return () => { record.cleared++ }
    },
  }
  return {
    injected,
    activateTimer() {
      for (const start of deferred.splice(0)) start()
    },
    get(name) {
      if (name === 'slots') return slots
      if (name === 'connection') return connection
      return undefined
    },
    inject(keys, callback) {
      injected.push(...keys)
      if (!keys.includes(timerKey)) return { dispose() {} }
      if (deferTimer) deferred.push(() => callback(timerCtx))
      else callback(timerCtx)
      return { dispose() {} }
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
  assert(registration !== null && registration.id === 'dsh-ollama-usage', 'client bundle 通过 __ModuleLoader__.load 注册'); assert(typeof registration.factory === 'function', 'client factory 可用')

  const mod = registration.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require: ${specifier}`)
  })
  assert(Array.isArray(mod.inject) && mod.inject.join(',') === 'slots,connection', 'Cordis inject 声明 slots/connection,定时器经子 fiber 注入')

  const slots = makeSlots()
  const intervals = []
  const connection = makeConnection(snapshotOk)
  const rootCtx = makeCtx({ slots, connection, intervals })
  mod.apply(rootCtx)
  assert(rootCtx.injected.join(',') === 'std:timer,timer', '客户端同时等待 std:timer 与旧宿主 timer 服务键')

  assert(slots.injected.join(',') === 'tool.view.cordis,plugins.bundle.config,sidebar.footer.action', 'slots.inject 覆盖三个槽位')
  const registered = Object.fromEntries(slots.registered.map((entry) => [entry.options.name, entry]))
  assert(registered['tool.view.cordis'].options.key === 'self', 'tool.view.cordis 以 key=self 注册'); assert(registered['plugins.bundle.config'].options.key === 'dsh-ollama-usage', 'plugins.bundle.config 以包名为 key'); assert(registered['sidebar.footer.action'].options.id === 'olusa-bars' && registered['sidebar.footer.action'].options.order === -10, 'sidebar.footer.action 注册 id/order')

  const summary = render(registered['plugins.bundle.config'].component, { view: 'summary' })
  assert(summary.tree === null, 'plugins.bundle.config summary 视图不渲染面板')

  const panelElement = render(registered['plugins.bundle.config'].component, { view: 'page' }).tree
  assert(typeof panelElement.type === 'function', '插件详情页包装组件渲染 OllamaUsagePanel')
  const panelStore = { states: [], effects: [] }
  const panel = render(panelElement.type, panelElement.props, panelStore)
  assert(textOf(panel.tree).includes('⚡ Ollama 用量') && /dsh-ollama-usage · v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.(?:0|[1-9]\d*))?/.test(textOf(panel.tree)), '详情页面板渲染标题与合法版本号'); assert(panel.effects.length === 1, '详情页面板注册首次 snapshot effect')
  const cleanupPanel = panel.effects[0]()
  await flush()
  assert(connection.calls.length === 1 && connection.calls[0].channel === '/ollama-usage' && connection.calls[0].endpoint === 'snapshot', '详情面板 effect 真实执行 connection.rpc.call snapshot'); assert(JSON.stringify(connection.calls[0].payload) === '{}', '详情面板 snapshot payload 为对象'); assert(intervals.length === 1 && intervals[0].ms === 60000, '详情面板定时刷新 60s')
  const panelLoaded = render(panelElement.type, panelElement.props, panelStore)
  const panelLoadedText = textOf(panelLoaded.tree)
  assert(panelLoadedText.includes('会话用量（每 5 小时）') && panelLoadedText.includes('已用 42.5%'), '详情面板 effect 结果渲染用量进度'); assert(panelLoadedText.includes('✓ 已持久化到本地'), '详情面板渲染持久化状态')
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
  assert(textOf(barsInitial.tree).includes('Ollama 未登录'), '无快照时侧栏显示未登录占位'); assert(barsInitial.effects.length === 1, '侧栏组件注册 snapshot effect')
  const cleanupBars = barsInitial.effects[0]()
  await flush()
  assert(barsConnection.calls.length === 1 && barsConnection.calls[0].channel === '/ollama-usage' && barsConnection.calls[0].endpoint === 'snapshot', '侧栏经 connection.rpc.call 请求 snapshot'); assert(JSON.stringify(barsConnection.calls[0].payload) === '{}', '侧栏 snapshot payload 为对象'); assert(barsIntervals.length === 1 && barsIntervals[0].ms === 60000, '侧栏定时刷新 60s')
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

  const legacySlots = makeSlots()
  const legacyIntervals = []
  const legacyConnection = makeConnection(snapshotOk)
  const legacyCtx = makeCtx({ slots: legacySlots, connection: legacyConnection, intervals: legacyIntervals, timerKey: 'timer' })
  mod.apply(legacyCtx)
  assert(legacyCtx.injected.join(',') === 'std:timer,timer', '旧宿主同样请求双服务键且只激活存在的 timer')
  const legacyWrapper = Object.fromEntries(legacySlots.registered.map((entry) => [entry.options.name, entry]))['sidebar.footer.action'].component
  const legacyStore = { states: [], effects: [] }
  const legacyInitial = render(legacyWrapper({ wide: true }).type, legacyWrapper({ wide: true }).props, legacyStore)
  const cleanupLegacy = legacyInitial.effects[0]()
  await flush()
  assert(legacyIntervals.length === 1 && legacyIntervals[0].ms === 60000, '旧宿主 timer 服务键同样创建 60s 刷新定时器')
  cleanupLegacy()
  assert(legacyIntervals[0].cleared === 1, '旧宿主定时器在组件卸载时清理')

  const deferredSlots = makeSlots()
  const deferredIntervals = []
  const deferredCtx = makeCtx({ slots: deferredSlots, connection: makeConnection(snapshotOk), intervals: deferredIntervals, deferTimer: true })
  mod.apply(deferredCtx)
  const deferredWrapper = Object.fromEntries(deferredSlots.registered.map((entry) => [entry.options.name, entry]))['plugins.bundle.config'].component
  const deferredElement = render(deferredWrapper, { view: 'page' }).tree
  const deferredStore = { states: [], effects: [] }
  const deferredPanel = render(deferredElement.type, deferredElement.props, deferredStore)
  const cleanupDeferred = deferredPanel.effects[0]()
  await flush()
  assert(deferredIntervals.length === 0, 'timer 服务就绪前组件不直接访问未注入服务')
  deferredCtx.activateTimer()
  assert(deferredIntervals.length === 1 && deferredIntervals[0].ms === 60000, 'timer 服务就绪后补建 60s 刷新定时器')
  cleanupDeferred()
  assert(deferredIntervals[0].cleared === 1, '延迟注入的定时器在组件卸载时清理')

  const { Context } = await import('@deepseek-ai/cordis')
  const { default: TimerService } = await import('@deepseek-ai/cordis-plugin-timer')
  const realTimers = new Set()
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  let failingIntervalMs = null
  globalThis.setInterval = (callback, ms, ...args) => {
    if (failingIntervalMs === ms) throw new Error('deliberate interval creation failure')
    const timer = originalSetInterval(callback, ms, ...args)
    realTimers.add({ timer, ms })
    return timer
  }
  globalThis.clearInterval = (timer) => {
    for (const item of realTimers) if (item.timer === timer) realTimers.delete(item)
    return originalClearInterval(timer)
  }
  try {
    const lifecycleSlots = makeSlots()
    const lifecycleConnection = makeConnection(snapshotOk)
    const ctx = new Context()
    const timerFiber = ctx.plugin(TimerService)
    await timerFiber
    ctx.provide('slots', lifecycleSlots)
    ctx.provide('connection', lifecycleConnection)
    const fiber = ctx.plugin(mod)
    await fiber
    await flush()
    const lifecycleRegistered = Object.fromEntries(lifecycleSlots.registered.map((entry) => [entry.options.name, entry]))
    const lifecycleWrapper = lifecycleRegistered['plugins.bundle.config'].component
    const lifecycleElement = render(lifecycleWrapper, { view: 'page' }).tree
    const lifecycleBarsElement = lifecycleRegistered['sidebar.footer.action'].component({ wide: true })
    const lifecycleBars = render(lifecycleBarsElement.type, lifecycleBarsElement.props, { states: [], effects: [] })
    const cleanupBarsLifecycle = lifecycleBars.effects[0]()
    const lifecyclePanel = render(lifecycleElement.type, lifecycleElement.props, { states: [], effects: [] })
    const cleanupLifecycle = lifecyclePanel.effects[0]()
    await flush()
    assert(realTimers.size === 2 && [...realTimers].every((item) => item.ms === 60000), '真实 Cordis + TimerService 下侧栏与面板各创建 60s 刷新定时器')
    await timerFiber.restart()
    await flush()
    assert(realTimers.size === 2 && [...realTimers].every((item) => item.ms === 60000), 'TimerService 热重启后仍挂载的侧栏与面板恢复 60s 定时器')
    cleanupLifecycle()
    cleanupLifecycle()
    assert(realTimers.size === 1, '面板卸载幂等清理只移除自身定时器')
    failingIntervalMs = 60000
    const failingPanel = render(lifecycleElement.type, lifecycleElement.props, { states: [], effects: [] })
    let failingCleanup = null
    let escaped = null
    try { failingCleanup = failingPanel.effects[0]() } catch (e) { escaped = e }
    assert(escaped === null && typeof failingCleanup === 'function', '定时器创建抛错不逃逸挂载 effect')
    failingCleanup()
    failingCleanup()
    failingIntervalMs = null
    assert(realTimers.size === 1, '失败挂载的清理回调幂等且不影响侧栏定时器')
    const recoveredPanel = render(lifecycleElement.type, lifecycleElement.props, { states: [], effects: [] })
    const cleanupRecovered = recoveredPanel.effects[0]()
    await flush()
    assert(realTimers.size === 2, '定时器异常恢复后重新挂载面板创建定时器')
    cleanupRecovered()
    assert(realTimers.size === 1, '恢复后的面板卸载清理定时器')
    cleanupBarsLifecycle()
    cleanupBarsLifecycle()
    assert(realTimers.size === 0, '侧栏卸载幂等清理定时器')
    const beforeUnloadPanel = render(lifecycleElement.type, lifecycleElement.props, { states: [], effects: [] })
    beforeUnloadPanel.effects[0]()
    await flush()
    assert(realTimers.size === 1, '插件卸载前挂载面板创建定时器')
    await fiber.dispose()
    assert(realTimers.size === 0, '客户端插件卸载后无遗留定时器')
    await ctx.fiber.dispose()
  } finally {
    failingIntervalMs = null
    for (const item of realTimers) originalClearInterval(item.timer)
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
  }

  const originalIntersectionObserver = vmSandbox.IntersectionObserver
  const observers = []
  vmSandbox.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; this.observed = null; this.disconnected = false; observers.push(this) }
    observe(element) { this.observed = element }
    disconnect() { this.disconnected = true }
  }
  try {
    const visibleIntervals = []
    const visibleConnection = makeConnection(snapshotOk)
    const visibleSlots = makeSlots()
    mod.apply(makeCtx({ slots: visibleSlots, connection: visibleConnection, intervals: visibleIntervals }))
    const visibleWrapper = Object.fromEntries(visibleSlots.registered.map((entry) => [entry.options.name, entry]))['plugins.bundle.config'].component
    const visibleElement = render(visibleWrapper, { view: 'page' }).tree
    const visiblePanel = render(visibleElement.type, visibleElement.props, { states: [], effects: [] })
    const fakeElement = { visible: true, checkVisibility() { return this.visible }, getClientRects() { return this.visible ? [{}] : [] } }
    visiblePanel.tree.props.ref(fakeElement)
    const cleanupVisible = visiblePanel.effects[0]()
    await flush()
    assert(visibleIntervals.length === 1 && visibleConnection.calls.length === 1, '可见面板创建 60s 轮询并刷新快照'); assert(observers.length === 1 && observers[0].observed === fakeElement, '面板订阅可见性观察')
    fakeElement.visible = false
    observers[0].callback([{ isIntersecting: false }])
    assert(visibleIntervals[0].cleared === 1, '面板隐藏后暂停并清理自身轮询'); assert(visibleConnection.calls.length === 1, '隐藏期间不发起快照请求')
    fakeElement.visible = true
    observers[0].callback([{ isIntersecting: true }])
    await flush()
    assert(visibleIntervals.length === 2 && visibleIntervals[1].ms === 60000, '面板重新显示后恢复 60s 轮询'); assert(visibleConnection.calls.length === 2, '面板重新显示后立即刷新快照')
    cleanupVisible()
    assert(visibleIntervals[1].cleared === 1 && observers[0].disconnected, '面板卸载清理定时器并断开可见性观察')
  } finally {
    if (originalIntersectionObserver === undefined) delete vmSandbox.IntersectionObserver
    else vmSandbox.IntersectionObserver = originalIntersectionObserver
  }

  {
    const staleSlots = makeSlots(); let response = snapshotOk
    const staleConnection = makeConnection(() => response())
    mod.apply(makeCtx({ slots: staleSlots, connection: staleConnection, intervals: [] }))
    const staleWrapper = Object.fromEntries(staleSlots.registered.map((entry) => [entry.options.name, entry]))['plugins.bundle.config'].component
    const staleElement = render(staleWrapper, { view: 'page' }).tree
    const staleStore = { states: [], effects: [] }
    const stalePanel = render(staleElement.type, staleElement.props, staleStore); const cleanupStale = stalePanel.effects[0]()
    await flush()
    let staleLoaded = render(staleElement.type, staleElement.props, staleStore)
    const clickButton = (tree, label) => findNode(tree, (node) => node.type === 'button' && textOf(node).includes(label)).props.onClick()
    assert(textOf(staleLoaded.tree).includes('已用 42.5%'), 'stale 前置加载快照')
    response = () => Promise.resolve({ ok: false, error: { code: 'stale', message: '过期', details: { stale: true, retryable: false, latest: { tokenPersisted: true, persisted: true, updatedAt: snapshotValue.updatedAt, history: [], usage: { ...snapshotValue.usage, sessionPercent: 61 } } } } })
    clickButton(staleLoaded.tree, '刷新'); await flush()
    staleLoaded = render(staleElement.type, staleElement.props, staleStore)
    assert(textOf(staleLoaded.tree).includes('已用 61%') && !textOf(staleLoaded.tree).includes('过期'), '#18 stale 静默应用 latest 且不闪红')
    response = () => Promise.resolve({ ok: false, error: { code: 'stale', message: 'stale-no-latest', details: { stale: true, retryable: false, latest: null } } })
    clickButton(staleLoaded.tree, '刷新'); await flush()
    staleLoaded = render(staleElement.type, staleElement.props, staleStore)
    assert(textOf(staleLoaded.tree).includes('已用 61%') && !textOf(staleLoaded.tree).includes('stale-no-latest'), '#18 stale 无 latest 保持当前视图不闪红')
    let resolveForget
    response = () => new Promise((resolve) => { resolveForget = resolve })
    clickButton(staleLoaded.tree, '清除已存 Key'); await flush()
    const busyForget = findNode(render(staleElement.type, staleElement.props, staleStore).tree, (node) => node.type === 'button' && textOf(node).includes('清除已存 Key'))
    assert(busyForget.props.disabled === true && staleConnection.calls.filter((call) => call.endpoint === 'forget').length === 1, '#18 doForget 执行期间 busy 禁用按钮防双击')
    resolveForget({ ok: true, value: null }); await flush()
    const loggedOut = render(staleElement.type, staleElement.props, staleStore)
    assert(textOf(loggedOut.tree).includes('尚未登录 Ollama 账号') && findNode(loggedOut.tree, (node) => node.type === 'button' && textOf(node).includes('刷新')).props.disabled === false, '#18 doForget 完成后恢复 busy 并回到登录视图')
    cleanupStale()
  }
  {
    const keepSlots = makeSlots(); let mode = 'empty'
    const keepConnection = makeConnection(() => Promise.resolve(mode === 'empty' ? { ok: false, error: { code: 'no-data', message: '无数据', details: {} } } : { ok: true, value: { ...snapshotValue, tokenPersisted: false } }))
    const keepIntervals = []
    mod.apply(makeCtx({ slots: keepSlots, connection: keepConnection, intervals: keepIntervals }))
    const keepWrapper = Object.fromEntries(keepSlots.registered.map((entry) => [entry.options.name, entry]))['plugins.bundle.config'].component
    const keepElement = render(keepWrapper, { view: 'page' }).tree
    const keepStore = { states: [], effects: [] }
    const keepPanel = render(keepElement.type, keepElement.props, keepStore); const cleanupKeep = keepPanel.effects[0]()
    await flush()
    assert(textOf(render(keepElement.type, keepElement.props, keepStore).tree).includes('尚未登录 Ollama 账号'), '#18 snapshot 空数据进入 login')
    mode = 'usage'; keepIntervals[0].callback(); await flush()
    const kept = render(keepElement.type, keepElement.props, keepStore)
    assert(textOf(kept.tree).includes('尚未登录 Ollama 账号') && !textOf(kept.tree).includes('已用 42.5%'), '#18 tokenPersisted=false 时 snapshot 轮询保持 login 视图')
    cleanupKeep()
  }

  await flush()
  assert(unhandled.length === 0, '异常 RPC 路径没有未处理的 Promise 拒绝'); assert(fetchGuard.calls.length === 0 && fetchGuard.unexpected.length === 0, '客户端契约测试无网络请求')
  console.log('\nALL CLIENT CONTRACT TESTS PASSED')
} finally {
  process.off('unhandledRejection', onUnhandled)
  fetchGuard.restore()
  sandbox.cleanup()
}
