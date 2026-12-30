import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const clientPath = join(root, 'lib', 'client.js')
const source = readFileSync(clientPath, 'utf8')
const marker = /('dsh-ollama-usage · v)([^']+)(')/
const match = marker.exec(source)
if (match === null) throw new Error('client version marker not found')
if (match[2] !== version) writeFileSync(clientPath, source.replace(marker, `$1${version}$3`))
