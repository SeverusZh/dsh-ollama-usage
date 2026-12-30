import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { createTestSandbox } from './sandbox.mjs'
const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}
const markerOf = (source) => {
  const match = /'dsh-ollama-usage · v([^']+)'/.exec(source)
  return match === null ? null : match[1]
}
const strictVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const root = fileURLToPath(new URL('..', import.meta.url))
const sandbox = createTestSandbox('package-compat')
const scratch = mkdtempSync(join(sandbox.tmp, 'pack-'))
const packEnv = {
  ...process.env,
  npm_config_cache: sandbox.assertInside(join(sandbox.root, 'npm-cache')),
  npm_config_userconfig: sandbox.assertInside(join(sandbox.home, '.npmrc')),
  npm_config_update_notifier: 'false',
}
const packSync = (cwd, dest, extra = []) => {
  const parsed = JSON.parse(execFileSync('npm', ['pack', '--json', ...extra, '--pack-destination', dest], { cwd, encoding: 'utf8', env: packEnv }))
  return Object.values(parsed)[0]
}
const packAsync = (cwd, dest) => new Promise((resolve, reject) => {
  const child = spawn('npm', ['pack', '--json', '--pack-destination', dest], { cwd, env: packEnv })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', (code) => (code === 0 ? resolve(Object.values(JSON.parse(stdout))[0]) : reject(new Error('npm pack failed: ' + stderr))))
})
const tarClient = (tgz) => execFileSync('tar', ['-xOzf', tgz, 'package/lib/client.js'], { encoding: 'utf8' })
const copyWorkspace = (dir) => {
  mkdirSync(dir, { recursive: true })
  cpSync(join(root, 'lib'), join(dir, 'lib'), { recursive: true })
  for (const name of ['package.json', 'package-lock.json', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE']) {
    copyFileSync(join(root, name), join(dir, name))
  }
}
try {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const clientPath = join(root, 'lib', 'client.js')
  const clientSource = readFileSync(clientPath, 'utf8')
  assert(typeof manifest.version === 'string' && strictVersion.test(manifest.version) && semver.valid(manifest.version) !== null, 'package.json 版本是严格合法 SemVer'); assert(lock.version === manifest.version && lock.packages?.['']?.version === manifest.version, 'package-lock 顶层与根包版本一致'); assert(manifest.engines.node === '>=20' && manifest.engines.dsh === '>=0.1.7-rc.1', 'engines.node/dsh 保持原下界')
  const range = manifest.engines.dsh
  assert(['0.4.0-rc.2', '0.3.0-rc.4', '0.1.7-rc.1'].every((v) => semver.satisfies(v, range, { includePrerelease: true })) && !semver.satisfies('0.1.6-alpha.2', range, { includePrerelease: true }), 'engines.dsh 按 includePrerelease 接受新宿主与旧基线、拒绝低版本'); assert(manifest.dshhub.compatibility.dsh === range && lock.packages?.['']?.engines?.dsh === range, 'dshhub/package-lock 的 dsh 范围与 engines 一致')
  const peerRange = manifest.peerDependencies['@deepseek-ai/dsh-home-paths']
  assert(typeof peerRange === 'string' && lock.packages?.['']?.peerDependencies?.['@deepseek-ai/dsh-home-paths'] === peerRange, 'peer 范围已声明且与 lock 一致')
  const declared = Object.entries(manifest.dsh.compatibility.dshReleases).filter(([, status]) => status === 'compatible').map(([v]) => v)
  assert(declared.includes('0.4.0-rc.2') && declared.includes('0.3.0-rc.4') && declared.includes('0.1.7-rc.1'), 'dsh.compatibility 声明 rc.2 并保留旧基线'); assert(declared.every((v) => semver.satisfies(v, range, { includePrerelease: true }) && semver.satisfies(v, peerRange)), '声明兼容版本同时满足 engines.dsh 与 peer 范围'); assert(!('prepack' in manifest.scripts) && !('postpack' in manifest.scripts), 'package.json 不含 prepack/postpack 钩子'); assert(manifest.scripts['sync-version'] === 'node scripts/sync-client-version.mjs', '提供手动 sync-version 脚本'); assert(markerOf(clientSource) === manifest.version, '提交的 lib/client.js marker 严格等于 manifest.version'); assert(typeof manifest.files === 'object' && manifest.files.length > 0, 'package.json files 白名单存在')
  const destA = sandbox.assertInside(join(scratch, 'dest-hooks'))
  const destB = sandbox.assertInside(join(scratch, 'dest-ignore'))
  mkdirSync(destA)
  mkdirSync(destB)
  const packedA = packSync(root, destA)
  const packedB = packSync(root, destB, ['--ignore-scripts'])
  assert(readFileSync(clientPath, 'utf8') === clientSource, '不带 ignore-scripts 的 npm pack 后源工作区 lib/client.js 逐字节未变'); assert(packedA.name === manifest.name && packedA.version === manifest.version && packedB.version === manifest.version, '两种打包产出相同 manifest 版本')
  const tgzA = join(destA, packedA.filename)
  const tgzB = join(destB, packedB.filename)
  assert(tgzA === tgzB || packedA.filename === packedB.filename, '两种打包 tgz 版本文件名一致'); assert(markerOf(tarClient(tgzA)) === manifest.version && markerOf(tarClient(tgzB)) === manifest.version, '解包后包内 lib/client.js marker 等于 manifest.version')
  // #20 两个前缀相同的副本并行 npm pack 互不污染
  const prefixBase = join(scratch, 'prefix-copy')
  const copyA = sandbox.assertInside(prefixBase + '-a')
  const copyB = sandbox.assertInside(prefixBase + '-b')
  copyWorkspace(copyA)
  copyWorkspace(copyB)
  const sentinel = "'dsh-ollama-usage · v9.9.9-sentinel'"
  const clientBPath = join(copyB, 'lib', 'client.js')
  const clientBSource = readFileSync(clientBPath, 'utf8').replace(/'dsh-ollama-usage · v[^']+'/, sentinel)
  writeFileSync(clientBPath, clientBSource)
  const clientAOriginal = readFileSync(join(copyA, 'lib', 'client.js'))
  const destCopyA = sandbox.assertInside(join(scratch, 'dest-copy-a'))
  const destCopyB = sandbox.assertInside(join(scratch, 'dest-copy-b'))
  mkdirSync(destCopyA)
  mkdirSync(destCopyB)
  const [resultA, resultB] = await Promise.all([packAsync(copyA, destCopyA), packAsync(copyB, destCopyB)])
  assert(readFileSync(join(copyA, 'lib', 'client.js')).equals(clientAOriginal) && readFileSync(clientBPath, 'utf8') === clientBSource, '并行打包后两个副本源文件逐字节保持各自内容'); assert(resultA.version === manifest.version && resultB.version === manifest.version, '并行打包各自 tgz 版本正确'); assert(markerOf(tarClient(join(destCopyA, resultA.filename))) === manifest.version, '副本 A 包内是自己的 marker'); assert(markerOf(tarClient(join(destCopyB, resultB.filename))) === '9.9.9-sentinel', '副本 B 包内是自己的未提交 marker')
  console.log('\nALL PACKAGE COMPATIBILITY TESTS PASSED')
} finally {
  sandbox.cleanup()
}
