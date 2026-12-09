#!/usr/bin/env node
/**
 * Claude Code adapter for memex.
 *
 *   node bin/cli.mjs init [--project DIR] [--user] [--root DIR] [--model ID] [--levels l2,l3] [--[no-]evidence-search] [--[no-]evidence-verify] [--[no-]context-tools]
 *   node bin/cli.mjs hook <session-start|user-prompt|pre-compact|session-end> [options]   (reads hook JSON on stdin)
 *   node bin/cli.mjs status [options]
 *   node bin/cli.mjs print-manual [--model ID]
 *
 * `init` writes/merges:
 *   .mcp.json                       — memex MCP server (tools for the agent)
 *   .claude/settings.json           — SessionStart / UserPromptSubmit / PreCompact hooks
 *   CLAUDE.md                       — model-tailored memory manual (marked section)
 *
 * Hooks never break a session: failures are reported on stderr and the exit
 * code stays 0. stdout carries the hook JSON only.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY_TEXT_LIMITS, containsSensitive } from '@qiuxu/memex-core'
import {
  clipUtf16WithSuffix,
  mergeManagedMcpArgs,
  parseAdapterLevels,
  readJsonObjectOrFallback,
  readTextFollowSymlinkOrEmpty,
  splitUtf16SurrogateSafe,
  upsertMarkedManualSection,
  writeJsonAtomicSync,
} from '@qiuxu/memex-core/adapter-config'
import { captureCompactionBoundary, registerActiveClientSession, unregisterActiveClientSession } from '@qiuxu/memex-core/compaction-capture'
import { AgentMemory, defaultMemoryRoot } from '@qiuxu/memex-core/engine'
import { buildCatalogInjection, buildMemoryManual, buildRecallInjection } from '@qiuxu/memex-core/manual'
import { RECOMMENDED_PROFILES, resolveModelProfile } from '@qiuxu/memex-core/model-profiles'
import { sha256Hex, writeAtomicFileSync } from '@qiuxu/memex-core/runtime-primitives'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLAUDE_PKG = resolve(HERE, '..')
const REPO_PACKAGES = resolve(CLAUDE_PKG, '..')
const MCP_SERVER = process.env.MEMEX_MCP_SERVER ?? process.env.DSH_MEMORY_MCP_SERVER ?? resolve(REPO_PACKAGES, 'memex-mcp', 'bin', 'server.mjs')
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function parseArgs(argv) {
  const args = {
    _: [],
    root: defaultMemoryRoot(),
    model: process.env.MEMEX_MODEL ?? process.env.DSH_MEMORY_MODEL ?? 'claude-sonnet-5-5',
    project: process.cwd(),
    levels: 'l2,l3',
    session: undefined,
    user: false,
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
    else if (token === '--user') args.user = true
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
  process.stderr.write(`memex-claude: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}

const command = args._[0]
const levels = parseAdapterLevels(args.levels)

function engineFor(cwd, session) {
  return new AgentMemory({ root: args.root, cwd: cwd ?? args.project, sessionId: session ?? args.session, levels, model: args.model, agent: 'claude-code' })
}

function hookEntry(hookCmd, matcher) {
  return matcher === undefined ? { hooks: [{ type: 'command', command: hookCmd }] } : { matcher, hooks: [{ type: 'command', command: hookCmd }] }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** Replace this adapter's hook entries while keeping user hooks intact. */
function mergeHooks(settings, hookCommandFor, events) {
  settings.hooks = settings.hooks ?? {}
  const marker = 'memex-claude/bin/cli.mjs'
  for (const [event, matcher] of events) {
    if (settings.hooks[event] !== undefined && !Array.isArray(settings.hooks[event])) throw new Error(`hooks.${event} must be an array`)
    const existing = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : []
    const kept = existing.flatMap((entry) => {
      if (!Array.isArray(entry?.hooks)) return [entry]
      const hooks = entry.hooks.filter((hook) => typeof hook?.command !== 'string' || !hook.command.includes(marker))
      return hooks.length > 0 ? [{ ...entry, hooks }] : []
    })
    kept.push(hookEntry(hookCommandFor(event), matcher))
    settings.hooks[event] = kept
  }
  return settings
}

function init() {
  const base = args.user ? resolve(process.env.HOME ?? process.env.USERPROFILE ?? process.cwd()) : args.project
  const profile = resolveModelProfile(args.model)
  const settingsPath = join(base, '.claude', 'settings.json')
  const mcpPath = join(base, args.user ? '.claude.json' : '.mcp.json')
  const claudeMdPath = args.user ? join(base, '.claude', 'CLAUDE.md') : join(base, 'CLAUDE.md')
  const nodeBin = process.execPath

  // Validate all 3 configuration files up front before mutating disk
  const mcp = readJsonObjectOrFallback(mcpPath, {})
  const settings = readJsonObjectOrFallback(settingsPath, {})
  const existingClaudeMd = readTextFollowSymlinkOrEmpty(claudeMdPath)

  if (mcp.mcpServers !== undefined && (mcp.mcpServers === null || typeof mcp.mcpServers !== 'object' || Array.isArray(mcp.mcpServers))) throw new Error(`${mcpPath}: mcpServers must be an object`)
  if (settings.hooks !== undefined && (settings.hooks === null || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) throw new Error(`${settingsPath}: hooks must be an object`)
  mcp.mcpServers = mcp.mcpServers ?? {}
  const previous = mcp.mcpServers.memex
  if (previous !== undefined && !Array.isArray(previous?.args)) throw new Error(`${mcpPath}: existing memex server is not managed by this adapter`)
  if (previous !== undefined && !previous.args.some((arg) => typeof arg === 'string' && arg.replaceAll('\\', '/').includes('memex-mcp/bin/server.mjs'))) throw new Error(`${mcpPath}: existing memex server is not managed by this adapter`)

  const baseMcpArgs = [
    MCP_SERVER,
    '--root', args.root,
    '--agent', 'claude-code',
    '--model', args.model,
    '--levels', levels.join(','),
    ...(args.session ? ['--session', args.session] : []),
    ...(args.user ? [] : ['--cwd', base]),
  ]
  const mergedMcp = mergeManagedMcpArgs(baseMcpArgs, previous?.args, {
    evidenceSearch: args.evidenceSearch,
    evidenceVerify: args.evidenceVerify,
    contextTools: args.contextTools,
  })

  mcp.mcpServers.memex = {
    ...previous,
    command: nodeBin,
    args: mergedMcp.args,
  }

  const hookCommandFor = (event) => `${shellQuote(nodeBin)} ${shellQuote(resolve(HERE, 'cli.mjs'))} hook ${event} --root ${shellQuote(args.root)} --project ${shellQuote(base)} --model ${shellQuote(args.model)} --levels ${shellQuote(levels.join(','))}${args.session ? ` --session ${shellQuote(args.session)}` : ''}${args.user ? ' --user' : ''}${mergedMcp.evidenceSearch ? ' --evidence-search' : ''}`

  mergeHooks(settings, hookCommandFor, [['SessionStart', undefined], ['UserPromptSubmit', undefined], ['PreCompact', 'manual|auto'], ['Stop', undefined], ['SessionEnd', undefined]])
  const manual = buildMemoryManual(profile, { agent: 'Claude Code', root: args.root, levels })
  const nextClaudeMd = upsertMarkedManualSection(existingClaudeMd, manual, claudeMdPath)

  writeJsonAtomicSync(mcpPath, mcp)
  writeJsonAtomicSync(settingsPath, settings)
  writeAtomicFileSync(claudeMdPath, nextClaudeMd, { tmpPrefix: '.memex-init' })

  console.log(`memex + Claude Code (${profile.id} profile) initialised in ${base}`)
  console.log(`  MCP server:    ${mcpPath} -> ${MCP_SERVER}`)
  console.log(`  Hooks:         ${settingsPath}`)
  console.log(`  Memory manual: ${claudeMdPath}`)
  console.log(`  Memory root:   ${args.root}`)
  console.log(`  Model profile: ${profile.id} (${profile.label})`)
  console.log(`  Evidence opts: search=${mergedMcp.evidenceSearch ? 'on' : 'off'}, verify=${mergedMcp.evidenceVerify ? 'on' : 'off'}, contextTools=${mergedMcp.contextTools ? 'on' : 'off'}`)
  console.log(`  Recommended:   ${RECOMMENDED_PROFILES['claude-code'].join(' · ')}`)
  if (levels.includes('l2') && !args.session) {
    console.log('  Note: hooks bridge unambiguous single-session L2 automatically; concurrent private sessions stay isolated unless --session is explicitly shared.')
  }
  console.log('Next: restart Claude Code in this project; run `claude` once and approve')
  console.log('      the MCP server when prompted, or check with `claude mcp list`.')
}

function emitHook(eventName, additionalContext) {
  if (!additionalContext) return
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } })}\n`)
}

async function hook() {
  const eventName = args._[1] ?? 'session-start'
  const event = { SessionStart: 'session-start', UserPromptSubmit: 'user-prompt', PreCompact: 'pre-compact', Stop: 'stop', SessionEnd: 'session-end' }[eventName] ?? eventName
  let payload = {}
  try {
    const input = readFileSync(0, 'utf8')
    if (input.trim().length > 0) payload = JSON.parse(input)
  } catch {
    payload = {}
  }
  const cwd = args.user ? (process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd()) : args.project
  const session = args.session ?? payload.session_id
  const clientSession = payload.session_id || session
  const engine = engineFor(cwd, session)
  try {
    if (event === 'session-end') {
      if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
        try {
          unregisterActiveClientSession({
            root: args.root,
            workspaceKey: engine.workspaceKey,
            sessionId: payload.session_id,
          })
        } catch {
          // Best-effort lease cleanup.
        }
      }
      return
    }

    if (levels.includes('l2') && typeof payload.session_id === 'string' && payload.session_id.trim()) {
      try {
        registerActiveClientSession({
          root: args.root,
          workspaceKey: engine.workspaceKey,
          sessionId: payload.session_id,
          agent: 'claude-code',
        })
      } catch {
        // Best-effort lease registration.
      }
    }

    if (event === 'session-start') {
      const facets = engine.store.facets({ workspaceKey: engine.workspaceKey, scopes: engine.scopes, sessionId: engine.sessionId })
      if ((facets.hotCount ?? 0) + (facets.coldCount ?? 0) === 0) return
      emitHook('SessionStart', buildCatalogInjection(engine.profile, 'Earlier context is available. Relevant previews may be recalled automatically; use memory_search when needed.'))
      return
    }
    if (event === 'user-prompt') {
      const prompt = String(payload.prompt ?? '')
      if (prompt.trim().length < 8) return
      const recallLimit = engine.profile.maxSearchResults ?? 8
      const result = engine.search({
        query: prompt,
        limit: Math.min(100, Math.max(32, recallLimit * 4)),
        evidenceSearch: args.evidenceSearch === true,
      })
      const hits = result.hits.filter((card) => !(card.provenance?.source === 'claude-stop' && card.provenance?.sourceSession === clientSession)).slice(0, recallLimit)
      if (hits.length === 0) return
      emitHook('UserPromptSubmit', buildRecallInjection(engine.profile, hits))
      return
    }
    if (event === 'pre-compact') {
      const transcriptPath = payload.transcript_path
      if (typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) return
      if (!levels.includes('l2') || typeof payload.session_id !== 'string' || !payload.session_id) {
        console.error('memex-claude: transcript archive skipped: a client session id and L2 are required; the source transcript was left in place')
        return
      }
      const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(transcriptPath))
      const digest = sha256Hex(raw)
      const parts = splitUtf16SurrogateSafe(raw, MEMORY_TEXT_LIMITS.body)
      const privateEngine = payload.session_id === session ? engine : engineFor(cwd, payload.session_id)
      try {
        for (const [index, body] of parts.entries()) {
          const id = `mem_${sha256Hex(`claude-precompact\0${privateEngine.workspaceKey}\0${payload.session_id}\0${digest}\0${index}`).slice(0, 10)}`
          const existing = privateEngine.store.get(id)
          if (existing !== undefined) {
            if (existing.workspaceKey !== privateEngine.workspaceKey || existing.scope !== 'session' || existing.sessionId !== payload.session_id || existing.body !== body || existing.provenance?.source !== 'claude-precompact') throw new Error('memory: transcript archive id already belongs to a different record')
            continue
          }
          privateEngine.write({
            id, kind: 'episode', scope: 'session', trust: 'untrusted',
            title: `Claude Code transcript ${payload.session_id.slice(0, 8)} · part ${index + 1}/${parts.length}`,
            summary: body.slice(0, 900).replace(/\s+/g, ' ').trim(),
            useWhen: 'read when recovering context that Claude Code compacted or when earlier turns matter',
            body, status: 'open',
            tags: { 'claude-code': ['compaction', String(payload.trigger ?? 'auto')] },
            provenance: { source: 'claude-precompact', sourceSession: payload.session_id, sha256: digest, part: index + 1, parts: parts.length },
          })
        }
        const trimmedRaw = raw.trim()
        if (
          parts.length <= 4
          && (trimmedRaw.startsWith('{') || /^(?:User|Assistant|System|Tool)\s*:/im.test(trimmedRaw))
        ) {
          try {
            captureCompactionBoundary(privateEngine, {
              rawTranscript: raw,
              sessionId: payload.session_id,
              trigger: String(payload.trigger ?? 'auto'),
              sourceLabel: 'claude-precompact-continuity',
            })
          } catch {
            // Preserve verbatim parts even if structured continuity extraction encounters capacity limits.
          }
        }
      } finally { if (privateEngine !== engine) privateEngine.close() }
      return
    }
    if (event === 'stop') {
      const answer = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message.trim() : ''
      if (typeof clientSession !== 'string' || !clientSession || answer.length < 32) return
      if (/^(?:i (?:cannot|can't|am unable to) (?:help|assist)\b|(?:抱歉[，, ]*)?我(?:无法|不能)(?:帮助|协助))/i.test(answer)) return
      if (containsSensitive(answer)) return
      const marker = '\n… (assistant answer clipped at the memory body limit)'
      const body = clipUtf16WithSuffix(answer, MEMORY_TEXT_LIMITS.body, marker)
      const digest = sha256Hex(`claude-stop\0${engine.workspaceKey}\0${session}\0${clientSession}\0${body}`)
      const id = `mem_${digest.slice(0, 10)}`
      const existing = engine.store.get(id)
      if (existing !== undefined) {
        if (existing.workspaceKey !== engine.workspaceKey || existing.body !== body || existing.provenance?.sourceSession !== clientSession) {
          throw new Error('memory: automatic checkpoint id already belongs to a different record')
        }
        return
      }
      const firstLine = body.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '').trim() ?? 'Assistant response'
      engine.write({
        id, kind: 'episode', title: `Claude Code: ${firstLine.slice(0, 120)}`,
        summary: body.replace(/\s+/g, ' ').slice(0, 900),
        useWhen: 'Earlier assistant response; verify decisions against current source and tests.',
        body, trust: 'untrusted', status: 'active',
        provenance: { source: 'claude-stop', sourceSession: clientSession },
      })
      return
    }
  } finally {
    engine.close()
  }
}

function status() {
  const engine = engineFor(args.project, args.session)
  try {
    console.log(JSON.stringify(engine.stats(), null, 2))
  } finally {
    engine.close()
  }
}

function printManual() {
  console.log(buildMemoryManual(resolveModelProfile(args.model), { agent: 'Claude Code', root: args.root, levels }))
}

if (args.help || command === undefined || command === 'help') {
  console.log(`memex-claude ${VERSION}`)
  console.log('Commands: init | hook <event> | status | print-manual')
  console.log('Options: [--project DIR] [--user] [--root DIR] [--model ID] [--levels l2,l3] [--session ID] [--[no-]evidence-search] [--[no-]evidence-verify] [--[no-]context-tools]')
  console.log(`Recommended --model values: ${RECOMMENDED_PROFILES['claude-code'].join(', ')}`)
  console.log('  init: MCP server + Claude Code hooks + CLAUDE.md manual (use --project DIR or --user)')
} else if (command === 'init') {
  init()
} else if (command === 'hook') {
  try { await hook() } catch (error) { console.error(`memex-claude hook failed: ${error instanceof Error ? error.message : String(error)}`) }
} else if (command === 'status') {
  status()
} else if (command === 'print-manual') {
  printManual()
} else {
  process.stderr.write(`memex-claude: unknown command "${command}"\n`)
  process.exit(2)
}
