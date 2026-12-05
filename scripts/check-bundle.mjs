/**
 * Verify that the generated bundle modules match their source packages, and
 * that root DSH bundle descriptors match `packages/memex/*`.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(fileURLToPath(new URL('..', import.meta.url)))
const packages = join(here, 'packages')
const bundle = join(packages, 'memex')
const modules = join(bundle, 'modules')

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

function runtimeFiles(directory) {
  const files = []
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const path = join(current, entry)
      if (statSync(path).isDirectory()) {
        if (entry === 'node_modules' || entry === 'test') continue
        walk(path)
      } else if (entry === 'index.js' || entry === 'client.js' || entry === 'package.json' || path.includes('/lib/')) {
        files.push(path)
      }
    }
  }
  walk(directory)
  return files.sort()
}

if (!existsSync(join(modules, 'memory-local'))) {
  console.error('bundle modules are not built; run: node scripts/build-bundle.mjs')
  process.exit(1)
}

function comparable(path) {
  const bytes = readFileSync(path)
  if (!path.endsWith('package.json')) return bytes
  const manifest = JSON.parse(bytes.toString('utf8'))
  delete manifest.dependencies
  return Buffer.from(JSON.stringify(manifest, null, 2))
}

let drift = 0
for (const [source, runtime] of MODULES) {
  const sourceDir = join(packages, source)
  const runtimeDir = join(modules, runtime)
  const sourceFiles = runtimeFiles(sourceDir).map((path) => relative(sourceDir, path))
  const runtimeFilesList = runtimeFiles(runtimeDir).map((path) => relative(runtimeDir, path))
  for (const file of sourceFiles) {
    const sourcePath = join(sourceDir, file)
    const runtimePath = join(runtimeDir, file)
    if (!existsSync(runtimePath)) {
      console.error(`drift: missing ${relative(here, runtimePath)} (source ${relative(here, sourcePath)} changed)`)
      drift += 1
      continue
    }
    if (!comparable(sourcePath).equals(comparable(runtimePath))) {
      console.error(`drift: ${relative(here, runtimePath)} differs from ${relative(here, sourcePath)}`)
      drift += 1
    }
  }
  for (const file of runtimeFilesList) {
    if (!sourceFiles.includes(file)) {
      console.error(`drift: stale ${relative(here, join(runtimeDir, file))} has no source counterpart`)
      drift += 1
    }
  }
}

for (const descriptor of ['cordis.patch.yml', 'index.js', 'icon.svg', 'locale/en.json', 'locale/zh.json']) {
  const rootPath = join(here, descriptor)
  const pkgPath = join(bundle, descriptor)
  if (!existsSync(rootPath) || !readFileSync(rootPath).equals(readFileSync(pkgPath))) {
    console.error(`drift: root ${descriptor} differs from packages/memex/${descriptor}`)
    drift += 1
  }
}

const rootManifest = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
if (rootManifest?.dsh?.bundle?.patch !== './cordis.patch.yml') {
  console.error('drift: root package.json is missing dsh.bundle.patch = "./cordis.patch.yml"')
  drift += 1
}

if (drift > 0) {
  console.error(`\n${drift} drift item(s). Run: node scripts/build-bundle.mjs`)
  process.exit(1)
}
console.log('bundle modules and root DSH descriptors match their source packages')
