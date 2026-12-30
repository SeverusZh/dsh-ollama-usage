import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { createTestSandbox } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const DSH_BIN = process.env.DSH_BIN
const DSH_TGZ = process.env.DSH_TGZ
if (typeof DSH_BIN !== 'string' || typeof DSH_TGZ !== 'string') {
  console.error('usage: DSH_BIN=/path/to/@deepseek-ai/dsh/lib/bin.js DSH_TGZ=/path/to/dsh-ollama-usage.tgz node test/host-smoke.mjs')
  process.exit(1)
}
const sandbox = createTestSandbox('host-smoke')
const dshBin = resolve(DSH_BIN)
const dshTgz = resolve(DSH_TGZ)
const dshVersion = JSON.parse(readFileSync(join(dirname(dshBin), '..', 'package.json'), 'utf8')).version
const env = {
  ...process.env,
  PNPM_HOME: sandbox.assertInside(join(sandbox.root, 'pnpm-home')),
  npm_config_cache: sandbox.assertInside(join(sandbox.root, 'npm-cache')),
  npm_config_userconfig: sandbox.assertInside(join(sandbox.home, '.npmrc')),
  npm_config_update_notifier: 'false',
  NO_COLOR: '1',
}
const pnpmConfig = ['--config.offline=true', '--config.store-dir=' + sandbox.assertInside(join(sandbox.root, 'pnpm-store'))]
const sanitize = (text) => String(text).replace(/(token=)[^\s"'&]+/g, '$1***').replace(/(dsh-auth-[^\s;=]+=)[^\s;]+/g, '$1***')
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function runDsh(args, timeout = 90000) {
  const result = spawnSync(process.execPath, [dshBin, ...args], { env, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error('dsh ' + args.join(' ') + ' failed with exit ' + result.status + '\n' + sanitize(result.stdout) + '\n' + sanitize(result.stderr))
  }
  return result.stdout + result.stderr
}

async function canBind(port) {
  return new Promise((resolvePort) => {
    const server = net.createServer()
    server.once('error', () => resolvePort(false))
    server.once('listening', () => { server.close(() => resolvePort(true)) })
    server.listen(port, '127.0.0.1')
  })
}

async function findFreePort(preferred) {
  if (preferred !== undefined) {
    const port = Number(preferred)
    if (!Number.isInteger(port) || port < 21500 || port > 21579) throw new Error(`invalid DSH_SMOKE_PORT: ${preferred}`)
    if (!await canBind(port)) throw new Error(`requested port ${port} is busy`)
    return port
  }
  for (let port = 21500; port <= 21579; port++) {
    if (await canBind(port)) return port
  }
  throw new Error('no free loopback port in 21500-21579')
}

async function waitPortFree(port, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await canBind(port)) return true
    await sleep(100)
  }
  return false
}

let server = null
let port = null
let serverOutput = ''
let serverErrors = ''
let failure = null
let serverExitLogged = false

function killServer(signal) {
  if (server === null) return
  try {
    if (process.platform !== 'win32' && server.pid !== undefined) process.kill(-server.pid, signal)
    else server.kill(signal)
  } catch (error) {
    if (error.code !== 'ESRCH') server.kill(signal)
  }
}

async function stopServer() {
  if (server === null) return
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit').then(() => true)
    killServer('SIGTERM')
    const graceful = await Promise.race([exited, sleep(5000).then(() => false)])
    if (!graceful) {
      killServer('SIGKILL')
      await Promise.race([once(server, 'exit'), sleep(2000)])
    }
  }
  const stopped = server.exitCode !== null || server.signalCode !== null
  server = null
  if (!stopped) throw new Error('spawned dsh server did not exit')
  if (!serverExitLogged) {
    serverExitLogged = true
    console.log('ok: 子进程已退出')
  }
}

try {
  console.log('target dsh', dshVersion, 'plugin tgz', dshTgz)
  runDsh(['--profile', 'compat', '--from-default-profile', 'web', '--dump-config'])
  const addOutput = runDsh(['plugin', '--profile', 'compat', 'add', dshTgz, ...pnpmConfig], 120000)
  assert(addOutput.includes('dsh-ollama-usage'), 'dsh plugin add 安装最终 tgz')
  const configWithPlugin = runDsh(['--profile', 'compat', '--dump-config'])
  assert(/^- id: ollama-usage$/m.test(configWithPlugin) && /^\s+name: dsh-ollama-usage$/m.test(configWithPlugin), 'profile 组合包含 ollama-usage Loader 行')

  port = await findFreePort(process.env.DSH_SMOKE_PORT)
  server = spawn(process.execPath, [dshBin, '--profile', 'compat', '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  server.stdout.setEncoding('utf8')
  server.stderr.setEncoding('utf8')
  server.stdout.on('data', (chunk) => { serverOutput += chunk })
  server.stderr.on('data', (chunk) => { serverErrors += chunk })

  const deadline = Date.now() + 60000
  let launchUrl
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error('dsh web exited early\n' + sanitize(serverOutput) + '\n' + sanitize(serverErrors))
    }
    const match = serverOutput.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match && serverOutput.includes('[ollama-usage] RPC 路由已注册: /ollama-usage')) {
      launchUrl = match[1]
      break
    }
    await sleep(200)
  }
  assert(launchUrl !== undefined, '宿主进程加载插件并注册 /ollama-usage 路由')
  assert(serverErrors === '' || !/ollama-usage/.test(serverErrors), '宿主启动无插件错误日志')
  const timerPattern = /\[ollama-usage\] 自动刷新定时器已启动: (std:timer|timer)/
  const timerDeadline = Date.now() + 10000
  while (Date.now() < timerDeadline && !timerPattern.test(serverOutput)) await sleep(100)
  const timerMatch = serverOutput.match(timerPattern)
  assert(timerMatch !== null, '宿主 timer 服务注入成功并启动自动刷新定时器')
  if (dshVersion === '0.4.0-rc.2') {
    assert(timerMatch[1] === 'std:timer', 'DSH 0.4.0-rc.2 通过 std:timer 服务键注入定时器')
  }
  if (process.env.DSH_SMOKE_INJECT_FAILURE === 'after-start') {
    throw new Error('injected failure after server start')
  }

  const base = 'http://127.0.0.1:' + port
  const post = (endpoint, body, headers = {}) => fetch(base + '/ollama-usage/' + endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const anonymous = await post('auth-state', { type: 'client-request', rpcId: 'h-anon', method: 'auth-state', payload: {} })
  assert(anonymous.status === 401, '未认证访问 /ollama-usage 返回 401')
  await anonymous.text()

  const exchange = await fetch(launchUrl, { redirect: 'manual' })
  assert(exchange.status === 303, '启动令牌换取浏览器 Cookie 返回 303')
  const setCookies = typeof exchange.headers.getSetCookie === 'function'
    ? exchange.headers.getSetCookie()
    : [exchange.headers.get('set-cookie')].filter(Boolean)
  const cookie = setCookies.map((value) => value.split(';', 1)[0]).join('; ')
  assert(cookie.length > 0, '取得认证 Cookie')

  const authState = await post('auth-state', { type: 'client-request', rpcId: 'h-auth', method: 'auth-state', payload: {} }, { cookie })
  const authStateBody = await authState.json()
  assert(authState.status === 200 && authStateBody.result?.ok === true && authStateBody.result.value?.localTokenPresent === false, '认证后 auth-state 经真实路由返回信封')

  const snapshot = await post('snapshot', { type: 'client-request', rpcId: 'h-snap', method: 'snapshot', payload: {} }, { cookie })
  const snapshotBody = await snapshot.json()
  assert(snapshot.status === 200 && snapshotBody.result?.ok === false && snapshotBody.result.error?.code === 'no-data' && typeof snapshotBody.result.error.details === 'object', '认证后 snapshot 空数据返回 no-data 且带 details')

  const check = await post('check', { type: 'client-request', rpcId: 'h-check', method: 'check', payload: {} }, { cookie })
  const checkBody = await check.json()
  assert(check.status === 200 && checkBody.result?.ok === false && checkBody.result.error?.code === 'no-token', '认证后 check 无凭证返回 no-token 且不访问外网')

  const index = await fetch(base + '/', { headers: { cookie } })
  const indexHtml = await index.text()
  assert(index.status === 200 && indexHtml.includes('"id":"dsh-ollama-usage"') && indexHtml.includes('dsh-ollama-usage/client.js'), '页面启动清单包含插件客户端行')
  const bundleUrl = indexHtml.match(/"url":"(plugins\/\?\?dsh-ollama-usage\/client\.js[^"]*)"/)
  if (bundleUrl !== null) {
    const bundle = await fetch(base + '/' + bundleUrl[1].replace(/&amp;/g, '&'), { headers: { cookie } })
    const bundleBody = await bundle.text()
    assert(bundle.status === 200 && bundleBody.includes('__ModuleLoader__.load') && bundleBody.includes("id: 'dsh-ollama-usage'"), '认证后客户端 bundle 可由宿主路由读取')
  } else {
    assert(false, '启动清单缺少 dsh-ollama-usage 客户端 bundle URL')
  }

  await stopServer()
  runDsh(['plugin', '--profile', 'compat', 'remove', 'dsh-ollama-usage', ...pnpmConfig], 120000)
  const profileDir = join(sandbox.dshHome, 'profiles', 'compat')
  const profilePkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  assert(!profilePkg.dependencies?.['dsh-ollama-usage'], '卸载后 profile 依赖已移除')
  assert(!(profilePkg.dsh?.profile?.bundles ?? []).includes('dsh-ollama-usage'), '卸载后 profile bundle 列表已移除')
  assert(!existsSync(join(profileDir, 'node_modules', 'dsh-ollama-usage')), '卸载后 profile 包文件已清理')
  const configAfterRemove = runDsh(['--profile', 'compat', '--dump-config'])
  assert(!configAfterRemove.includes('dsh-ollama-usage'), '卸载后组合配置不再包含插件行')
} catch (error) {
  failure = error
} finally {
  try {
    await stopServer()
  } catch (error) {
    if (failure === null) failure = error
  }
  if (port !== null) {
    const released = await waitPortFree(port)
    if (released) console.log(`ok: 端口 ${port} 已释放`)
    else {
      const error = new Error(`port ${port} still busy after cleanup`)
      if (failure === null) failure = error
      else console.error('cleanup error:', error.message)
    }
  }
  sandbox.cleanup()
  if (existsSync(sandbox.root)) {
    const error = new Error(`sandbox root still exists: ${sandbox.root}`)
    if (failure === null) failure = error
    else console.error('cleanup error:', error.message)
  } else {
    console.log('ok: 临时目录已清理')
  }
}

if (failure !== null) {
  console.error('FAIL:', sanitize(failure.stack ?? failure.message ?? String(failure)))
  process.exitCode = 1
} else {
  console.log('\nALL REAL HOST SMOKE TESTS PASSED')
}
