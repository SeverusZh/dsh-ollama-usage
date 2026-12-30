import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
try {
  assert(resolveReleaseChannel('0.1.18', 'v0.1.18').npmTag === 'latest', '正式版本映射到 npm latest')
  assert(resolveReleaseChannel('0.1.18', 'v0.1.18').prerelease === false, '正式版本非 GitHub prerelease')
  assert(resolveReleaseChannel('0.1.18-beta.1', 'v0.1.18-beta.1').npmTag === 'beta', 'beta 预发布映射到 npm beta')
  assert(resolveReleaseChannel('0.1.18-beta.1', 'v0.1.18-beta.1').prerelease === true, 'beta 预发布要求 GitHub prerelease')
  throws(() => resolveReleaseChannel('0.1.0-rc.0', 'v0.1.0-rc.0'), /X\.Y\.Z|beta/, '其他预发布格式被拒绝')
  throws(() => resolveReleaseChannel('0.1.18-beta', 'v0.1.18-beta'), /X\.Y\.Z|beta/, '缺少序号 beta 格式被拒绝')
  throws(() => resolveReleaseChannel('0.1.18-beta.1', 'v0.1.18-beta.2'), /does not match/, 'tag 与 package.json 版本不一致被拒绝')
  throws(() => resolveReleaseChannel('0.1.18', '0.1.18'), /does not match/, '缺少 v 前缀的 tag 被拒绝')

  const script = fileURLToPath(new URL('../scripts/release-channel.mjs', import.meta.url))
  const output = join(scratch, 'github-output.txt')
  const env = { ...process.env, GITHUB_REF_NAME: 'v0.1.18-beta.1', GITHUB_OUTPUT: output }
  const betaRun = spawnSync(process.execPath, [script], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8' })
  assert(betaRun.status === 0, `beta 版本脚本退出 0${betaRun.status === 0 ? '' : `\n${betaRun.stdout}\n${betaRun.stderr}`}`)
  const betaOutput = readFileSync(output, 'utf8')
  assert(betaOutput.includes('npm_tag=beta') && betaOutput.includes('prerelease=true'), 'beta 版本写入 GITHUB_OUTPUT 通道标记')

  const mismatchEnv = { ...env, GITHUB_REF_NAME: 'v0.1.18' }
  const mismatchRun = spawnSync(process.execPath, [script], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: mismatchEnv, encoding: 'utf8' })
  assert(mismatchRun.status !== 0, 'tag 不一致时脚本非零退出')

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
