import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
  console.log('ok:', msg)
}

const DSH_BIN = process.env.DSH_BIN
const DSH_TGZ = process.env.DSH_TGZ
if (typeof DSH_BIN !== 'string' || typeof DSH_TGZ !== 'string') {
  console.error('usage: DSH_BIN=/path/to/@deepseek-ai/dsh/lib/bin.js DSH_TGZ=/path/to/dsh-ollama-usage.tgz node test/host-smoke.mjs')
  process.exit(1)
}
const dshBin = resolve(DSH_BIN)
const dshTgz = resolve(DSH_TGZ)
const dshVersion = JSON.parse(readFileSync(join(dirname(dshBin), '..', 'package.json'), 'utf8')).version

const root = mkdtempSync(join(tmpdir(), 'dsh-ollama-usage-smoke-'))
const home = join(root, 'home')
const dshHome = join(home, '.dsh')
mkdirSync(home, { recursive: true })
mkdirSync(dshHome, { recursive: true })
const env = {
  ...process.env,
  HOME: home,
  DSH_HOME: dshHome,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local', 'state'),
  PNPM_HOME: join(root, 'pnpm-home'),
  npm_config_cache: join(root, 'npm-cache'),
  NO_COLOR: '1',
}
const pnpmConfig = ['--config.offline=true', '--config.store-dir=' + join(root, 'pnpm-store')]
const sanitize = (text) => String(text).replace(/(token=)[^\s"'&]+/g, '$1***').replace(/(dsh-auth-[^\s;=]+=)[^\s;]+/g, '$1***')

function runDsh(args, timeout = 90000) {
  const result = spawnSync(process.execPath, [dshBin, ...args], { env, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error('dsh ' + args.join(' ') + ' failed with exit ' + result.status + '\n' + sanitize(result.stdout) + '\n' + sanitize(result.stderr))
  }
  return result.stdout + result.stderr
}

async function findFreePort() {
  for (let port = 21500; port <= 21579; port++) {
    const free = await new Promise((resolvePort) => {
      const server = net.createServer()
      server.once('error', () => resolvePort(false))
      server.once('listening', () => { server.close(() => resolvePort(true)) })
      server.listen(port, '127.0.0.1')
    })
    if (free) return port
  }
  throw new Error('no free loopback port in 21500-21579')
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

let server = null
let serverOutput = ''
let serverErrors = ''
try {
  console.log('target dsh', dshVersion, 'plugin tgz', dshTgz)
  runDsh(['--profile', 'compat', '--from-default-profile', 'web', '--dump-config'])
  const addOutput = runDsh(['plugin', '--profile', 'compat', 'add', dshTgz, ...pnpmConfig], 120000)
  assert(addOutput.includes('dsh-ollama-usage'), 'dsh plugin add 安装最终 tgz')
  const configWithPlugin = runDsh(['--profile', 'compat', '--dump-config'])
  assert(/^- id: ollama-usage$/m.test(configWithPlugin) && /^\s+name: dsh-ollama-usage$/m.test(configWithPlugin), 'profile 组合包含 ollama-usage Loader 行')

  const port = await findFreePort()
  server = spawn(process.execPath, [dshBin, '--profile', 'compat', '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', (chunk) => { serverOutput += chunk })
  server.stderr.on('data', (chunk) => { serverErrors += chunk })

  const deadline = Date.now() + 60000
  let launchUrl
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error('dsh web exited early with ' + server.exitCode + '\n' + sanitize(serverOutput) + '\n' + sanitize(serverErrors))
    const match = serverOutput.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match && serverOutput.includes('[ollama-usage] RPC 路由已注册: /ollama-usage')) {
      launchUrl = match[1]
      break
    }
    await sleep(200)
  }
  assert(launchUrl !== undefined, '宿主进程加载插件并注册 /ollama-usage 路由')
  assert(serverErrors === '' || !/ollama-usage/.test(serverErrors), '宿主启动无插件错误日志')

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

  if (server.exitCode === null) {
    server.kill('SIGTERM')
    await Promise.race([once(server, 'exit'), sleep(5000)])
    if (server.exitCode === null) server.kill('SIGKILL')
  }
  server = null

  runDsh(['plugin', '--profile', 'compat', 'remove', 'dsh-ollama-usage', ...pnpmConfig], 120000)
  const profileDir = join(dshHome, 'profiles', 'compat')
  const profilePkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  assert(!profilePkg.dependencies?.['dsh-ollama-usage'], '卸载后 profile 依赖已移除')
  assert(!(profilePkg.dsh?.profile?.bundles ?? []).includes('dsh-ollama-usage'), '卸载后 profile bundle 列表已移除')
  assert(!existsSync(join(profileDir, 'node_modules', 'dsh-ollama-usage')), '卸载后 profile 包文件已清理')
  const configAfterRemove = runDsh(['--profile', 'compat', '--dump-config'])
  assert(!configAfterRemove.includes('dsh-ollama-usage'), '卸载后组合配置不再包含插件行')

  console.log('\nALL REAL HOST SMOKE TESTS PASSED')
} finally {
  if (server !== null && server.exitCode === null) {
    server.kill('SIGKILL')
  }
  if (process.env.KEEP_TMP === '1') console.log('kept temp root', root)
  else rmSync(root, { recursive: true, force: true })
}
