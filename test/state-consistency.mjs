/**
 * Scout A §4 状态矩阵 #1–#16、#18(RPC)、#19：单进程真实路由 + 跨进程子进程共享 DSH_HOME。
 * #11 实例交接在 test/refresh-lifecycle.mjs；#17 路由重叠在 refresh-lifecycle 与 cordis-lifecycle。
 */
import { Readable } from 'node:stream'
import { spawn, spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestSandbox } from './sandbox.mjs'
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) } console.log('ok:', msg) }
const sandbox = createTestSandbox('state-consistency'); const usageDir = sandbox.assertInside(join(sandbox.dshHome, 'storages', 'ollama-usage'))
mkdirSync(usageDir, { recursive: true })
const usageFile = join(usageDir, 'usage.json'); const seqFile = join(usageDir, 'op-seq.json')
const lockFile = `${usageFile}.lock`; const readDisk = () => JSON.parse(readFileSync(usageFile, 'utf8'))
const readRaw = () => readFileSync(usageFile, 'utf8'); const readSeq = () => JSON.parse(readFileSync(seqFile, 'utf8')).nextOpSeq
const resetState = () => { for (const path of [usageFile, seqFile, lockFile]) rmSync(path, { recursive: true, force: true }) }
const plans = []; const requests = []
const balance = (p) => new Response(JSON.stringify({ included: { session: { remaining_percent: p.remaining ?? 50 }, weekly: { remaining_percent: 50 } } }), { status: p.status ?? 200 })
globalThis.fetch = (_url, init) => {
  const plan = plans.shift()
  if (plan === undefined) throw new Error('unexpected fetch')
  plan.signal = init.signal
  requests.push({ plan, signal: init.signal })
  if (plan.error) return Promise.reject(new Error(plan.error))
  return plan.kind === 'deferred' ? plan.promise : Promise.resolve(balance(plan))
}
const immediate = (remaining = 50, status = 200) => ({ remaining, status }); const deferred = () => { let resolve; const promise = new Promise((res) => { resolve = res }); return { kind: 'deferred', promise, finish: (p = {}) => resolve(balance(p)) } }
const waitForPlan = async (plan) => {
  for (let i = 0; i < 200 && !requests.some((x) => x.plan === plan); i++) await new Promise((r) => setTimeout(r, 5))
  assert(requests.some((x) => x.plan === plan), '请求已发起')
}
const flush = () => new Promise((r) => setTimeout(r, 25)); const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
let rpcSeq = 0
async function rpcWith(handler, method, payload = {}) {
  const req = new Readable()
  req.push(JSON.stringify({ type: 'client-request', rpcId: `s${++rpcSeq}`, method, payload })); req.push(null)
  req.method = 'POST'; req.url = `/ollama-usage/${method}`; req.headers = { host: 'localhost', 'content-type': 'application/json' }
  const res = { statusCode: 0, headers: {}, body: null, setHeader(k, v) { this.headers[k] = v }, end(data) { this.body = data } }
  await handler(req, res)
  return { status: res.statusCode, body: JSON.parse(res.body) }
}
let plugin = null; const pluginUrl = new URL('../lib/index.js', import.meta.url).href
const storeUrl = new URL('../lib/state-store.js', import.meta.url).href
function makeInstance() {
  const disposers = []; const timers = []
  let handler = null; const ctx = {
    fiber: { state: 2 },
    webServer: { register(route) { handler = route.handler; return () => { handler = null } } }, get() {},
    effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
    inject(keys, cb) { if (keys.some((k) => k === 'std:timer' || k === 'timer')) cb(ctx); return { dispose() {} } },
    interval(cb) { timers.push(cb); return () => {} },
  }
  plugin.apply(ctx)
  return { timers, call: async (method, payload) => (await rpcWith(handler, method, payload)).body.result, rpc: (method, payload) => rpcWith(handler, method, payload), dispose() { for (const dispose of disposers.splice(0).reverse()) dispose() } }
}
const incrementCode = `import { beginOp, commitState } from ${JSON.stringify(storeUrl)}\nfor (let i = 0; i < Number(process.env.COUNT); i++) {\n  await beginOp()\n  const out = await commitState(() => true, (disk) => ({ write: { ...disk, credRev: disk.credRev + 1 }, value: true }))\n  if (out.stale || !out.value) throw new Error('unexpected outcome')\n}\n`
const writerCode = `import { commitState } from ${JSON.stringify(storeUrl)}\nfor (let i = 0; i < 60; i++) await commitState(() => true, (disk) => ({ write: { ...disk, usage: { sessionPercent: i % 90, weeklyPercent: (i * 3) % 90, models: [] }, updatedAt: new Date().toISOString() } }))\n`
function runAsyncNode(code, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...envExtra }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (d) => { stdout += d }); child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject); child.on('exit', (status, signal) => resolve({ status, signal, stdout, stderr }))
  })
}
const childCode = `
import { Readable } from 'node:stream'
import plugin from ${JSON.stringify(pluginUrl)}
const plans = JSON.parse(process.env.CHILD_PLANS); const balance = (p) => new Response(JSON.stringify({ included: { session: { remaining_percent: p.remaining ?? 50 }, weekly: { remaining_percent: 50 } } }), { status: p.status ?? 200 })
globalThis.fetch = async () => { const p = plans.shift(); if (!p) throw new Error('unexpected child fetch'); return balance(p) }; let handler = null; const disposers = []
const ctx = { fiber: { state: 2 }, webServer: { register(r) { handler = r.handler; return () => {} } }, get() {}, effect(fn) { const d = fn(); disposers.push(d); return d }, inject(keys, cb) { if (keys.includes('std:timer')) cb(ctx); return { dispose() {} } }, interval() { return () => {} } }
plugin.apply(ctx); let seq = 0
async function call(method, payload) {
  const req = new Readable(); req.push(JSON.stringify({ type: 'client-request', rpcId: 'c' + (++seq), method, payload: payload ?? {} })); req.push(null); req.method = 'POST'; req.url = '/ollama-usage/' + method; req.headers = { host: 'localhost', 'content-type': 'application/json' }
  let body = null; await handler(req, { setHeader() {}, end(d) { body = d } }); return JSON.parse(body).result
}
await new Promise((r) => setTimeout(r, 20)); const out = []; for (const step of JSON.parse(process.env.CHILD_STEPS)) out.push(await call(step.method, step.payload)); console.log('RESULT=' + JSON.stringify(out)); for (const d of disposers.reverse()) d()
`
function runChild(childPlans, steps) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], { env: { ...process.env, CHILD_PLANS: JSON.stringify(childPlans), CHILD_STEPS: JSON.stringify(steps) }, encoding: 'utf8', timeout: 20000 })
  if (res.status !== 0) throw new Error(`child failed: ${res.stderr}${res.stdout}`)
  return JSON.parse(res.stdout.split('\n').find((line) => line.startsWith('RESULT=')).slice(7))
}
const freshDisk = () => writeFileSync(usageFile, JSON.stringify({ token: null, credRev: 0, lastExplicitSeq: 0, lastRefreshSeq: 0, updatedAt: null, usage: null, history: [], schemaVersion: 2 }))
try {
  plugin = (await import('../lib/index.js')).default
  const stateStore = await import('../lib/state-store.js'); let inst = makeInstance()
  const seed = async (token, percent = 10) => {
    plans.push(immediate(100 - percent))
    const res = await inst.call('check', { token }); assert(res.ok === true && readDisk().token === token, `seed ${token}`)
  }
  // #1 上游契约基线
  resetState()
  let r = await inst.rpc('check', {})
  assert(r.status === 200 && r.body.result.error?.code === 'no-token' && isObj(r.body.result.error.details), '#1 check no-token/details')
  r = await inst.rpc('snapshot', {}); assert(r.body.result.error?.code === 'no-data' && isObj(r.body.result.error.details) && (await inst.call('auth-state')).value.localTokenPresent === false, '#1 snapshot no-data/details + auth-state false')
  const ollamaDir = sandbox.assertInside(join(sandbox.home, '.ollama')); mkdirSync(ollamaDir, { recursive: true })
  const authFile = sandbox.assertInside(join(ollamaDir, 'auth.json')); writeFileSync(authFile, JSON.stringify({ token: 'local-token' }))
  plans.push(immediate(90)); r = await inst.call('check', {})
  assert(r.ok === true && r.value.persisted === true && readDisk().token === 'local-token' && readDisk().history.length === 1, '#1 本地 auth token 保存 token+usage+history')
  unlinkSync(authFile)
  r = await inst.call('snapshot', {}); assert(r.ok === true && r.value.tokenPersisted === true && r.value.persisted === true && r.value.usage.sessionPercent === 10 && (await inst.call('auth-state')).value.localTokenPresent === true, '#1 snapshot/auth-state 语义')
  const beforeNet = readRaw()
  plans.push({ error: 'ENOTFOUND' }); r = await inst.call('check', {})
  assert(r.error.code === 'network' && readRaw() === beforeNet, '#1 网络错误不改写 JSON')
  r = await inst.call('forget', {}); assert(r.ok === true && r.value === null && readDisk().token === null && readDisk().usage.sessionPercent === 10 && readDisk().history.length === 1, '#1 forget 保留 usage/history')
  // #2 无效候选 401/403 保留已存凭证且字节不变
  resetState(); await seed('A')
  const rawA = readRaw()
  for (const status of [401, 403]) {
    plans.push(immediate(10, status)); r = await inst.call('check', { token: `invalid-${status}` })
    assert(r.error?.code === 'unauthorized' && isObj(r.error.details) && readRaw() === rawA && readDisk().token === 'A', `#2 无效候选 ${status} unauthorized 且保留 A`)
  }
  // #3 迟到候选 200 不覆盖已保存 C
  resetState(); await seed('A')
  const lateB = deferred(); plans.push(lateB)
  const pB = inst.call('check', { token: 'B' })
  await waitForPlan(lateB)
  plans.push(immediate(65)); r = await inst.call('check', { token: 'C' })
  const rawC = readRaw()
  assert(r.ok === true && readDisk().token === 'C' && readDisk().usage.sessionPercent === 35, '#3 C 先保存')
  lateB.finish(immediate(21))
  r = await pB
  const latest = r.error?.details?.latest
  assert(r.error?.code === 'stale' && r.error.details.stale === true && r.error.details.retryable === false && isObj(latest) && latest.usage.sessionPercent === 35 && latest.tokenPersisted === true && !('token' in latest) && !JSON.stringify(latest).includes('"C"'), '#3 迟到 B stale 信封含最新快照且不含 token'); assert(readRaw() === rawC, '#3 迟到 B 不改写磁盘字节')
  // #4 forget 后迟到候选 200 不复活
  resetState(); await seed('A')
  const revive = deferred(); plans.push(revive)
  const pRevive = inst.call('check', { token: 'B' })
  await waitForPlan(revive)
  await inst.call('forget', {})
  const rawForgot = readRaw()
  revive.finish(immediate(21))
  r = await pRevive; assert(r.error?.code === 'stale' && readRaw() === rawForgot && readDisk().token === null && readDisk().usage.sessionPercent === 10 && (await inst.call('auth-state')).value.localTokenPresent === false, '#4 迟到候选不复活已 forget 凭证')
  // #5 forget 后重存同值 B，旧候选 200/401/403 全 stale
  for (const status of [200, 401, 403]) {
    resetState(); await seed('A')
    const oldB = deferred(); plans.push(oldB)
    const pOld = inst.call('check', { token: 'B' })
    await waitForPlan(oldB)
    await inst.call('forget', {})
    plans.push(immediate(89)); r = await inst.call('check', { token: 'B' })
    assert(r.ok === true && readDisk().token === 'B' && readDisk().usage.sessionPercent === 11, `#5 重存 B (${status})`)
    const rawResaved = readRaw()
    oldB.finish(immediate(21, status))
    r = await pOld; assert(r.error?.code === 'stale' && readRaw() === rawResaved && readDisk().token === 'B', `#5 旧候选 B ${status} stale 且新 B 不变`)
  }
  // #6 双候选两种完成顺序
  for (const order of ['A-first', 'B-first']) {
    resetState()
    const pA = deferred(); const pB = deferred(); plans.push(pA)
    const fA = inst.call('check', { token: 'A' })
    await waitForPlan(pA)
    plans.push(pB)
    const fB = inst.call('check', { token: 'B' })
    await waitForPlan(pB)
    if (order === 'A-first') {
      pA.finish(immediate(90))
      assert((await fA).ok === true && readDisk().token === 'A', '#6 先 A 完成保存 A')
      pB.finish(immediate(80))
      r = await fB; assert(r.ok === true && readDisk().token === 'B' && readDisk().credRev === 2 && readDisk().history.map((h) => h.sessionPercent).join(',') === '10,20', '#6 A 先 B 后 B 覆盖且历史两条')
    } else {
      pB.finish(immediate(80))
      assert((await fB).ok === true && readDisk().token === 'B', '#6 先 B 完成保存 B')
      const rawB = readRaw()
      pA.finish(immediate(90))
      r = await fA; assert(r.error?.code === 'stale' && readRaw() === rawB && readDisk().token === 'B' && readDisk().history.length === 1, '#6 B 先 A 后 A stale')
    }
  }
  // #7 候选在途 + 后台周期刷新去重 [10,32,62]；显式手动刷新使旧候选 stale
  resetState(); await seed('A', 10)
  const candB = deferred(); plans.push(candB)
  const pCandB = inst.call('check', { token: 'B' })
  await waitForPlan(candB)
  const bg = deferred(); plans.push(bg)
  inst.timers[0]()
  inst.timers[0]()
  await waitForPlan(bg)
  assert(requests.filter((x) => x.plan === bg).length === 1, '#7 周期回调两次去重为一个请求')
  bg.finish(immediate(68))
  await flush()
  assert(readDisk().token === 'A' && readDisk().usage.sessionPercent === 32 && candB.signal.aborted === false, '#7 后台刷新先写入 32% 且不取消候选')
  candB.finish(immediate(38))
  r = await pCandB; assert(r.ok === true && readDisk().token === 'B' && readDisk().usage.sessionPercent === 62 && readDisk().history.map((h) => h.sessionPercent).join(',') === '10,32,62', '#7 候选后写入 62% 且历史 [10,32,62]')
  const candC = deferred(); plans.push(candC)
  const pCandC = inst.call('check', { token: 'C' })
  await waitForPlan(candC)
  plans.push(immediate(50)); r = await inst.call('check', {})
  const rawManual = readRaw()
  candC.finish(immediate(21))
  const lateC = await pCandC
  assert(r.ok === true && readDisk().token === 'B' && lateC.error?.code === 'stale' && readRaw() === rawManual, '#7 显式手动刷新先提交使旧候选 stale')
  // #8 固定 Date.now 同毫秒序号不撞号
  resetState()
  const realNow = Date.now
  Date.now = () => 1700000000000
  try {
    for (const status of [200, 401, 403]) {
      resetState(); await seed('A')
      const oldRefresh = deferred(); plans.push(oldRefresh)
      const pOld = inst.call('check', {})
      await waitForPlan(oldRefresh)
      plans.push(immediate(76)); r = await inst.call('check', {})
      const rawNewer = readRaw(); const seqBefore = readSeq()
      oldRefresh.finish(immediate(10, status))
      const late = await pOld
      assert(r.ok === true && late.error?.code === 'stale' && readRaw() === rawNewer && readDisk().token === 'A' && readDisk().usage.sessionPercent === 24 && readSeq() >= seqBefore, `#8 同毫秒旧 ${status} 迟到 stale 且 opSeq 不撞号`)
    }
  } finally {
    Date.now = realNow
  }
  // #9 跨进程共享 DSH_HOME：forget / 保存 C / 先清后存 A，旧刷新 200/401/403 全 stale
  const ops = [
    { name: 'forget', plans: [immediate(90), immediate(90)], steps: [{ method: 'forget', payload: {} }], token: null },
    { name: 'saveC', plans: [immediate(90), immediate(65)], steps: [{ method: 'check', payload: { token: 'C' } }], token: 'C' },
    { name: 'clearThenA', plans: [immediate(90), immediate(10, 401), immediate(89)], steps: [{ method: 'check', payload: {} }, { method: 'check', payload: { token: 'A' } }], token: 'A' },
  ]
  for (const op of ops) {
    for (const status of [200, 401, 403]) {
      resetState(); await seed('A')
      const stale = deferred(); plans.push(stale)
      const pStale = inst.call('check', {})
      await waitForPlan(stale)
      const results = runChild(op.plans.slice(), op.steps); const rawChild = readRaw()
      assert(results.every((item) => item && item.ok !== undefined) && readDisk().token === op.token, `#9 子进程 ${op.name}/${status} 完成`)
      stale.finish(immediate(21, status))
      r = await pStale; assert(r.error?.code === 'stale' && readRaw() === rawChild && readDisk().token === op.token && (await inst.call('auth-state')).value.localTokenPresent === (op.token !== null), `#9 跨进程 ${op.name} 后旧刷新 ${status} stale 且字节不变`)
    }
  }
  // #10 同值候选 401/403：无新操作清 token；有更新显式操作则 stale
  for (const status of [401, 403]) {
    resetState(); await seed('A')
    const clear = deferred(); plans.push(clear)
    const pClear = inst.call('check', { token: 'A' })
    await waitForPlan(clear)
    clear.finish(immediate(10, status))
    r = await pClear; assert(r.error?.code === 'unauthorized' && readDisk().token === null && readDisk().credRev === 2, `#10 同值候选 ${status} 清 token`)
    resetState(); await seed('A')
    const old = deferred(); plans.push(old)
    const pOld = inst.call('check', { token: 'A' })
    await waitForPlan(old)
    await inst.call('forget', {})
    const rawAfter = readRaw()
    old.finish(immediate(10, status))
    r = await pOld; assert(r.error?.code === 'stale' && readRaw() === rawAfter && readDisk().token === null, `#10 新显式操作后同值候选 ${status} stale`)
  }
  // #12 排队旧实例 forget 在新实例保存 C 且 dispose 后不执行；commitState 锁内先查 alive
  resetState()
  const newInst = makeInstance()
  await seed('A')
  writeFileSync(lockFile, `${process.pid}\n`, { mode: 0o600 })
  plans.push(immediate(65))
  const pNewC = newInst.call('check', { token: 'C' }); const pOldForget = inst.call('forget', {})
  await new Promise((resolve) => setTimeout(resolve, 30))
  inst.dispose()
  rmSync(lockFile, { force: true })
  const [rNewC, rOldForget] = await Promise.all([pNewC, pOldForget])
  assert(rNewC.ok === true && readDisk().token === 'C' && readDisk().usage.sessionPercent === 35 && rOldForget.error?.code === 'stale' && readDisk().token === 'C', '#12 已 dispose 旧 forget stale 且新实例 C 保留')
  const rawC12 = readRaw(); const deadCommit = await stateStore.commitState(() => false, () => { throw new Error('decide must not run') })
  assert(deadCommit.stale === true && readRaw() === rawC12, '#12 commitState 锁内首查 instanceAlive')
  newInst.dispose()
  resetState()
  inst = makeInstance()
  // #13 锁正常互斥与快路径
  for (const [procs, each, expected] of [[2, 60, 120], [4, 40, 160]]) {
    resetState(); freshDisk()
    const results = await Promise.all(Array.from({ length: procs }, () => runAsyncNode(incrementCode, { COUNT: String(each) })))
    assert(results.every((res) => res.status === 0 && res.stderr === '') && readDisk().credRev === expected && !existsSync(lockFile) && readdirSync(usageDir).every((n) => !n.includes('.tmp')), `#13 ${procs}x${each} 计数精确 ${expected} 无丢失/临时残留`)
  }
  const storeSource = readFileSync(new URL('../lib/state-store.js', import.meta.url), 'utf8')
  assert(storeSource.includes("openSync(lockPath, 'wx'") && storeSource.includes('fs.renameSync(tmp, filename)') && !/mtimeMs/.test(storeSource) && !/\.statSync\(/.test(storeSource), '#13 原子 wx 建锁/rename 且无 mtime 回收')
  // #14 SIGKILL 持锁子进程后并发安全回收
  resetState()
  const holderCode = `
import fs from 'node:fs'
fs.writeFileSync(process.env.LOCK_PATH, process.pid + '\\n', { flag: 'wx', mode: 0o600 })
console.log('READY')
setInterval(() => {}, 1000)
`
  const holder = await new Promise((resolve, reject) => {; const child = spawn(process.execPath, ['--input-type=module', '-e', holderCode], { env: { ...process.env, LOCK_PATH: lockFile }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (data) => { out += data; if (out.includes('READY')) resolve(child) })
    child.on('error', reject)
    child.on('exit', (code) => { if (!out.includes('READY')) reject(new Error(`holder exited early ${code}`)) })
  })
  holder.kill('SIGKILL')
  await new Promise((resolve) => holder.once('exit', resolve))
  assert(existsSync(lockFile), '#14 SIGKILL 后残留死锁记录')
  const reclaimStart = Date.now(); const reclaim = await Promise.all(Array.from({ length: 4 }, () => runAsyncNode(incrementCode, { COUNT: '10' })))
  const reclaimMs = Date.now() - reclaimStart
  assert(reclaim.every((res) => res.status === 0 && res.stderr === '' && !/ENOENT/.test(res.stderr)) && readDisk().credRev === 40 && reclaimMs < 3000 && !existsSync(lockFile), `#14 4x10 并发安全接管计数 40 无 ENOENT (${reclaimMs}ms)`)
  // #15 锁超时 HTTP 200 busy 信封；空/不完整锁不盲删；释放后重试只变更一次
  resetState(); await seed('A')
  writeFileSync(lockFile, `${process.pid}\n`, { mode: 0o600 })
  process.env.DSH_OLLAMA_USAGE_LOCK_WAIT_MS = '80'
  let busy = await inst.rpc('forget', {})
  assert(busy.status === 200 && busy.body.result.error?.code === 'busy' && busy.body.result.error.details.retryable === true && busy.body.result.error.details.retryAfterMs === 200 && readDisk().token === 'A' && existsSync(lockFile), '#15 持锁超时 HTTP 200 busy 且不删活锁')
  rmSync(lockFile, { force: true })
  writeFileSync(lockFile, '', { mode: 0o600 })
  busy = await inst.rpc('forget', {}); assert(busy.status === 200 && busy.body.result.error?.code === 'busy' && existsSync(lockFile), '#15 空/不完整锁记录 busy 且不盲删')
  rmSync(lockFile, { force: true })
  delete process.env.DSH_OLLAMA_USAGE_LOCK_WAIT_MS
  r = await inst.call('forget', {}); assert(r.ok === true && readDisk().token === null && readDisk().credRev === 2 && (await inst.call('auth-state')).value.localTokenPresent === false, '#15 释放锁后重试成功且状态只变更一次')
  // #16 写盘失败 persist-failed（四类均不谎报成功、旧 JSON 不变、重试成功）
  const originalRename = fs.renameSync; let failArmed = false
  fs.renameSync = (from, to) => {
    if (failArmed && to === usageFile) {
      failArmed = false
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' })
    }
    return originalRename.call(fs, from, to)
  }
  try {
    const expectFail = async (action, label) => {
      failArmed = true
      const before = readRaw(); const res = await action(); assert(res.error?.code === 'persist-failed' && res.error.details.retryable === true && readRaw() === before && !readdirSync(usageDir).some((n) => n.includes('.tmp')), `#16 ${label} persist-failed 且旧 JSON 不变/无临时文件`)
    }
    resetState(); await seed('A')
    await expectFail(() => inst.call('forget', {}), 'forget')
    assert((await inst.call('auth-state')).value.localTokenPresent === true && (await inst.call('forget', {})).ok === true && readDisk().token === null, '#16 forget 失败 auth-state 不变且重试成功')
    resetState(); await seed('A')
    plans.push(immediate(10, 401))
    await expectFail(() => inst.call('check', { token: 'A' }), '401 清除')
    plans.push(immediate(10, 401)); r = await inst.call('check', { token: 'A' })
    assert(r.error?.code === 'unauthorized' && readDisk().token === null, '#16 401 清除重试成功')
    resetState(); await seed('A')
    plans.push(immediate(89))
    await expectFail(() => inst.call('check', { token: 'B' }), '候选 200 保存')
    plans.push(immediate(89)); r = await inst.call('check', { token: 'B' })
    assert(r.ok === true && readDisk().token === 'B', '#16 候选保存重试成功')
    resetState(); await seed('A')
    plans.push(immediate(80))
    await expectFail(() => inst.call('check', {}), '刷新 200 保存')
    plans.push(immediate(80)); r = await inst.call('check', {})
    assert(r.ok === true && readDisk().usage.sessionPercent === 20 && readDisk().token === 'A', '#16 刷新保存重试成功')
  } finally {
    fs.renameSync = originalRename
  }
  // #19 并发写期间 snapshot/auth-state 读取原子性
  resetState(); await seed('A')
  const writer = runAsyncNode(writerCode)
  for (let i = 0; i < 60; i++) {
    const snap = await inst.rpc('snapshot', {}); const auth = await inst.rpc('auth-state', {})
    assert(snap.status === 200 && snap.body.result.ok === true && typeof snap.body.result.value.usage.sessionPercent === 'number' && auth.status === 200 && auth.body.result.ok === true, '#19 并发写期间 snapshot/auth-state 完整可解析')
  }
  const writerResult = await writer
  assert(writerResult.status === 0 && writerResult.stderr === '', '#19 并发写子进程正常完成')
  // #19 旧格式/旧锁目录/权限/迁移
  const originalDshHome = process.env.DSH_HOME
  try {
    const permHome = sandbox.assertInside(join(sandbox.root, 'perm-home')); process.env.DSH_HOME = permHome; await stateStore.beginOp()
    const permDir = join(permHome, 'storages', 'ollama-usage')
    if (process.platform !== 'win32') assert((statSync(permDir).mode & 0o777) === 0o700 && (statSync(join(permDir, 'op-seq.json')).mode & 0o777) === 0o600, '#19 新建目录 0700 / 文件 0600')
    const legacyHome = sandbox.assertInside(join(sandbox.root, 'legacy-home')); process.env.DSH_HOME = legacyHome; const legacyInst = makeInstance(); const legacyDir = join(legacyHome, 'storages', 'ollama-usage')
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    const legacyFile = join(legacyDir, 'usage.json'); const legacyRaw = JSON.stringify({ token: 'legacy', updatedAt: '2026-08-20T10:00:00.000Z', usage: { sessionPercent: 5, weeklyPercent: 6 }, history: [{ at: '2026-08-20T09:00:00.000Z', sessionPercent: 5, weeklyPercent: 6 }], lastAppliedSeq: 9876543210123, issuedSeq: 9876543210124 })
    writeFileSync(legacyFile, legacyRaw, { mode: 0o600 })
    r = await legacyInst.call('snapshot', {}); assert(r.ok === true && r.value.usage.sessionPercent === 5 && r.value.tokenPersisted === true && readFileSync(legacyFile, 'utf8') === legacyRaw && !existsSync(join(legacyDir, 'op-seq.json')) && (await legacyInst.call('auth-state')).value.localTokenPresent === true, '#19 旧格式 snapshot/auth-state 保留且纯读不写盘')
    r = await legacyInst.call('forget', {})
    const upgraded = JSON.parse(readFileSync(legacyFile, 'utf8'))
    assert(r.ok === true && upgraded.token === null && upgraded.schemaVersion === 2 && upgraded.credRev === 1 && upgraded.lastExplicitSeq === 1 && upgraded.lastRefreshSeq === 1 && upgraded.usage.sessionPercent === 5 && upgraded.history.length === 1 && upgraded.updatedAt === '2026-08-20T10:00:00.000Z', '#19 旧格式首次提交升级且忽略旧 Date.now 水印并保留 usage/history/updatedAt')
    if (process.platform !== 'win32') assert((statSync(legacyFile).mode & 0o777) === 0o600 && (statSync(join(legacyDir, 'op-seq.json')).mode & 0o777) === 0o600, '#19 写入文件 0600')
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid; const legacyLock = join(legacyDir, 'usage.json.lock')
    mkdirSync(legacyLock, { recursive: true })
    writeFileSync(join(legacyLock, 'owner'), `${deadPid}-legacy`)
    r = await legacyInst.call('forget', {}); assert(r.ok === true && !existsSync(legacyLock) && JSON.parse(readFileSync(legacyFile, 'utf8')).token === null, '#19 旧目录锁死 PID 经 claim 安全清理')
    mkdirSync(legacyLock, { recursive: true })
    writeFileSync(join(legacyLock, 'owner'), `${process.pid}-live`)
    process.env.DSH_OLLAMA_USAGE_LOCK_WAIT_MS = '80'
    busy = await legacyInst.rpc('forget', {}); assert(busy.status === 200 && busy.body.result.error?.code === 'busy' && busy.body.result.error.details.retryable === true && existsSync(legacyLock), '#19 活旧目录锁 busy HTTP 200 且不删除')
    delete process.env.DSH_OLLAMA_USAGE_LOCK_WAIT_MS
    legacyInst.dispose()
  } finally {
    process.env.DSH_HOME = originalDshHome
  }
  console.log('\nALL STATE CONSISTENCY TESTS PASSED')
} finally {
  sandbox.cleanup()
}
