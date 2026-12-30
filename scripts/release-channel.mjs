import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/
const CLIENT_MARKER = /'dsh-ollama-usage · v([^']+)'/
export function classifyVersion(version) {
  if (typeof version !== 'string') throw new Error('version must be a string')
  const match = RELEASE_VERSION.exec(version)
  if (match === null || match[0] !== version) {
    throw new Error(`version ${version} must be strict SemVer X.Y.Z or X.Y.Z-beta.N`)
  }
  return match[4] !== undefined
    ? { channel: 'beta', prerelease: true }
    : { channel: 'latest', prerelease: false }
}
export function validateVersionSources({ manifestVersion, lockVersion, lockRootVersion, clientMarker }) {
  classifyVersion(manifestVersion)
  if (lockVersion !== manifestVersion) throw new Error(`package-lock version ${lockVersion} does not match package.json ${manifestVersion}`)
  if (lockRootVersion !== manifestVersion) throw new Error(`package-lock root version ${lockRootVersion} does not match package.json ${manifestVersion}`)
  if (clientMarker !== manifestVersion) throw new Error(`client version marker ${clientMarker} does not match package.json ${manifestVersion}`)
  return manifestVersion
}
export function validateTag(version, tag) {
  if (typeof version !== 'string' || typeof tag !== 'string') throw new Error('version and tag must be strings')
  if (!tag.startsWith('v') || tag.slice(1) !== version) throw new Error(`tag ${tag} does not match package version v${version}`)
}
export function resolveReleaseChannel(version, tag) {
  const info = classifyVersion(version)
  validateTag(version, tag)
  return { channel: info.channel, npmTag: info.channel, prerelease: info.prerelease }
}
function parseJsonText(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed === '') return undefined
  try { return JSON.parse(trimmed) } catch { return undefined }
}
function collectNpmSignals(stdout, stderr) {
  const codes = new Set()
  const statuses = new Set()
  for (const text of [stdout, stderr]) {
    if (typeof text !== 'string') continue
    const json = parseJsonText(text)
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const code = json.error && typeof json.error.code === 'string' ? json.error.code.trim() : ''
      if (code !== '') codes.add(code)
    }
    for (const match of text.matchAll(/^npm error code (E[A-Z0-9]+)$/gm)) codes.add(match[1])
    for (const match of text.matchAll(/^npm error (?:HTTP )?([45]\d\d)\b/gm)) statuses.add(match[1])
  }
  return { codes, statuses }
}
export function classifyNpmLookup(outcome, version) {
  const status = outcome && typeof outcome.status === 'number' ? outcome.status : null
  const stdout = outcome?.stdout || ''; const stderr = outcome?.stderr || ''
  if (status === 0) {
    const parsed = parseJsonText(stdout)
    let found
    if (typeof parsed === 'string') found = parsed
    else if (Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === 'string') found = parsed[0]
    if (found === undefined) throw new Error('npm view returned unexpected JSON')
    if (found !== version) throw new Error(`npm view returned version ${found}, expected ${version}`)
    return { kind: 'exists', version: found }
  }
  const { codes, statuses } = collectNpmSignals(stdout, stderr)
  const only404 = [...statuses].every((code) => code === '404')
  if (codes.size > 0) {
    if (codes.size === 1 && codes.has('E404') && only404) return { kind: 'missing' }
    throw new Error(`npm view failed (${[...codes].join(',')})`)
  }
  if (statuses.size === 1 && statuses.has('404')) return { kind: 'missing' }
  throw new Error(`npm view failed without confirmed 404: ${[...statuses].join(',') || 'no npm error markers'}`)
}
export function classifyGhLookup(outcome, expected) {
  const status = outcome && typeof outcome.status === 'number' ? outcome.status : null
  const stdout = outcome?.stdout || ''; const stderr = outcome?.stderr || ''
  const expectedPrerelease = Boolean(expected && expected.prerelease); const assetName = expected && expected.assetName
  if (status === 0) {
    const parsed = parseJsonText(stdout)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('gh release view returned invalid JSON')
    if (parsed.isDraft !== false) throw new Error('existing release is a draft')
    if (parsed.isPrerelease !== expectedPrerelease) throw new Error(`existing release isPrerelease=${String(parsed.isPrerelease)}, expected ${expectedPrerelease}`)
    if (!Array.isArray(parsed.assets) || !parsed.assets.some((asset) => asset && typeof asset === 'object' && asset.name === assetName)) throw new Error(`existing release is missing asset ${assetName}`)
    return { kind: 'exists-ok' }
  }
  const statuses = new Set()
  for (const text of [stdout, stderr]) {
    for (const match of String(text).matchAll(/^HTTP ([45]\d\d)\b/gm)) statuses.add(match[1])
  }
  const only404 = [...statuses].every((code) => code === '404')
  const notFoundText = /release not found/i.test(stdout) || /release not found/i.test(stderr)
  if ((statuses.has('404') || notFoundText) && only404) return { kind: 'missing' }
  throw new Error(`gh release view failed: ${[...statuses].join(',') || 'no HTTP status'}${notFoundText ? ' release not found' : ''}`)
}
function validateChannelPair(env) {
  const channel = env.CHANNEL
  if (channel !== 'latest' && channel !== 'beta') throw new Error(`CHANNEL must be latest or beta, got ${JSON.stringify(channel ?? '')}`)
  const prereleaseRaw = env.PRERELEASE
  if (prereleaseRaw !== 'true' && prereleaseRaw !== 'false') throw new Error(`PRERELEASE must be 'true' or 'false', got ${JSON.stringify(prereleaseRaw ?? '')}`)
  const prerelease = prereleaseRaw === 'true'
  if ((channel === 'beta') !== prerelease) throw new Error(`CHANNEL ${channel} does not match PRERELEASE ${prereleaseRaw}`)
  return { channel, prerelease }
}
function validateTgz(tgz) {
  if (typeof tgz !== 'string' || tgz.trim() === '') throw new Error('--tgz <path> is required')
  if (/[*?[\]{}]/.test(tgz)) throw new Error('tgz path must be explicit without glob characters')
  if (!existsSync(tgz) || !statSync(tgz).isFile()) throw new Error(`tgz file not found: ${tgz}`)
  return tgz
}
function readManifest() {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
}
function validatePublishInputs(env, tgz) {
  const { channel } = validateChannelPair(env)
  const version = env.VERSION
  const info = classifyVersion(version)
  if (info.channel !== channel) throw new Error(`VERSION ${version} does not match CHANNEL ${channel}`)
  const name = typeof env.NAME === 'string' && env.NAME.trim() !== '' ? env.NAME.trim() : readManifest().name
  if (typeof name !== 'string' || name === '') throw new Error('package name is required')
  return { channel, version, name, tgzPath: validateTgz(tgz) }
}
function validateReleaseInputs(env, tgz) {
  const { channel, prerelease } = validateChannelPair(env)
  const tag = typeof env.TAG === 'string' && env.TAG.trim() !== '' ? env.TAG.trim() : (env.GITHUB_REF_NAME ?? '')
  if (typeof tag !== 'string' || tag.trim() === '') throw new Error('TAG is required')
  return { channel, prerelease, tag: tag.trim(), tgzPath: validateTgz(tgz) }
}
function runLookup(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: process.env })
  if (result.error) throw result.error
  return { status: typeof result.status === 'number' ? result.status : 1, stdout: result.stdout || '', stderr: result.stderr || '' }
}
function runPassthrough(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', env: process.env })
  if (result.error) throw result.error
  process.exitCode = typeof result.status === 'number' ? result.status : 1
}
function cmdResolve(env) {
  const output = env.GITHUB_OUTPUT
  if (typeof output !== 'string' || output.trim() === '') throw new Error('GITHUB_OUTPUT is required')
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const marker = CLIENT_MARKER.exec(clientSource)
  if (marker === null) throw new Error('client version marker not found')
  const version = validateVersionSources({ manifestVersion: manifest.version, lockVersion: lock.version, lockRootVersion: lock.packages?.['']?.version, clientMarker: marker[1] })
  const tag = env.GITHUB_REF_NAME
  validateTag(version, tag)
  const info = classifyVersion(version)
  if (typeof manifest.name !== 'string' || manifest.name === '') throw new Error('package name is required')
  appendFileSync(output, [`channel=${info.channel}`, `prerelease=${info.prerelease ? 'true' : 'false'}`, `name=${manifest.name}`, `version=${version}`, `npm_tag=${info.channel}`].join('\n') + '\n')
  console.log(`release channel: version=${version} tag=${tag} channel=${info.channel} prerelease=${info.prerelease}`)
}
function cmdPublish(env, tgz) {
  const { channel, version, name, tgzPath } = validatePublishInputs(env, tgz)
  const outcome = runLookup('npm', ['view', `${name}@${version}`, 'version', '--json', '--loglevel=silent'])
  const verdict = classifyNpmLookup(outcome, version)
  if (verdict.kind === 'exists') { console.log(`${name}@${version} already published; skipping`); return }
  const args = ['publish', tgzPath, '--access', 'public']
  if (channel === 'beta') args.push('--tag', 'beta')
  runPassthrough('npm', args)
}
function cmdRelease(env, tgz) {
  const { channel, prerelease, tag, tgzPath } = validateReleaseInputs(env, tgz)
  const assetName = basename(tgzPath)
  const outcome = runLookup('gh', ['release', 'view', tag, '--json', 'isDraft,isPrerelease,assets'])
  const verdict = classifyGhLookup(outcome, { prerelease, assetName })
  if (verdict.kind === 'exists-ok') { console.log(`release ${tag} already has ${assetName}; skipping`); return }
  const args = ['release', 'create', tag, tgzPath, '--generate-notes', '--title', tag]
  if (channel === 'beta') args.push('--prerelease')
  runPassthrough('gh', args)
}
function parseTgzArg(argv) {
  const index = argv.indexOf('--tgz')
  if (index !== -1) return argv[index + 1]
  return argv.find((arg) => arg.startsWith('--tgz='))?.slice(6)
}
function main(argv) {
  const command = argv[0] ?? 'resolve'
  const tgz = parseTgzArg(argv.slice(1))
  if (command === 'resolve') return cmdResolve(process.env)
  if (command === 'publish') return cmdPublish(process.env, tgz)
  if (command === 'release') return cmdRelease(process.env, tgz)
  throw new Error(`unknown command: ${command}`)
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)) } catch (error) {
    console.error((error && error.message) || String(error))
    process.exitCode = 1
  }
}
