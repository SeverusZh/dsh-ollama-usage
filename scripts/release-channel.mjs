const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/

export function resolveReleaseChannel(version, tag) {
  if (typeof version !== 'string' || typeof tag !== 'string') {
    throw new Error('version and tag must be strings')
  }
  if (tag !== `v${version}`) {
    throw new Error(`tag ${tag} does not match package version v${version}`)
  }
  const match = RELEASE_VERSION.exec(version)
  if (match === null) {
    throw new Error(`version ${version} must be strict SemVer X.Y.Z or X.Y.Z-beta.N`)
  }
  if (match[4] !== undefined) {
    return { npmTag: 'beta', prerelease: true }
  }
  return { npmTag: 'latest', prerelease: false }
}

async function main() {
  const { readFileSync, appendFileSync } = await import('node:fs')
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  const tag = process.env.GITHUB_REF_NAME ?? ''
  try {
    const channel = resolveReleaseChannel(version, tag)
    const output = `npm_tag=${channel.npmTag}\nprerelease=${channel.prerelease}\n`
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output)
    console.log(`release channel: version=${version} tag=${tag} npm_tag=${channel.npmTag} prerelease=${channel.prerelease}`)
  } catch (error) {
    console.error((error && error.message) || String(error))
    process.exit(1)
  }
}

const { pathToFileURL } = await import('node:url')
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
