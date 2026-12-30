import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestSandbox } from './sandbox.mjs'

const assert = (cond, msg) => {
  if (!cond) { console.error('FAIL:', msg); throw new Error(`FAIL: ${msg}`) }
  console.log('ok:', msg)
}

const sandbox = createTestSandbox('package-contents')
try {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_config_cache: sandbox.assertInside(join(sandbox.root, 'npm-cache')),
      npm_config_userconfig: sandbox.assertInside(join(sandbox.home, '.npmrc')),
      npm_config_update_notifier: 'false',
    },
  }))
  const entry = Object.values(packed)[0]
  assert(entry !== undefined && entry.name === manifest.name && entry.version === manifest.version, '打包元数据与 package.json 一致')

  const required = ['package.json', 'lib/index.js', 'lib/state-store.js', 'lib/client.js', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE']
  const allowed = new Set(required)
  const paths = entry.files.map((file) => file.path)
  for (const path of required) assert(paths.includes(path), `包内包含必需文件 ${path}`)
  const unexpected = paths.filter((path) => !allowed.has(path))
  assert(unexpected.length === 0, `包内没有白名单外文件${unexpected.length ? `: ${unexpected.join(', ')}` : ''}`)
  assert(entry.files.every((file) => file.size > 0), '包内文件均非空')
  console.log('\nALL PACKAGE CONTENTS TESTS PASSED')
} finally {
  sandbox.cleanup()
}
