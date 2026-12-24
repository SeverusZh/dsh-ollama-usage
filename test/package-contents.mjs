import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
  console.log('ok:', msg)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' }))
const entry = Object.values(packed)[0]
assert(entry !== undefined && entry.name === manifest.name && entry.version === manifest.version, '打包元数据与 package.json 一致')

const required = ['package.json', 'lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'README.md', 'LICENSE']
const allowed = new Set([...required, 'README.en.md'])
const paths = entry.files.map((file) => file.path)
for (const path of required) assert(paths.includes(path), '包内包含必需文件 ' + path)
const unexpected = paths.filter((path) => !allowed.has(path))
assert(unexpected.length === 0, '包内没有白名单外文件' + (unexpected.length ? ': ' + unexpected.join(', ') : ''))

console.log('\nALL PACKAGE CONTENTS TESTS PASSED')
