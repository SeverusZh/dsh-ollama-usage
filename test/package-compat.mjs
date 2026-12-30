import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { createTestSandbox } from './sandbox.mjs'
import { stampClientVersion } from '../scripts/stamp-client-version.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const strictVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const sandbox = createTestSandbox('package-compat')
try {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert(typeof manifest.version === 'string' && strictVersion.test(manifest.version) && semver.valid(manifest.version) !== null, 'package.json 版本是严格合法 SemVer')
  assert(lock.version === manifest.version, 'package-lock 顶层版本与 package.json 一致')
  assert(lock.packages?.['']?.version === manifest.version, 'package-lock 根包版本与 package.json 一致')
  assert(manifest.engines.node === '>=20', 'engines.node 保持 >=20')
  const range = manifest.engines.dsh
  assert(range === '>=0.1.7-rc.1', 'engines.dsh 保持原宽下界 >=0.1.7-rc.1')
  assert(semver.satisfies('0.4.0-rc.2', range, { includePrerelease: true }), 'engines.dsh 按 includePrerelease 规则接受 0.4.0-rc.2')
  assert(semver.satisfies('0.3.0-rc.4', range, { includePrerelease: true }), 'engines.dsh 接受 0.3.0-rc.4 基线')
  assert(semver.satisfies('0.1.7-rc.1', range, { includePrerelease: true }), 'engines.dsh 接受 0.1.7-rc.1 原下界')
  assert(!semver.satisfies('0.1.6-alpha.2', range, { includePrerelease: true }), 'engines.dsh 拒绝低于 0.1.7-rc.1 的宿主')
  assert(manifest.dshhub.compatibility.dsh === range, 'dshhub.compatibility.dsh 与 engines.dsh 一致')
  assert(lock.packages?.['']?.engines?.dsh === range, 'package-lock 根包 engines.dsh 与 package.json 一致')
  const peerRange = manifest.peerDependencies['@deepseek-ai/dsh-home-paths']
  assert(typeof peerRange === 'string' && peerRange.length > 0, '声明 dsh-home-paths peer 范围')
  assert(lock.packages?.['']?.peerDependencies?.['@deepseek-ai/dsh-home-paths'] === peerRange, 'package-lock 根包 peer 范围与 package.json 一致')
  const declared = Object.entries(manifest.dsh.compatibility.dshReleases)
    .filter(([, status]) => status === 'compatible')
    .map(([version]) => version)
  assert(declared.includes('0.4.0-rc.2'), 'dsh.compatibility 声明 0.4.0-rc.2 兼容')
  assert(declared.includes('0.3.0-rc.4') && declared.includes('0.1.7-rc.1'), 'dsh.compatibility 保留旧基线')
  for (const version of declared) {
    assert(semver.satisfies(version, range, { includePrerelease: true }), `engines.dsh 接受声明兼容版本 ${version}`)
    assert(semver.satisfies(version, peerRange), `npm 默认 peer 规则接受声明兼容版本 ${version}`)
  }
  assert(stampClientVersion("'dsh-ollama-usage · v0.0.0'", '0.1.18').includes("'dsh-ollama-usage · v0.1.18'"), '升到 0.1.18 时客户端版本戳随清单版本生成')
  const root = fileURLToPath(new URL('..', import.meta.url))
  execFileSync('npm', ['pack', '--pack-destination', sandbox.assertInside(sandbox.root), '--json'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, npm_config_cache: sandbox.assertInside(join(sandbox.root, 'npm-cache')), npm_config_userconfig: sandbox.assertInside(join(sandbox.home, '.npmrc')), npm_config_update_notifier: 'false' },
  })
  const packedClient = execFileSync('tar', ['-xOzf', join(sandbox.root, `dsh-ollama-usage-${manifest.version}.tgz`), 'package/lib/client.js'], { encoding: 'utf8' })
  assert(packedClient.includes(`'dsh-ollama-usage · v${manifest.version}'`), '实际打包的客户端版本与 package.json 版本一致')
  console.log('\nALL PACKAGE COMPATIBILITY TESTS PASSED')
} finally {
  sandbox.cleanup()
}
