/**
 * dsh-ollama-usage RPC-envelope probe against the REAL alpha.4 Connection
 * envelope validator.
 *
 * Run: node test/rpc-envelope-alpha4.mjs
 */
import { Readable } from 'node:stream'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestSandbox, installFetchGuard } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) {
    console.error('FAIL:', msg)
    throw new Error(`FAIL: ${msg}`)
  }
  console.log('ok:', msg)
}

function parseConnectionResponse(value) {
  if (!isRecord(value) || value.type !== 'server-response' || typeof value.rpcId !== 'string') {
    throw new TypeError('connection: invalid server-response envelope')
  }
  const result = value.result
  if (!isRecord(result)) throw new TypeError('connection: invalid server-response result')
  if (result.ok === true) {
    return { rpcId: value.rpcId, result: { ok: true, value: result.value } }
  }
  if (result.ok !== false || !isRecord(result.error)) {
    throw new TypeError('connection: invalid server-response result')
  }
  const error = result.error
  if (typeof error.code !== 'string' || typeof error.message !== 'string' || !isRecord(error.details)) {
    throw new TypeError('connection: invalid server-response failure')
  }
  return {
    rpcId: value.rpcId,
    result: { ok: false, error: { code: error.code, message: error.message, details: error.details } },
  }
}
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const sandbox = createTestSandbox('rpc-envelope')
const fetchGuard = installFetchGuard()
try {
  const { default: plugin } = await import('../lib/index.js')
  let capturedHandler = null
  const fakeCtx = {
    fiber: { state: 2 },
    webServer: {
      register(route) {
        capturedHandler = route.handler
        return () => {}
      },
    },
    get(name) {
      if (name === 'webServer') return this.webServer
      return undefined
    },
    effect(fn) {
      return fn()
    },
    inject(keys, callback) {
      if (keys.includes('std:timer') || keys.includes('timer')) callback(this)
      return { dispose() {} }
    },
    interval() {
      return () => {}
    },
  }
  plugin.apply(fakeCtx)
  assert(capturedHandler !== null, '已捕获路由 handler')

  function fakeReq(body, url, host = 'localhost', method = 'POST', contentType = 'application/json') {
    const req = new Readable()
    req.push(body === undefined ? '' : JSON.stringify(body))
    req.push(null)
    req.method = method
    req.url = url
    req.headers = { 'content-type': contentType, host }
    return req
  }
  function fakeRes() {
    const res = { statusCode: 0, headers: {}, end() {} }
    res.setHeader = (k, v) => { res.headers[k] = v }
    res.end = (data) => { res.body = data }
    return res
  }
  let rpcSeq = 0
  async function call(endpoint, payload) {
    const res = fakeRes()
    const envelope = { type: 'client-request', rpcId: `t${++rpcSeq}`, method: endpoint, payload: payload === undefined ? {} : payload }
    await capturedHandler(fakeReq(envelope, `/ollama-usage/${endpoint}`), res)
    return JSON.parse(res.body)
  }

  const tmp = sandbox.dshHome
  const storageDir = sandbox.assertInside(join(tmp, 'storages', 'ollama-usage'))
  mkdirSync(storageDir, { recursive: true })

  let r = await call('check', {})
  assert(r.type === 'server-response', 'check: envelope type server-response')
  assert(r.result.ok === false, 'check: no-token is a failure result')
  let parsed
  let threw = null
  try { parsed = parseConnectionResponse(r) } catch (e) { threw = e }
  assert(threw === null, `check no-token: alpha.4 validator accepts the failure envelope${threw ? ` (${threw.message})` : ''}`)
  assert(parsed.result.ok === false && parsed.result.error.code === 'no-token', 'check no-token: error.code surfaces to the client')
  assert(fetchGuard.calls.length === 0, 'no-token 不发起网络请求')

  r = await call('snapshot', {})
  threw = null
  try { parsed = parseConnectionResponse(r) } catch (e) { threw = e }
  assert(threw === null, `snapshot no-data: alpha.4 validator accepts the failure envelope${threw ? ` (${threw.message})` : ''}`)
  assert(parsed.result.ok === false && parsed.result.error.code === 'no-data', 'snapshot no-data: error.code surfaces to the client')

  writeFileSync(join(storageDir, 'usage.json'), JSON.stringify({
    token: 'ollama-test-key',
    updatedAt: '2026-08-20T12:00:00.000Z',
    usage: { sessionPercent: 0.3, weeklyPercent: 21.3, models: [] },
    history: [],
  }))
  r = await call('snapshot', {})
  threw = null
  try { parsed = parseConnectionResponse(r) } catch (e) { threw = e }
  assert(threw === null, `snapshot success: alpha.4 validator accepts the envelope${threw ? ` (${threw.message})` : ''}`)
  assert(parsed.result.ok === true && parsed.result.value.usage.weeklyPercent === 21.3, 'snapshot success: value surfaces to the client')

  r = await call('forget', {})
  threw = null
  try { parsed = parseConnectionResponse(r) } catch (e) { threw = e }
  assert(threw === null, `forget: alpha.4 validator accepts the envelope${threw ? ` (${threw.message})` : ''}`)
  assert(parsed.result.ok === true, 'forget: ok surfaces to the client')

  r = await call('auth-state', {})
  threw = null
  try { parsed = parseConnectionResponse(r) } catch (e) { threw = e }
  assert(threw === null, `auth-state: alpha.4 validator accepts the envelope${threw ? ` (${threw.message})` : ''}`)
  assert(parsed.result.ok === true && parsed.result.value.localTokenPresent === false, 'auth-state: value surfaces to the client (token cleared by forget)')

  assert(fetchGuard.unexpected.length === 0 && fetchGuard.calls.length === 0, '无未预期网络请求')
  console.log('\nALL ALPHA.4 RPC ENVELOPE PROBES PASSED')
} finally {
  fetchGuard.restore()
  sandbox.cleanup()
}
