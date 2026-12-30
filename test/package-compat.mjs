import { readFileSync } from 'node:fs'
import semver from 'semver'
import { createTestSandbox } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const sandbox = createTestSandbox('package-compat')
try {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert(manifest.version === '0.1.18-beta.1', 'package.json 版本为 0.1.18-beta.1')
  assert(manifest.engines.node === '>=20', 'engines.node 保持 >=20')
  const range = manifest.engines.dsh
  assert(typeof range === 'string' && range.length > 0, '声明 engines.dsh')
  assert(semver.satisfies('0.4.0-rc.2', range, { includePrerelease: true }), 'engines.dsh 按 includePrerelease 规则接受 0.4.0-rc.2')
  assert(semver.satisfies('0.3.0-rc.4', range, { includePrerelease: true }), 'engines.dsh 接受已实测下界 0.3.0-rc.4')
  assert(!semver.satisfies('0.2.3-alpha.3', range, { includePrerelease: true }), 'engines.dsh 拒绝低于实测下界的 0.2.3-alpha.3')
  assert(manifest.dsh.compatibility.dshReleases['0.4.0-rc.2'] === 'compatible', 'dsh.compatibility 声明 0.4.0-rc.2 兼容')
  assert(manifest.dsh.compatibility.dshReleases['0.3.0-rc.4'] === 'compatible', 'dsh.compatibility 保留 0.3.0-rc.4 基线')
  assert(manifest.dshhub.compatibility.dsh === range, 'dshhub.compatibility.dsh 与 engines.dsh 一致')
  assert(manifest.peerDependencies['@deepseek-ai/dsh-home-paths'] === range, 'dsh-home-paths peer 范围与 engines.dsh 一致')
  console.log('\nALL PACKAGE COMPATIBILITY TESTS PASSED')
} finally {
  sandbox.cleanup()
}
