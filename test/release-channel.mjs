import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestSandbox } from './sandbox.mjs'
import { resolveReleaseChannel } from '../scripts/release-channel.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const throws = (fn, pattern, msg) => {
  let error = null
  try { fn() } catch (caught) { error = caught }
  assert(error !== null && pattern.test(String(error.message)), msg)
}

const sandbox = createTestSandbox('release-channel')
const scratch = mkdtempSync(join(sandbox.tmp, 'release-channel-'))
const scriptSource = readFileSync(new URL('../scripts/release-channel.mjs', import.meta.url), 'utf8')
let fixtureSeq = 0

function runFixture(version, tag) {
  const dir = mkdtempSync(join(scratch, `fixture-${++fixtureSeq}-`))
  mkdirSync(join(dir, 'scripts'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'release-fixture', version }))
  writeFileSync(join(dir, 'scripts', 'release-channel.mjs'), scriptSource)
  const output = join(dir, 'github-output.txt')
  const result = spawnSync(process.execPath, [join(dir, 'scripts', 'release-channel.mjs')], {
    cwd: dir,
    env: { ...process.env, GITHUB_REF_NAME: tag, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  })
  return { result, output: existsSync(output) ? readFileSync(output, 'utf8') : '' }
}

try {
  assert(resolveReleaseChannel('0.1.18', 'v0.1.18').npmTag === 'latest', '正式版本映射到 npm latest')
  assert(resolveReleaseChannel('0.1.18', 'v0.1.18').prerelease === false, '正式版本非 GitHub prerelease')
  assert(resolveReleaseChannel('0.1.18-beta.1', 'v0.1.18-beta.1').npmTag === 'beta', 'beta 预发布映射到 npm beta')
  assert(resolveReleaseChannel('0.1.18-beta.1', 'v0.1.18-beta.1').prerelease === true, 'beta 预发布要求 GitHub prerelease')
  assert(resolveReleaseChannel('0.1.18-beta.2', 'v0.1.18-beta.2').npmTag === 'beta', '下一版 beta.2 映射到 npm beta')
  assert(resolveReleaseChannel('0.1.18-beta.2', 'v0.1.18-beta.2').prerelease === true, '下一版 beta.2 要求 GitHub prerelease')
  throws(() => resolveReleaseChannel('0.1.0-rc.0', 'v0.1.0-rc.0'), /strict SemVer/, '其他预发布格式被拒绝')
  throws(() => resolveReleaseChannel('0.1.18-beta', 'v0.1.18-beta'), /strict SemVer/, '缺少序号 beta 格式被拒绝')
  throws(() => resolveReleaseChannel('01.2.3', 'v01.2.3'), /strict SemVer/, 'major 前导零被拒绝')
  throws(() => resolveReleaseChannel('0.01.18', 'v0.01.18'), /strict SemVer/, 'minor 前导零被拒绝')
  throws(() => resolveReleaseChannel('0.1.018', 'v0.1.018'), /strict SemVer/, 'patch 前导零被拒绝')
  throws(() => resolveReleaseChannel('0.1.18-beta.01', 'v0.1.18-beta.01'), /strict SemVer/, 'beta 序号前导零被拒绝')
  throws(() => resolveReleaseChannel('0.1.18-beta.1', 'v0.1.18-beta.2'), /does not match/, 'tag 与 package.json 版本不一致被拒绝')
  throws(() => resolveReleaseChannel('0.1.18', '0.1.18'), /does not match/, '缺少 v 前缀的 tag 被拒绝')

  const formal = runFixture('0.1.18', 'v0.1.18')
  assert(formal.result.status === 0, `正式版 fixture 脚本退出 0${formal.result.status === 0 ? '' : `\n${formal.result.stdout}\n${formal.result.stderr}`}`)
  assert(formal.output.includes('npm_tag=latest') && formal.output.includes('prerelease=false'), '正式版 fixture 写入 latest 通道标记')
  const betaOne = runFixture('0.1.18-beta.1', 'v0.1.18-beta.1')
  assert(betaOne.result.status === 0 && betaOne.output.includes('npm_tag=beta') && betaOne.output.includes('prerelease=true'), 'beta.1 fixture 写入 beta 通道标记')
  const betaTwo = runFixture('0.1.18-beta.2', 'v0.1.18-beta.2')
  assert(betaTwo.result.status === 0 && betaTwo.output.includes('npm_tag=beta') && betaTwo.output.includes('prerelease=true'), 'beta.2 fixture 写入 beta 通道标记')
  for (const [version, tag] of [['0.01.18', 'v0.01.18'], ['0.1.18-beta.01', 'v0.1.18-beta.01']]) {
    const invalid = runFixture(version, tag)
    assert(invalid.result.status !== 0 && invalid.output === '', `非法版本 ${version} 脚本非零退出且不写 GITHUB_OUTPUT`)
  }
  const mismatch = runFixture('0.1.18', 'v0.1.18-beta.1')
  assert(mismatch.result.status !== 0 && mismatch.output === '', 'tag 不一致 fixture 非零退出且不写 GITHUB_OUTPUT')

  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert(/on:\s*\n\s+push:\s*\n\s+tags:\s*\[?'v\*'\]?/.test(workflow), 'release.yml 仍由 v* tag 触发')
  assert(workflow.includes('scripts/release-channel.mjs'), 'release.yml 使用共享通道解析脚本')
  assert(workflow.includes('npm publish ./*.tgz --access public --tag beta'), 'beta 分支显式使用 --tag beta 与 --access public')
  assert(/latest\)\s*npm publish \.\/\*\.tgz --access public\s*;;/.test(workflow), '正式分支发布到默认 latest 且不带 --tag beta')
  assert(workflow.includes('--prerelease'), 'beta 分支创建 GitHub prerelease')
  assert(workflow.includes('gh release view') && workflow.includes('npm view "$NAME@$VERSION"'), '保留 npm 与 GitHub Release 幂等跳过')
  assert(!workflow.includes('Reject prerelease on formal release workflow'), '移除旧的预发布一刀切拒绝步骤')
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert(ci.includes("'0.4.0-rc.2'") && ci.includes("'0.4.0-alpha.1'") && ci.includes("'0.3.0-rc.4'"), 'CI 宿主矩阵包含 rc.2 并保留旧基线')
  console.log('\nALL RELEASE CHANNEL TESTS PASSED')
} finally {
  rmSync(scratch, { recursive: true, force: true })
  sandbox.cleanup()
}
