import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createTestSandbox } from './sandbox.mjs'
import { classifyGhLookup, classifyNpmLookup, classifyVersion, validateVersionSources } from '../scripts/release-channel.mjs'
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) } console.log('ok:', msg) }
const throws = (fn, msg) => { let error = null; try { fn() } catch (caught) { error = caught } assert(error !== null, msg) }
const ambientFiles = ['GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_STEP_SUMMARY'].map((key) => {
  const path = process.env[key]
  return path ? { key, path, content: existsSync(path) ? readFileSync(path, 'utf8') : null } : null
}).filter(Boolean)
const sandbox = createTestSandbox('release-channel')
const scratch = mkdtempSync(join(sandbox.tmp, 'release-channel-'))
const scriptSource = readFileSync(new URL('../scripts/release-channel.mjs', import.meta.url), 'utf8')
const fixture = join(scratch, 'fixture'); const binDir = join(scratch, 'bin')
const logFile = join(scratch, 'calls.log'); const outputFile = join(scratch, 'github-output.txt')
mkdirSync(join(fixture, 'scripts'), { recursive: true }); mkdirSync(join(fixture, 'lib'), { recursive: true }); mkdirSync(binDir, { recursive: true })
writeFileSync(join(fixture, 'scripts', 'release-channel.mjs'), scriptSource)
const script = join(fixture, 'scripts', 'release-channel.mjs')
writeFileSync(join(binDir, 'npm'), '#!/bin/sh\nprintf \'npm %s\\n\' "$*" >> "$FAKE_LOG"\nif [ "$1" = "view" ]; then\n  [ -n "$FAKE_NPM_STDOUT" ] && printf \'%s\' "$FAKE_NPM_STDOUT"\n  [ -n "$FAKE_NPM_STDERR" ] && printf \'%s\' "$FAKE_NPM_STDERR" >&2\n  exit "${FAKE_NPM_EXIT:-0}"\nfi\nexit "${FAKE_PUBLISH_EXIT:-0}"\n')
writeFileSync(join(binDir, 'gh'), '#!/bin/sh\nprintf \'gh %s\\n\' "$*" >> "$FAKE_LOG"\nif [ "$1" = "release" ] && [ "$2" = "view" ]; then\n  [ -n "$FAKE_GH_STDOUT" ] && printf \'%s\' "$FAKE_GH_STDOUT"\n  [ -n "$FAKE_GH_STDERR" ] && printf \'%s\' "$FAKE_GH_STDERR" >&2\n  exit "${FAKE_GH_EXIT:-0}"\nfi\nexit "${FAKE_GH_CREATE_EXIT:-0}"\n')
chmodSync(join(binDir, 'npm'), 0o755); chmodSync(join(binDir, 'gh'), 0o755)
const tgz = join(scratch, 'dsh-ollama-usage-0.1.18-beta.1.tgz'); writeFileSync(tgz, 'tgz')
const SYSTEM_ENV_KEYS = ['SystemRoot', 'COMSPEC', 'PATHEXT']
const AMBIENT_TEST_KEYS = ['GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_STEP_SUMMARY', 'GITHUB_REF_NAME', 'GITHUB_REF', 'GITHUB_BASE_REF', 'CHANNEL', 'PRERELEASE', 'NPM_TAG', 'NAME', 'VERSION', 'TAG', 'TGZ']
function childEnv(extra = {}) {
  const env = { HOME: sandbox.home, USERPROFILE: sandbox.home, TMPDIR: sandbox.tmp, TEMP: sandbox.tmp, TMP: sandbox.tmp, FAKE_LOG: logFile, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }
  for (const key of SYSTEM_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key]
  for (const key of AMBIENT_TEST_KEYS) delete env[key]
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = String(value)
  }
  return env
}
function resetLog() { rmSync(logFile, { force: true }) }
function calls() { return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [] }
function runCli(args, env = {}) {
  resetLog()
  if (existsSync(outputFile)) rmSync(outputFile, { force: true })
  const result = spawnSync(process.execPath, [script, ...args], { cwd: fixture, env: childEnv(env), encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : '', calls: calls() }
}
function writeFixture(version, overrides = {}) {
  const manifest = overrides.manifest ?? version; const lock = overrides.lock ?? version; const lockRoot = overrides.lockRoot ?? version; const marker = overrides.marker ?? version
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'release-fixture', version: manifest }))
  writeFileSync(join(fixture, 'package-lock.json'), JSON.stringify({ version: lock, packages: { '': { version: lockRoot } } }))
  writeFileSync(join(fixture, 'lib', 'client.js'), `const v = 'dsh-ollama-usage · v${marker}'\n`)
}
const resolve = (version, tag, overrides = {}, envExtra = {}) => { writeFixture(version, overrides); return runCli(['resolve'], { GITHUB_REF_NAME: tag, GITHUB_OUTPUT: outputFile, ...envExtra }) }
try {
  // 纯函数导出
  assert(classifyVersion('0.1.18').channel === 'latest' && classifyVersion('0.1.18-beta.2').channel === 'beta', 'classifyVersion 分流 latest/beta'); assert(validateVersionSources({ manifestVersion: '0.1.18', lockVersion: '0.1.18', lockRootVersion: '0.1.18', clientMarker: '0.1.18' }) === '0.1.18', 'validateVersionSources 返回原始版本字符串')
  throws(() => classifyNpmLookup({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error code E500' }, '0.1.18'), 'classifyNpmLookup 拒绝混合 E404+E500')
  assert(classifyNpmLookup({ status: 0, stdout: '["0.1.18"]', stderr: '' }, '0.1.18').kind === 'exists', 'classifyNpmLookup 接受单元素数组')
  throws(() => classifyGhLookup({ status: 0, stdout: '{"isDraft":true,"isPrerelease":true,"assets":[{"name":"a.tgz"}]}', stderr: '' }, { prerelease: true, assetName: 'a.tgz' }), 'classifyGhLookup 拒绝 draft')
  // resolve 正例
  for (const [version, channel, prerelease, npmTag] of [['0.1.18', 'latest', 'false', 'latest'], ['0.1.18-beta.1', 'beta', 'true', 'beta'], ['0.1.18-beta.2', 'beta', 'true', 'beta']]) {
    const res = resolve(version, 'v' + version); assert(res.status === 0 && res.output.includes('channel=' + channel) && res.output.includes('prerelease=' + prerelease) && res.output.includes('name=release-fixture') && res.output.includes('version=' + version) && res.output.includes('npm_tag=' + npmTag), `resolve 正例 ${version}`)
  }
  // resolve 负例
  assert(!('GITHUB_OUTPUT' in childEnv({ GITHUB_REF_NAME: 'v0.1.18' })) && !('GITHUB_REF_NAME' in childEnv()) && !('CHANNEL' in childEnv()), '子进程 env 显式剥离 ambient CI 变量')
  const badVersions = [['0.1.018', 'v0.1.018'], ['0.1.18-beta.01', 'v0.1.18-beta.01'], ['01.2.3', 'v01.2.3'], ['0.1.18', '0.1.18'], ['0.1.18', 'vv0.1.18'], ['0.1.18-beta.1', 'v0.1.18-beta.2']]
  for (const [version, tag] of badVersions) {
    const res = resolve(version, tag); assert(res.status !== 0 && res.output === '', `resolve 拒绝非法版本/tag ${version}/${tag}`)
  }
  for (const [version, tag, overrides, label] of [
    ['0.1.18', 'v0.1.18', { lock: '0.1.17' }, 'lock 顶层不一致'],
    ['0.1.18', 'v0.1.18', { lockRoot: '0.1.17' }, 'lock 根包不一致'],
    ['0.1.18', 'v0.1.18', { marker: '0.1.17' }, 'client marker 不一致'],
    ['0.1.18', 'v0.1.18', {}, '缺 GITHUB_OUTPUT'],
  ]) {
    const env = label === '缺 GITHUB_OUTPUT' ? { GITHUB_REF_NAME: tag } : { GITHUB_REF_NAME: tag, GITHUB_OUTPUT: outputFile }
    writeFixture(version, overrides)
    resetLog()
    const res = spawnSync(process.execPath, [script, 'resolve'], { cwd: fixture, env: childEnv(env), encoding: 'utf8' }); assert(res.status !== 0 && !existsSync(outputFile), `resolve 拒绝 ${label}`)
  }
  // publish 矩阵
  const pubBase = { CHANNEL: 'beta', PRERELEASE: 'true', NAME: 'release-fixture', VERSION: '0.1.18-beta.1' }
  const pub = (envExtra) => runCli(['publish', '--tgz', tgz], { ...pubBase, ...envExtra })
  for (const [envExtra, expected, label] of [
    [{ FAKE_NPM_EXIT: '1', FAKE_NPM_STDOUT: '{"error":{"code":"E404"}}' }, 'npm publish ' + tgz + ' --access public --tag beta', 'E404 JSON stdout'],
    [{ FAKE_NPM_EXIT: '1', FAKE_NPM_STDERR: '{"error":{"code":"E404"}}', CHANNEL: 'latest', PRERELEASE: 'false', VERSION: '0.1.18' }, 'npm publish ' + tgz + ' --access public', 'E404 JSON stderr + latest'],
    [{ FAKE_NPM_EXIT: '1', FAKE_NPM_STDERR: 'npm error code E404\nnpm error HTTP 404 Not Found\nnpm error log /tmp/path-500.log\n' }, 'npm publish ' + tgz + ' --access public --tag beta', 'E404 纯文本行忽略路径数字'],
  ]) {
    const res = pub(envExtra); assert(res.status === 0 && res.calls.filter((line) => line.startsWith('npm publish')).length === 1 && res.calls.includes(expected), `publish ${label} 判 missing 并发布一次`)
  }
  for (const stdout of ['"0.1.18"', '["0.1.18"]']) {
    const res = pub({ FAKE_NPM_EXIT: '0', FAKE_NPM_STDOUT: stdout, CHANNEL: 'latest', PRERELEASE: 'false', VERSION: '0.1.18' }); assert(res.status === 0 && res.calls.length === 1 && res.calls[0].startsWith('npm view '), `publish 已存在版本 ${stdout} skip 零写`)
  }
  for (const [stdout, label] of [['"9.9.9"', '错版本'], ['', '空值'], ['not-json', '非法 JSON'], ['["0.1.18","9.9.9"]', '数组长度>1']]) {
    const res = pub({ FAKE_NPM_EXIT: '0', FAKE_NPM_STDOUT: stdout }); assert(res.status !== 0 && res.calls.every((line) => !line.startsWith('npm publish')), `publish 拒绝 ${label}`)
  }
  for (const [stderr, label] of [
    ['npm error code E401', 'E401'],
    ['npm error code E403', 'E403'],
    ['npm error code E500', 'E500'],
    ['npm error code ETIMEDOUT', 'ETIMEDOUT'],
    ['npm error code ECONNREFUSED', 'ECONNREFUSED'],
    ['npm error code E404\nnpm error code E500', '混合 E404+E500'],
    ['npm error code E404\nnpm error HTTP 500 Internal Server Error', 'JSON/文本混合非404'],
  ]) {
    const res = pub({ FAKE_NPM_EXIT: '1', FAKE_NPM_STDERR: stderr }); assert(res.status !== 0 && res.calls.every((line) => !line.startsWith('npm publish')), `publish 拒绝 ${label} 零写`)
  }
  for (const [envExtra, label] of [
    [{ CHANNEL: '' }, 'CHANNEL 空'],
    [{ CHANNEL: 'next' }, 'CHANNEL 未知'],
    [{ NPM_TAG: 'garbage', CHANNEL: '', PRERELEASE: '' }, 'NPM_TAG 乱值且 CHANNEL 空'],
    [{ CHANNEL: 'beta', PRERELEASE: 'false', VERSION: '0.1.18-beta.1' }, 'CHANNEL/PRERELEASE 不配对'],
    [{ CHANNEL: 'latest', PRERELEASE: 'true', VERSION: '0.1.18' }, 'PRERELEASE 不配对'],
    [{ CHANNEL: 'beta', PRERELEASE: 'true', VERSION: '0.1.18' }, 'beta 版本不含 -beta.'],
    [{ CHANNEL: 'latest', PRERELEASE: 'false', VERSION: '0.1.18-beta.1' }, 'latest 版本含 -beta.'],
  ]) {
    const res = pub(envExtra); assert(res.status !== 0 && res.calls.length === 0, `publish 前置拒绝 ${label} 零调用`)
  }
  for (const [args, label] of [[['publish', '--tgz', join(scratch, 'missing.tgz')], '缺 TGZ 文件'], [['publish', '--tgz', '*.tgz'], '通配符 TGZ'], [['publish'], '缺 TGZ 参数']]) {
    const res = runCli(args, pubBase); assert(res.status !== 0 && res.calls.length === 0, `publish 拒绝 ${label}`)
  }
  let res = pub({ FAKE_NPM_EXIT: '1', FAKE_NPM_STDERR: 'npm error code E404', FAKE_PUBLISH_EXIT: '7' })
  assert(res.status === 7 && res.calls.filter((line) => line.startsWith('npm publish')).length === 1, 'publish 透传 npm publish 非零退出码')
  // release 矩阵
  const relBeta = { CHANNEL: 'beta', PRERELEASE: 'true', TAG: 'v0.1.18-beta.1' }
  const relLatest = { CHANNEL: 'latest', PRERELEASE: 'false', TAG: 'v0.1.18' }
  const assetName = 'dsh-ollama-usage-0.1.18-beta.1.tgz'
  for (const [envExtra, expected, label] of [
    [{ ...relBeta, FAKE_GH_EXIT: '1', FAKE_GH_STDERR: 'HTTP 404: Not Found\n' }, `gh release create ${relBeta.TAG} ${tgz} --generate-notes --title ${relBeta.TAG} --prerelease`, 'gh 404 beta 创建'],
    [{ ...relLatest, FAKE_GH_EXIT: '1', FAKE_GH_STDERR: 'release not found\n' }, `gh release create ${relLatest.TAG} ${tgz} --generate-notes --title ${relLatest.TAG}`, 'gh release not found latest 创建'],
  ]) {
    const res = runCli(['release', '--tgz', tgz], envExtra); assert(res.status === 0 && res.calls.filter((line) => line.startsWith('gh release create')).length === 1 && res.calls.includes(expected), `release ${label}`)
  }
  for (const [envExtra, label] of [
    [{ ...relBeta, FAKE_GH_EXIT: '0', FAKE_GH_STDOUT: JSON.stringify({ isDraft: false, isPrerelease: true, assets: [{ name: assetName }] }) }, 'beta 已有 Release'],
    [{ ...relLatest, FAKE_GH_EXIT: '0', FAKE_GH_STDOUT: JSON.stringify({ isDraft: false, isPrerelease: false, assets: [{ name: assetName }] }) }, 'latest 已有 Release'],
  ]) {
    const res = runCli(['release', '--tgz', tgz], envExtra); assert(res.status === 0 && res.calls.length === 1 && res.calls[0].startsWith('gh release view'), `release ${label} skip`)
  }
  for (const [stdout, label] of [
    [JSON.stringify({ isDraft: true, isPrerelease: true, assets: [{ name: assetName }] }), 'draft'],
    [JSON.stringify({ isDraft: false, isPrerelease: false, assets: [{ name: assetName }] }), 'isPrerelease 不符'],
    [JSON.stringify({ isDraft: false, isPrerelease: true, assets: [] }), '缺附件'],
    ['not-json', '非法 JSON'],
  ]) {
    const res = runCli(['release', '--tgz', tgz], { ...relBeta, FAKE_GH_EXIT: '0', FAKE_GH_STDOUT: stdout }); assert(res.status !== 0 && res.calls.every((line) => !line.startsWith('gh release create')), `release 拒绝已有异常 ${label} 零创建`)
  }
  for (const [stderr, label] of [
    ['HTTP 401: Unauthorized\n', '401'],
    ['HTTP 500: Internal Server Error\n', '500'],
    ['i/o timeout\n', '超时无404'],
    ['HTTP 404: Not Found\nHTTP 500: Server Error\n', '混合 404+500'],
  ]) {
    const res = runCli(['release', '--tgz', tgz], { ...relBeta, FAKE_GH_EXIT: '1', FAKE_GH_STDERR: stderr }); assert(res.status !== 0 && res.calls.every((line) => !line.startsWith('gh release create')), `release 拒绝 ${label} 零创建`)
  }
  for (const [envExtra, label] of [
    [{ CHANNEL: 'latest', PRERELEASE: 'true', TAG: 'v0.1.18' }, 'CHANNEL/PRERELEASE 不配对'],
    [{ CHANNEL: 'beta', PRERELEASE: 'false', TAG: 'v0.1.18-beta.1' }, 'beta 不配对'],
    [{ ...relBeta, TAG: '' }, '缺 TAG'],
  ]) {
    const res = runCli(['release', '--tgz', tgz], envExtra); assert(res.status !== 0 && res.calls.length === 0, `release 前置拒绝 ${label} 零调用`)
  }
  res = runCli(['release', '--tgz', join(scratch, 'missing.tgz')], relBeta)
  assert(res.status !== 0 && res.calls.length === 0, 'release 拒绝缺 TGZ 文件')
  res = runCli(['release', '--tgz', tgz], { ...relBeta, FAKE_GH_EXIT: '1', FAKE_GH_STDERR: 'HTTP 404: Not Found\n', FAKE_GH_CREATE_EXIT: '9' })
  assert(res.status === 9 && res.calls.filter((line) => line.startsWith('gh release create')).length === 1, 'release 透传 gh release create 非零退出码')
  // workflow 结构断言
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert(/on:\s*\n\s+push:\s*\n\s+tags:\s*\[?'v\*'\]?/.test(workflow) && workflow.includes('node scripts/release-channel.mjs resolve') && workflow.includes('node scripts/release-channel.mjs publish --tgz "$TGZ"') && workflow.includes('node scripts/release-channel.mjs release --tgz "$TGZ"'), 'release.yml 由 v* tag 触发并调用共享 CLI 三子命令'); assert(workflow.indexOf('Resolve channel') < workflow.indexOf('Install dependencies') && workflow.includes('npm pack --pack-destination "$RUNNER_TEMP/package"') && workflow.includes('test -f "$RUNNER_TEMP/package/$TGZ"') && workflow.includes('dsh-ollama-usage-*.tgz'), 'release.yml 早解析通道且 Pack 使用 pack-destination 唯一文件名校验'); assert(!workflow.includes('npm view') && !workflow.includes('npm publish') && !workflow.includes('./*.tgz'), 'release.yml 无内联裸 npm view/publish 或通配 tgz'); assert(workflow.includes('secrets.NPM_TOKEN') && workflow.includes('github.token') && !workflow.includes('Reject prerelease'), 'release.yml 仅用既定 token 且移除旧拒绝步骤')
  const scriptText = readFileSync(new URL('../scripts/release-channel.mjs', import.meta.url), 'utf8')
  assert(scriptText.includes("'--tag', 'beta'") && scriptText.includes("'--prerelease'"), 'CLI 按通道追加 --tag beta / --prerelease')
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert(ci.includes("'0.4.0-rc.2'") && ci.includes("'0.4.0-alpha.1'") && ci.includes("'0.3.0-rc.4'") && ci.includes('npm test'), 'CI 宿主矩阵包含 rc.2 并保留旧基线且跑 npm test')
  for (const file of ambientFiles) assert((existsSync(file.path) ? readFileSync(file.path, 'utf8') : null) === file.content, `未修改 ambient ${file.key}`)
  console.log('\nALL RELEASE CHANNEL TESTS PASSED')
} finally {
  rmSync(scratch, { recursive: true, force: true })
  sandbox.cleanup()
}
