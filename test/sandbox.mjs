import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'DSH_HOME', 'DSH_AGENTS_HOME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'TMPDIR', 'TEMP', 'TMP',
]

/**
 * 在任何被测模块加载前创建本轮独占的 HOME/DSH_HOME 等环境,退出时只清理本轮目录。
 * @param {string} label - 仅含字母数字连字符的用途标签。
 */
export function createTestSandbox(label) {
  if (!/^[a-z0-9-]+$/i.test(label)) throw new Error(`invalid sandbox label: ${label}`)
  const tmpBase = realpathSync(tmpdir())
  const created = mkdtempSync(join(tmpBase, `dsh-ollama-usage-${label}-`))
  const root = realpathSync(created)
  const rootPrefix = root.endsWith(sep) ? root : root + sep
  if (!rootPrefix.startsWith(tmpBase + sep)) throw new Error(`sandbox root escaped tmpdir: ${root}`)

  const dirs = {
    home: join(root, 'home'),
    dshHome: join(root, 'dsh-home'),
    agentsHome: join(root, 'agents-home'),
    xdgConfig: join(root, 'xdg-config'),
    xdgData: join(root, 'xdg-data'),
    xdgCache: join(root, 'xdg-cache'),
    xdgState: join(root, 'xdg-state'),
    tmp: join(root, 'tmp'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })

  const values = {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    DSH_HOME: dirs.dshHome,
    DSH_AGENTS_HOME: dirs.agentsHome,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_DATA_HOME: dirs.xdgData,
    XDG_CACHE_HOME: dirs.xdgCache,
    XDG_STATE_HOME: dirs.xdgState,
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
  }
  const previous = {}
  for (const key of ENV_KEYS) {
    previous[key] = process.env[key]
    process.env[key] = values[key]
  }
  for (const key of ENV_KEYS) {
    if (process.env[key] !== values[key]) throw new Error(`failed to bind ${key}`)
    const absolute = resolve(process.env[key])
    if (absolute !== root && !absolute.startsWith(rootPrefix)) throw new Error(`${key} escaped sandbox: ${absolute}`)
  }

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try {
      if (rootPrefix.startsWith(tmpBase + sep)) rmSync(root, { recursive: true, force: true })
    } finally {
      for (const key of ENV_KEYS) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  }
  process.on('exit', cleanup)
  return {
    root,
    ...dirs,
    previousEnv: previous,
    cleanup,
    assertInside(path) {
      const absolute = resolve(path)
      if (absolute !== root && !absolute.startsWith(rootPrefix)) throw new Error(`path escaped sandbox: ${absolute}`)
      return absolute
    },
  }
}

/**
 * 在模块加载与挂载前替换 globalThis.fetch:只返回排队响应,未预期请求被拒绝并记录。
 */
export function installFetchGuard() {
  const original = globalThis.fetch
  const calls = []
  const queued = []
  const unexpected = []

  const guard = async (input, init = {}) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input && typeof input.url === 'string' ? input.url : String(input)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = init.headers
    let auth
    if (headers instanceof Headers) auth = headers.get('authorization') ?? undefined
    else if (Array.isArray(headers)) auth = headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1]
    else if (headers !== null && typeof headers === 'object') auth = headers.Authorization ?? headers.authorization
    calls.push({ url, method, auth })
    const next = queued.shift()
    if (next === undefined) {
      unexpected.push({ url, method })
      throw new Error(`unexpected fetch blocked by test guard: ${method} ${url}`)
    }
    if (next.throw !== undefined) throw new Error(next.throw)
    return new Response(next.body ?? '', { status: next.status ?? 200, headers: next.headers })
  }
  globalThis.fetch = guard
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    if (globalThis.fetch === guard) globalThis.fetch = original
  }
  process.on('exit', restore)
  return {
    calls,
    unexpected,
    queue(status, body = '', headers) {
      queued.push({ status, body, headers })
    },
    queueError(message) {
      queued.push({ throw: message })
    },
    pending() {
      return queued.length
    },
    restore,
  }
}
