/**
 * Build the self-contained runtime modules of the `@qiuxu/memex` bundle, and
 * synchronize root DSH bundle descriptors on the `dsh-plugin` branch.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(fileURLToPath(new URL('..', import.meta.url)))
const packages = join(here, 'packages')
const bundle = join(packages, 'memex')
const modules = join(bundle, 'modules')
const bundleNodeModules = join(bundle, 'node_modules', '@qiuxu')

const MODULES = [
  ['memex-core', 'memory-core'],
  ['memex-seam', 'memory-seam'],
  ['memex-local', 'memory-local'],
  ['memex-checkpoint', 'memory-checkpoint'],
  ['memex-tool', 'memory-tool'],
  ['memex-command', 'memory-command'],
  ['memex-api', 'memory-api'],
  ['memex-ui', 'memory-ui'],
  ['memex-evict', 'memory-evict'],
  ['memex-compress', 'memory-compress'],
]

function copyRuntime(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of ['index.js', 'lib', 'package.json', 'client.js']) {
    const source = join(from, entry)
    if (!existsSync(source)) continue
    cpSync(source, join(to, entry), {
      recursive: true,
      filter: (path) => !path.includes('/node_modules/') && !path.endsWith('.test.js'),
    })
  }
  const manifestPath = join(to, 'package.json')
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    delete manifest.dependencies
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }
}

rmSync(modules, { recursive: true, force: true })
rmSync(bundleNodeModules, { recursive: true, force: true })
mkdirSync(modules, { recursive: true })
mkdirSync(bundleNodeModules, { recursive: true })

for (const [source, runtime] of MODULES) {
  const from = join(packages, source)
  if (!existsSync(join(from, 'package.json'))) throw new Error(`missing source package: ${from}`)
  copyRuntime(from, join(modules, runtime))
  symlinkSync(`../../modules/${runtime}`, join(bundleNodeModules, source), 'dir')
}

// Keep root DSH descriptors synchronized with packages/memex/*
for (const descriptor of ['cordis.patch.yml', 'index.js', 'icon.svg']) {
  cpSync(join(bundle, descriptor), join(here, descriptor))
}
mkdirSync(join(here, 'locale'), { recursive: true })
cpSync(join(bundle, 'locale'), join(here, 'locale'), { recursive: true })

console.log(`bundle modules built: ${MODULES.map(([, runtime]) => runtime).join(', ')}`)
console.log(`bundle root: ${here} (and ${bundle})`)
