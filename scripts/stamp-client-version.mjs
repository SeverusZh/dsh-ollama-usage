import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const clientPath = join(root, 'lib', 'client.js')
const backupPath = join(tmpdir(), 'dsh-ollama-usage-client-' + Buffer.from(clientPath).toString('hex').slice(0, 40) + '.bak')
const marker = /('dsh-ollama-usage · v)([^']+)(')/

export function stampClientVersion(source, version) {
  if (!marker.test(source)) throw new Error('client version marker not found')
  return source.replace(marker, `$1${version}$3`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--restore')) {
    if (existsSync(backupPath)) {
      writeFileSync(clientPath, readFileSync(backupPath, 'utf8'))
      unlinkSync(backupPath)
    }
  } else {
    const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
    const source = readFileSync(clientPath, 'utf8')
    const match = marker.exec(source)
    if (match === null) throw new Error('client version marker not found')
    if (match[2] !== version) {
      if (!existsSync(backupPath)) writeFileSync(backupPath, source)
      writeFileSync(clientPath, stampClientVersion(source, version))
    }
  }
}
