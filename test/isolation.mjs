import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

function snapshotTree(root) {
  const entries = {}
  const walk = (path) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name)
      const key = relative(root, full)
      const stat = statSync(full)
      if (stat.isDirectory()) {
        entries[key] = 'dir'
        walk(full)
      } else {
        entries[key] = `file:${readFileSync(full, 'utf8')}`
      }
    }
  }
  if (existsSync(root)) walk(root)
  return JSON.stringify(entries)
}

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const outer = mkdtempSync(join(tmpdir(), 'dsh-ollama-usage-isolation-outer-'))
try {
  const callerHome = join(outer, 'caller-home')
  const callerDsh = join(outer, 'caller-dsh')
  const childTmp = join(outer, 'child-tmp')
  mkdirSync(join(callerHome, '.ollama'), { recursive: true })
  mkdirSync(callerDsh, { recursive: true })
  mkdirSync(childTmp, { recursive: true })
  writeFileSync(join(callerHome, '.ollama', 'auth.json'), JSON.stringify({ token: 'caller-sentinel-token' }))
  writeFileSync(join(callerHome, 'sentinel.txt'), 'caller-home-sentinel')
  writeFileSync(join(callerDsh, 'sentinel.txt'), 'caller-dsh-sentinel')
  const env = {
    ...process.env,
    HOME: callerHome,
    USERPROFILE: callerHome,
    DSH_HOME: callerDsh,
    DSH_AGENTS_HOME: join(callerHome, '.agents'),
    XDG_CONFIG_HOME: join(callerHome, '.config'),
    XDG_DATA_HOME: join(callerHome, '.local', 'share'),
    XDG_CACHE_HOME: join(callerHome, '.cache'),
    XDG_STATE_HOME: join(callerHome, '.local', 'state'),
    TMPDIR: childTmp,
    TEMP: childTmp,
    TMP: childTmp,
    NO_COLOR: '1',
  }
  const homeBefore = snapshotTree(callerHome)
  const dshBefore = snapshotTree(callerDsh)

  const scripts = [
    'bridge-smoke.mjs',
    'balance-parse.mjs',
    'rpc-envelope-alpha4.mjs',
    'client-contract.mjs',
    'cordis-lifecycle.mjs',
    'refresh-lifecycle.mjs',
    'state-consistency.mjs',
    'package-contents.mjs',
    'package-compat.mjs',
    'release-channel.mjs',
  ]
  for (const script of scripts) {
    const result = spawnSync(process.execPath, [join(repoRoot, 'test', script)], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    })
    assert(result.status === 0, `${script} 直接运行通过${result.status === 0 ? '' : `\n${result.stdout}\n${result.stderr}`}`)
    assert(readdirSync(childTmp).length === 0, `${script} 清理本轮沙箱目录`)
    assert(snapshotTree(callerHome) === homeBefore, `${script} 未改动调用者 HOME 哨兵`)
    assert(snapshotTree(callerDsh) === dshBefore, `${script} 未改动调用者 DSH_HOME 哨兵`)
  }

  const sandboxModule = pathToFileURL(join(repoRoot, 'test', 'sandbox.mjs')).href
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `import { createTestSandbox } from ${JSON.stringify(sandboxModule)}; const sandbox = createTestSandbox('crash'); process.stdout.write('SANDBOX=' + sandbox.root + '\\n'); throw new Error('injected failure')`], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  })
  assert(crash.status !== 0, '异常退出保留非零状态')
  const match = crash.stdout.match(/SANDBOX=([^\n]+)/)
  assert(match !== null && !existsSync(match[1].trim()), '异常退出时本轮沙箱目录已清理')
  assert(readdirSync(childTmp).length === 0, '异常退出后父临时目录无残留')
  assert(snapshotTree(callerHome) === homeBefore, '异常退出未改动调用者 HOME 哨兵')
  assert(snapshotTree(callerDsh) === dshBefore, '异常退出未改动调用者 DSH_HOME 哨兵')
  console.log('\nALL ISOLATION TESTS PASSED')
} finally {
  rmSync(outer, { recursive: true, force: true })
}
