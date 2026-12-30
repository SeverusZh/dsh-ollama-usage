/**
 * dsh-ollama-usage 跨进程状态持久化与锁。
 * usage.json 保存 {token, credRev, lastExplicitSeq, lastRefreshSeq, updatedAt, usage, history[], schemaVersion}；
 * op-seq.json 保存已发出的最大 opSeq。网络请求前在锁内预留唯一序号，提交时在锁内重读并按双水印判据原子写盘。
 * 锁为同目录 <file>.lock 的 wx 文件（内容 `${pid}\n`），仅当 PID 明确 ESRCH 时经 claim 安全接管，不按 mtime 删活锁；
 * 宿主 @deepseek-ai/dsh-atomic-write 可用时优先使用其 withFileLock/writeFileAtomic。
 * PID 探活仅适用于同主机、同 PID namespace 的本地 $DSH_HOME，不支持跨主机共享卷。
 */
import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
const LOCK_WAIT_DEFAULT_MS = 4000
const RETRY_INITIAL_MS = 25
const RETRY_MAX_MS = 200
export class LockBusyError extends Error {
  constructor(lockPath, cause) {
    super('状态文件被占用，请稍后重试')
    Object.assign(this, { name: 'LockBusyError', code: 'busy', lockPath, cause })
  }
}
export class PersistError extends Error {
  constructor(message, cause) {
    super(message)
    Object.assign(this, { name: 'PersistError', code: 'persist-failed', cause })
  }
}
export function stateDir() { return join(resolveDshHome(), 'storages', 'ollama-usage') }
export function filePath() { return join(stateDir(), 'usage.json') }
export function seqPath() { return join(stateDir(), 'op-seq.json') }
const toSeq = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0 }
/** 规范化旧格式；忽略旧 Date.now 级 lastAppliedSeq/issuedSeq，不继承到新水印。 */
export function normalizeState(raw) {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    token: typeof rec.token === 'string' && rec.token !== '' ? rec.token : null,
    credRev: toSeq(rec.credRev), lastExplicitSeq: toSeq(rec.lastExplicitSeq), lastRefreshSeq: toSeq(rec.lastRefreshSeq),
    updatedAt: rec.updatedAt ?? null, usage: rec.usage ?? null,
    history: Array.isArray(rec.history) ? rec.history.slice() : [], schemaVersion: 2,
  }
}
function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}
export function readState() { return normalizeState(readJson(filePath())) }
/** stale 回包携带的最新快照摘要（不含 token 明文），无 usage 时为 null。 */
export function snapshotSummary(state) {
  const disk = state === undefined ? readState() : state
  if (!disk || !disk.usage) return null
  return { tokenPersisted: disk.token !== null, persisted: true, updatedAt: disk.updatedAt, history: disk.history.slice(-5), usage: disk.usage }
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  try { fs.chmodSync(dir, 0o700) } catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EINVAL', 'EROFS', 'ENOSYS'].includes(error.code)) throw error
  }
}
let atomicModulePromise = null
const loadAtomicModule = () => (atomicModulePromise ??= import('@deepseek-ai/dsh-atomic-write').catch(() => null))
async function writeAtomic(filename, content, mode) {
  ensureDir(dirname(filename))
  const mod = await loadAtomicModule()
  if (mod && typeof mod.writeFileAtomic === 'function') {
    await mod.writeFileAtomic(filename, content, { mode, dirMode: 0o700 })
    return
  }
  const tmp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', mode)
    fs.writeFileSync(fd, content)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmp, filename)
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}
const readText = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return undefined } }
const readLockFile = (lockPath) => readText(lockPath)
const readLegacyOwner = (lockPath) => readText(join(lockPath, 'owner'))
function parseHolderPid(record, legacyDir) {
  if (typeof record !== 'string') return null
  const trimmed = record.trim()
  if (legacyDir) { const match = /^(\d+)(?:-|$)/.exec(trimmed); return match ? Number(match[1]) : null }
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  if (!trimmed.startsWith('{')) return null
  try { const parsed = JSON.parse(trimmed); return parsed && Number.isInteger(parsed.pid) ? parsed.pid : null } catch { return null }
}
/** 仅当持有进程已退出（ESRCH）才可接管；活进程、记录不完整或本进程一律不删。 */
function holderExited(record, legacyDir) {
  const pid = parseHolderPid(record, legacyDir)
  if (pid === null || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false
  try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' }
}
function takeoverDeadLock(lockPath) {
  let stat
  try { stat = fs.lstatSync(lockPath) } catch { return false }
  const isDir = stat.isDirectory()
  if (!isDir && !stat.isFile()) return false
  const record = isDir ? readLegacyOwner(lockPath) : readLockFile(lockPath)
  if (record === undefined || !holderExited(record, isDir)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    const fd = fs.openSync(claim, 'wx', 0o600)
    try { fs.writeFileSync(fd, `${process.pid}\n`) } finally { fs.closeSync(fd) }
  } catch (error) {
    if (error.code === 'EEXIST' || error.code === 'EPERM') return false
    throw error
  }
  try {
    const againStat = fs.lstatSync(lockPath)
    const again = isDir ? (againStat.isDirectory() ? readLegacyOwner(lockPath) : undefined) : (againStat.isFile() ? readLockFile(lockPath) : undefined)
    if (again !== record || !holderExited(record, isDir)) return false
    if (isDir) fs.rmSync(lockPath, { recursive: true, force: true }); else fs.unlinkSync(lockPath)
    return true
  } catch { return false } finally { try { fs.unlinkSync(claim) } catch {} }
}
function isContention(error, lockPath) {
  if (error.code === 'EEXIST' || error.code === 'EISDIR') return true
  if (error.code !== 'EPERM') return false
  try { fs.lstatSync(lockPath); return true } catch { return false }
}
function lockWaitMs() {
  const n = Number(process.env.DSH_OLLAMA_USAGE_LOCK_WAIT_MS)
  return Number.isFinite(n) && n > 0 ? n : LOCK_WAIT_DEFAULT_MS
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(signal.reason ?? new Error('aborted')); return }
    const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject((signal && signal.reason) ?? new Error('aborted')) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}
async function acquireFallbackLock(lockPath, options = {}) {
  const deadline = Date.now() + (options.waitMs ?? lockWaitMs())
  const record = `${process.pid}\n`
  let delay = RETRY_INITIAL_MS
  for (;;) {
    if (options.signal && options.signal.aborted) throw options.signal.reason ?? new Error('aborted')
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try { fs.writeFileSync(fd, record) } catch (error) { try { fs.unlinkSync(lockPath) } catch {}; throw error } finally { fs.closeSync(fd) }
      break
    } catch (error) {
      if (!isContention(error, lockPath)) throw error
      if (takeoverDeadLock(lockPath)) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new LockBusyError(lockPath)
      await sleep(Math.min(delay, remaining), options.signal)
      delay = Math.min(delay * 2, RETRY_MAX_MS)
    }
  }
  return () => { try { if (readLockFile(lockPath) === record) fs.unlinkSync(lockPath) } catch {} }
}
/** 官方 withFileLock 不识别旧版目录锁；仅在确认旧目录 owner PID 已退出时先经 claim 清理。 */
function clearLegacyDirLock(lockPath) {
  try { if (!fs.lstatSync(lockPath).isDirectory()) return } catch { return }
  takeoverDeadLock(lockPath)
}
async function withCrossProcessLock(usagePath, operation) {
  ensureDir(dirname(usagePath))
  const lockPath = `${usagePath}.lock`
  const mod = await loadAtomicModule()
  if (mod && typeof mod.withFileLock === 'function') {
    clearLegacyDirLock(lockPath)
    try { return await mod.withFileLock(usagePath, operation, { waitMs: lockWaitMs() }) } catch (error) {
      if (error && (error.code === 'FILE_LOCK_TIMEOUT' || error.code === 'busy')) throw new LockBusyError(lockPath, error)
      throw error
    }
  }
  const release = await acquireFallbackLock(lockPath)
  try { return await operation() } finally { release() }
}
const queues = new Map()
function enqueue(key, task) {
  const previous = queues.get(key) ?? Promise.resolve()
  const result = previous.then(task)
  const tail = result.then(() => {}, () => {})
  queues.set(key, tail)
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  return result
}
/** 网络请求前在锁内预留跨进程唯一 opSeq，不持有锁等待网络。 */
export async function beginOp() {
  const usage = filePath()
  const seqFile = seqPath()
  return enqueue(usage, () => withCrossProcessLock(usage, async () => {
    const disk = normalizeState(readJson(usage))
    const seqState = readJson(seqFile)
    const prevNext = seqState ? toSeq(seqState.nextOpSeq) : 0
    const seq = Math.max(prevNext, disk.lastExplicitSeq, disk.lastRefreshSeq) + 1
    try {
      await writeAtomic(seqFile, JSON.stringify({ nextOpSeq: seq }), 0o600)
    } catch (error) {
      throw new PersistError('写入操作序号失败', error)
    }
    return { seq, baseToken: disk.token, baseCredRev: disk.credRev, disk }
  }))
}
/** 唯一状态写盘入口（beginOp 写 op-seq 除外）：锁内先查 alive，再按 decide 原子提交。 */
export async function commitState(alive, decide) {
  const usage = filePath()
  return enqueue(usage, () => withCrossProcessLock(usage, async () => {
    if (typeof alive === 'function' && !alive()) return { stale: true }
    const disk = normalizeState(readJson(usage))
    const decision = decide(disk)
    if (!decision || decision.stale) return { stale: true }
    if (decision.write !== undefined) {
      try {
        await writeAtomic(usage, JSON.stringify(decision.write), 0o600)
      } catch (error) {
        throw new PersistError('写入状态文件失败', error)
      }
    }
    return decision
  }))
}
