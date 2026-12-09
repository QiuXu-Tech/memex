#!/usr/bin/env node
/**
 * OpenAI Codex adapter for memex.
 *
 * Codex exposes MCP servers through `~/.codex/config.toml`
 * (`[mcp_servers.<name>] command/args`) and project instructions through
 * AGENTS.md; it has no hook surface, so the manual tells the agent when to
 * search/open/write memory, and `checkpoint` captures rollout JSONL transcripts
 * into canonical `context_events` + continuity cards across compactions.
 *
 *   node bin/cli.mjs init [--project DIR] [--root DIR] [--model ID] [--levels l2,l3] [--write-config] [--[no-]evidence-search] [--[no-]evidence-verify] [--[no-]context-tools]
 *   node bin/cli.mjs config [--root DIR] [--model ID] [--[no-]evidence-search] [--[no-]evidence-verify] [--[no-]context-tools]
 *   node bin/cli.mjs checkpoint --transcript FILE [--project DIR] [--root DIR] [--session ID] [--levels l2,l3] [--trigger LABEL]
 *   node bin/cli.mjs status [--project DIR]
 */
import { constants, existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, lstatSync, statSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { AgentMemory, defaultMemoryRoot } from '@qiuxu/memex-core/engine'
import { captureCompactionBoundary } from '@qiuxu/memex-core/compaction-capture'
import { buildMemoryManual } from '@qiuxu/memex-core/manual'
import { RECOMMENDED_PROFILES, resolveModelProfile } from '@qiuxu/memex-core/model-profiles'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGES = resolve(HERE, '..', '..')
const MCP_SERVER = process.env.MEMEX_MCP_SERVER ?? process.env.DSH_MEMORY_MCP_SERVER ?? resolve(REPO_PACKAGES, 'memex-mcp', 'bin', 'server.mjs')
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const MANAGED_MCP_VALUE_FLAGS = new Set(['--root', '--agent', '--model', '--levels', '--session', '--cwd'])
const PRESERVED_MCP_VALUE_FLAGS = new Set(['--capacity', '--session-capacity', '--max-outstanding', '--queue-limit', '--request-deadline-ms'])

function parseArgs(argv) {
  const args = {
    _: [],
    root: defaultMemoryRoot(),
    model: process.env.MEMEX_MODEL ?? process.env.DSH_MEMORY_MODEL ?? 'gpt-6.1-sol',
    project: process.cwd(),
    levels: 'l3',
    session: undefined,
    transcript: undefined,
    trigger: 'codex-checkpoint',
    writeConfig: false,
    evidenceSearch: undefined,
    evidenceVerify: undefined,
    contextTools: undefined,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const next = (flag) => {
      if (index + 1 >= argv.length) throw new Error(`${flag} requires a value`)
      index += 1
      return argv[index]
    }
    if (token === '--root') args.root = resolve(next('--root'))
    else if (token === '--model') args.model = next('--model')
    else if (token === '--project') args.project = resolve(next('--project'))
    else if (token === '--levels') args.levels = next('--levels')
    else if (token === '--session') args.session = next('--session')
    else if (token === '--transcript') args.transcript = resolve(next('--transcript'))
    else if (token === '--trigger') args.trigger = next('--trigger')
    else if (token === '--write-config') args.writeConfig = true
    else if (token === '--evidence-search') args.evidenceSearch = true
    else if (token === '--no-evidence-search') args.evidenceSearch = false
    else if (token === '--evidence-verify') args.evidenceVerify = true
    else if (token === '--no-evidence-verify') args.evidenceVerify = false
    else if (token === '--context-tools') args.contextTools = true
    else if (token === '--no-context-tools') args.contextTools = false
    else if (token === '--help' || token === '-h') args.help = true
    else if (token === '--version' || token === '-v') {
      console.log(VERSION)
      process.exit(0)
    } else if (token.startsWith('-')) {
      throw new Error(`unknown option: ${token}`)
    } else {
      args._.push(token)
    }
  }
  return args
}

let args
try {
  args = parseArgs(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`memex-codex: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}

const command = args._[0]
const levels = args.levels.split(',').map((level) => level.trim()).filter((level) => level === 'l2' || level === 'l3')

function baseCodexMcpArgs() {
  return [
    MCP_SERVER,
    '--root', args.root,
    '--agent', 'codex',
    '--model', args.model,
    '--levels', levels.join(','),
    ...(args.session ? ['--session', args.session] : []),
  ]
}

function mergeManagedMcpArgs(baseArgs, previousArgs, { evidenceSearch, evidenceVerify, contextTools }) {
  let prevSearch = false
  let prevVerify = false
  let prevContext = false
  const extraTokens = []
  const extraKv = new Map()
  const extraBool = new Set()

  if (Array.isArray(previousArgs)) {
    for (let i = 0; i < previousArgs.length; i += 1) {
      const tok = previousArgs[i]
      if (typeof tok !== 'string') continue
      if (i === 0 || tok.includes('memex-mcp/bin/server.mjs')) continue
      if (tok === '--evidence-search') prevSearch = true
      else if (tok === '--no-evidence-search') prevSearch = false
      else if (tok === '--evidence-verify') prevVerify = true
      else if (tok === '--no-evidence-verify') prevVerify = false
      else if (tok === '--context-tools') prevContext = true
      else if (tok === '--no-context-tools') prevContext = false
      else if (MANAGED_MCP_VALUE_FLAGS.has(tok)) {
        i += 1
      } else if (PRESERVED_MCP_VALUE_FLAGS.has(tok) && i + 1 < previousArgs.length) {
        extraKv.set(tok, String(previousArgs[i + 1]))
        i += 1
      } else if (!extraBool.has(tok)) {
        extraBool.add(tok)
        extraTokens.push(tok)
      }
    }
  }

  const out = [...baseArgs]
  for (const [k, v] of extraKv.entries()) out.push(k, v)
  for (const tok of extraTokens) out.push(tok)
  const useSearch = evidenceSearch ?? prevSearch
  const useVerify = evidenceVerify ?? prevVerify
  const useContext = contextTools ?? prevContext
  if (useSearch) out.push('--evidence-search')
  if (useVerify) out.push('--evidence-verify')
  if (useContext) out.push('--context-tools')
  return { args: out, evidenceSearch: useSearch, evidenceVerify: useVerify, contextTools: useContext }
}

function tomlSnippetForArgs(mcpArgs) {
  return `[mcp_servers.memex]
command = ${JSON.stringify(process.execPath)}
args = [${mcpArgs.map((value) => JSON.stringify(value)).join(', ')}]`
}

function tomlSnippet() {
  const merged = mergeManagedMcpArgs(baseCodexMcpArgs(), undefined, {
    evidenceSearch: args.evidenceSearch,
    evidenceVerify: args.evidenceVerify,
    contextTools: args.contextTools,
  })
  return tomlSnippetForArgs(merged.args)
}

const CONFIG_DIR = process.env.CODEX_HOME !== undefined && process.env.CODEX_HOME.length > 0 ? resolve(process.env.CODEX_HOME) : join(homedir(), '.codex')
const CONFIG_PATH = join(CONFIG_DIR, 'config.toml')

function manualSection(profile) {
  const manual = buildMemoryManual(profile, { agent: 'OpenAI Codex', root: args.root, levels })
  return `<!-- memex:start -->
${manual}
<!-- memex:end -->`
}

function readExisting(path) {
  let info
  try { info = lstatSync(path) } catch (error) { if (error?.code === 'ENOENT') return ''; throw error }
  if (info.isSymbolicLink()) realpathSync(path)
  return readFileSync(path, 'utf8')
}

function writeAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  let info
  try { info = lstatSync(path) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  const target = info?.isSymbolicLink() ? realpathSync(path) : path
  const mode = info ? statSync(target).mode & 0o777 : 0o600
  const temporary = join(dirname(target), `.memex-codex-${basename(path)}-${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, value, { flag: 'wx', mode })
    renameSync(temporary, target)
  } finally {
    try { unlinkSync(temporary) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
}

// Conservatively detect whether any TOML form already defines a memex server.
function hasMemexServer(config) {
  const parent = '(?:mcp_servers|"mcp_servers"|\'mcp_servers\')'
  const key = '(?:memex|"memex"|\'memex\')'
  const table = new RegExp(`^\\s*\\[{1,2}\\s*${parent}\\s*\\.\\s*${key}\\s*(?:\\.|\\])`)
  const dotted = new RegExp(`^\\s*${parent}\\s*\\.\\s*${key}\\s*(?:\\.|=)`)
  const parentTable = new RegExp(`^\\s*\\[\\s*${parent}\\s*\\]\\s*(?:#.*)?$`)
  const parentInline = new RegExp(`^\\s*${parent}\\s*=\\s*\\{`)
  const member = new RegExp(`^\\s*${key}\\s*=`)
  let inParent = false
  for (const line of config.split('\n')) {
    if (/^\s*#/.test(line)) continue
    if (table.test(line) || dotted.test(line) || parentInline.test(line)) return true
    if (/^\s*\[/.test(line)) inParent = parentTable.test(line)
    else if (inParent && member.test(line)) return true
  }
  return false
}

/**
 * Minimally update an existing `[mcp_servers.memex]` TOML section in place
 * ONLY when it is unambiguously managed by this adapter (standard unquoted
 * table header, node executable command, and JSON-compatible args referencing
 * `memex-mcp/bin/server.mjs`). Preserves comments, extra keys, and subtables.
 */
function tryUpdateManagedCodexToml(configText) {
  const lines = configText.split('\n')
  const exactHeader = /^\s*\[\s*mcp_servers\.memex\s*\]\s*(?:#.*)?$/
  const allowedSubtable = /^\s*\[\s*mcp_servers\.memex\.[A-Za-z0-9_-]+\s*\]\s*(?:#.*)?$/
  const anyMemexTable = /^\s*\[{1,2}\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:memex|"memex"|'memex')\s*(?:\.|\])/
  const parentTable = /^\s*\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\]\s*(?:#.*)?$/
  const parentInlineOrDotted = /^\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*(?:=|\.\s*(?:memex|"memex"|'memex')\b)/
  const parentMember = /^\s*(?:memex|"memex"|'memex')\s*(?:\.|=)/

  let sectionStart = -1
  let sectionEnd = -1
  let inParent = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*(?:#.*)?$/.test(line)) continue
    if (exactHeader.test(line)) {
      if (sectionStart !== -1) return { managed: false }
      sectionStart = i
      inParent = false
      continue
    }
    if (/^\s*\[/.test(line)) {
      if (sectionStart !== -1 && sectionEnd === -1) sectionEnd = i
      if (anyMemexTable.test(line) && !allowedSubtable.test(line)) return { managed: false }
      inParent = parentTable.test(line)
      continue
    }
    if (parentInlineOrDotted.test(line)) return { managed: false }
    if (inParent && parentMember.test(line)) return { managed: false }
  }

  if (sectionStart === -1) return { managed: false }
  if (sectionEnd === -1) sectionEnd = lines.length

  let cmdLineIdx = -1
  let argsLineIdx = -1
  let prevCommand = null
  let prevArgs = null
  let cmdPrefix = ''
  let cmdSuffix = ''
  let argsPrefix = ''
  let argsSuffix = ''

  for (let i = sectionStart + 1; i < sectionEnd; i += 1) {
    const line = lines[i]
    if (/^\s*(?:#.*)?$/.test(line)) continue
    const cmdMatch = line.match(/^(\s*command\s*=\s*)("(?:\\.|[^"\\])*")(\s*(?:#.*)?)$/)
    if (cmdMatch) {
      if (cmdLineIdx !== -1) return { managed: false }
      try { prevCommand = JSON.parse(cmdMatch[2]) } catch { return { managed: false } }
      cmdLineIdx = i
      cmdPrefix = cmdMatch[1]
      cmdSuffix = cmdMatch[3]
      continue
    }
    const argsMatch = line.match(/^(\s*args\s*=\s*)(\[(?:[^#\]"]|"(?:\\.|[^"\\])*")*\])(\s*(?:#.*)?)$/)
    if (argsMatch) {
      if (argsLineIdx !== -1) return { managed: false }
      try { prevArgs = JSON.parse(argsMatch[2]) } catch { return { managed: false } }
      argsLineIdx = i
      argsPrefix = argsMatch[1]
      argsSuffix = argsMatch[3]
      continue
    }
    if (/^\s*(?:command|args)\b/.test(line)) return { managed: false }
  }

  if (cmdLineIdx === -1 || argsLineIdx === -1) return { managed: false }
  if (typeof prevCommand !== 'string' || !/(?:^|[\\/])node(?:\.exe)?$/i.test(prevCommand)) return { managed: false }
  if (!Array.isArray(prevArgs) || !prevArgs.every((item) => typeof item === 'string')) return { managed: false }
  if (!prevArgs.some((item) => item.includes('memex-mcp/bin/server.mjs'))) return { managed: false }

  const merged = mergeManagedMcpArgs(baseCodexMcpArgs(), prevArgs, {
    evidenceSearch: args.evidenceSearch,
    evidenceVerify: args.evidenceVerify,
    contextTools: args.contextTools,
  })
  const updatedLines = [...lines]
  updatedLines[cmdLineIdx] = `${cmdPrefix}${JSON.stringify(process.execPath)}${cmdSuffix}`
  updatedLines[argsLineIdx] = `${argsPrefix}[${merged.args.map((v) => JSON.stringify(v)).join(', ')}]${argsSuffix}`
  return {
    managed: true,
    nextText: updatedLines.join('\n'),
    merged,
  }
}

function init() {
  const profile = resolveModelProfile(args.model)
  mkdirSync(args.project, { recursive: true })
  const agentsPath = join(args.project, 'AGENTS.md')
  const existing = readExisting(agentsPath)
  const section = manualSection(profile)
  let next
  const starts = existing.match(/<!-- memex:start -->/g) ?? []
  const ends = existing.match(/<!-- memex:end -->/g) ?? []
  if (starts.length !== ends.length || starts.length > 1 || (starts.length === 1 && !/<!-- memex:start -->[\s\S]*?<!-- memex:end -->/.test(existing))) {
    throw new Error(`${agentsPath}: incomplete or duplicate memex manual markers`)
  }
  if (starts.length === 1) {
    next = existing.replace(/<!-- memex:start -->[\s\S]*?<!-- memex:end -->/, section)
  } else {
    next = existing ? `${existing}${existing.endsWith('\n') ? '' : '\n'}\n${section}\n` : `${section}\n`
  }

  let effectiveMerged = mergeManagedMcpArgs(baseCodexMcpArgs(), undefined, {
    evidenceSearch: args.evidenceSearch,
    evidenceVerify: args.evidenceVerify,
    contextTools: args.contextTools,
  })
  let configMessage
  if (args.writeConfig) {
    mkdirSync(CONFIG_DIR, { recursive: true })
    const current = readExisting(CONFIG_PATH)
    if (!hasMemexServer(current)) {
      const backup = current ? `${CONFIG_PATH}.memex-${randomUUID()}.bak` : undefined
      if (backup) copyFileSync(CONFIG_PATH, backup, constants.COPYFILE_EXCL)
      const prefix = current ? `${current}${current.endsWith('\n') ? '' : '\n'}\n` : ''
      writeAtomic(CONFIG_PATH, `${prefix}${tomlSnippetForArgs(effectiveMerged.args)}\n`)
      configMessage = `  Config:        ${CONFIG_PATH}${backup ? ` (backup: ${backup})` : ''}`
    } else {
      const updateAttempt = tryUpdateManagedCodexToml(current)
      if (updateAttempt.managed) {
        effectiveMerged = updateAttempt.merged
        if (updateAttempt.nextText !== current) {
          const backup = `${CONFIG_PATH}.memex-${randomUUID()}.bak`
          copyFileSync(CONFIG_PATH, backup, constants.COPYFILE_EXCL)
          writeAtomic(CONFIG_PATH, updateAttempt.nextText)
          configMessage = `  Config:        ${CONFIG_PATH} (updated managed section; backup: ${backup})`
        } else {
          configMessage = `  Config:        ${CONFIG_PATH} (managed section already up to date)`
        }
      } else {
        configMessage = `  Config:        ${CONFIG_PATH} defines a custom memex entry; left unchanged.\n  Review the snippet below before updating manually.`
      }
    }
  }
  if (next !== existing) writeAtomic(agentsPath, next)
  if (configMessage) console.log(configMessage)
  console.log(`memex + Codex (${profile.id} profile) initialised in ${args.project}`)
  console.log(`  AGENTS.md:     ${agentsPath}`)
  console.log(`  Memory root:   ${args.root}`)
  console.log(`  Model profile: ${profile.id} (${profile.label})`)
  console.log(`  Evidence opts: search=${effectiveMerged.evidenceSearch ? 'on' : 'off'}, verify=${effectiveMerged.evidenceVerify ? 'on' : 'off'}, contextTools=${effectiveMerged.contextTools ? 'on' : 'off'}`)
  console.log(`  Recommended:   ${RECOMMENDED_PROFILES.codex.join(' · ')}`)
  console.log('')
  console.log('Register the MCP server once (or re-run with --write-config):')
  console.log(`  codex mcp add memex -- ${[process.execPath, ...effectiveMerged.args].map((v) => JSON.stringify(v)).join(' ')}`)
  console.log('')
  console.log('Equivalent ~/.codex/config.toml entry:')
  console.log(tomlSnippetForArgs(effectiveMerged.args))
}

function config() {
  console.log(tomlSnippet())
}

function checkpoint() {
  if (!args.transcript || !existsSync(args.transcript)) {
    process.stderr.write('memex-codex: checkpoint requires an existing --transcript FILE\n')
    process.exit(2)
  }
  const effectiveLevels = levels.includes('l2') ? levels : ['l2', ...levels]
  const sessionId = args.session ?? `codex-${basename(args.transcript, '.jsonl')}`
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(args.transcript))
  const engine = new AgentMemory({
    root: args.root,
    cwd: args.project,
    sessionId,
    levels: effectiveLevels,
    model: args.model,
    agent: 'codex',
  })
  try {
    const receipt = captureCompactionBoundary(engine, {
      rawTranscript: raw,
      sessionId,
      trigger: args.trigger,
      sourceLabel: 'codex-checkpoint',
    })
    console.log(JSON.stringify(receipt, null, 2))
  } finally {
    engine.close()
  }
}

function status() {
  const engine = new AgentMemory({ root: args.root, cwd: args.project, sessionId: args.session, levels, model: args.model, agent: 'codex' })
  try {
    console.log(JSON.stringify(engine.stats(), null, 2))
  } finally {
    engine.close()
  }
}

if (args.help || command === undefined || command === 'help') {
  console.log(`memex-codex ${VERSION}`)
  console.log('Commands: init | config | checkpoint | status')
  console.log('Options: [--project DIR] [--root DIR] [--model ID] [--levels l2,l3] [--session ID] [--transcript FILE] [--trigger LABEL] [--write-config] [--[no-]evidence-search] [--[no-]evidence-verify] [--[no-]context-tools]')
  console.log(`Recommended --model values: ${RECOMMENDED_PROFILES.codex.join(', ')}`)
} else if (command === 'init') {
  init()
} else if (command === 'config') {
  config()
} else if (command === 'checkpoint') {
  checkpoint()
} else if (command === 'status') {
  status()
} else {
  process.stderr.write(`memex-codex: unknown command "${command}"\n`)
  process.exit(2)
}
