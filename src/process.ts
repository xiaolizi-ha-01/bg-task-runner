import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { availableParallelism, cpus } from 'node:os'
import { win32 as path } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { CommandConfig, Project } from './protocol'

const MAX_LINE = 4000
const LOG_PAGE = 12000
const windowsRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const system32 = path.join(windowsRoot, 'System32')
const workspaceToken = '$' + '{workspaceDir}'
const commandVariable = 'ORCA_BACKGROUND_TASK_COMMAND'

function windowsDefaults(): Record<string, string> {
  if (process.platform !== 'win32') return {}
  const cores = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length
  const arch = process.arch === 'arm64' ? 'ARM64' : process.arch === 'ia32' ? 'x86' : 'AMD64'
  return {
    OS: 'Windows_NT',
    SystemRoot: windowsRoot,
    windir: windowsRoot,
    ComSpec: path.join(system32, 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    NUMBER_OF_PROCESSORS: String(Math.max(1, cores || 1)),
    PROCESSOR_ARCHITECTURE: arch
  }
}

export function buildSpawnEnv(project: Project, overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const keyMap = new Map(Object.keys(env).map((key) => [key.toUpperCase(), key]))
  for (const [key, value] of Object.entries(windowsDefaults())) {
    const existing = keyMap.get(key.toUpperCase())
    if (!existing || !env[existing]) {
      env[existing ?? key] = value
      keyMap.set(key.toUpperCase(), existing ?? key)
    }
  }
  const baseEnv = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const expand = (value: string) => value.replace(/\$\{(?:workspaceDir|env:([^}]+))\}/g,
    (_token, name: string | undefined) => name === undefined ? project.path : baseEnv.get(name.toUpperCase()) ?? '')
  for (const [key, value] of Object.entries(overrides ?? {})) {
    const originalKey = keyMap.get(key.toUpperCase()) ?? key
    env[originalKey] = expand(value)
    keyMap.set(key.toUpperCase(), originalKey)
  }
  return env
}
const powershellPrelude = [
  '[Console]::OutputEncoding = $OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '$bgCommand = [scriptblock]::Create($env:' + commandVariable + ')',
  'Remove-Item Env:' + commandVariable,
  '$global:LASTEXITCODE = 0',
  '& $bgCommand',
  '$bgOk = $?',
  'if ($global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE }',
  'if (-not $bgOk) { exit 1 }'
].join('; ')

export function spawnTask(project: Project, config: CommandConfig): ChildProcess {
  const env = buildSpawnEnv(project, config.env)
  const baseEnv = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const expand = (value: string) => value.replace(/\$\{(?:workspaceDir|env:([^}]+))\}/g,
    (_token, name: string | undefined) => name === undefined ? project.path : baseEnv.get(name.toUpperCase()) ?? '')
  const cwd = config.cwd ? path.resolve(project.path, expand(config.cwd)) : project.path
  const command = config.command.replaceAll(workspaceToken, () => project.path)
  const options = { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] as const }
  if (config.shell === 'cmd') {
    return spawn(path.join(system32, 'cmd.exe'), ['/d', '/s', '/c', '"chcp 65001 >nul & ' + command + '"'], {
      ...options, stdio: [...options.stdio], windowsVerbatimArguments: true
    })
  }
  env[commandVariable] = command
  return spawn(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', powershellPrelude
  ], { ...options, stdio: [...options.stdio] })
}

export function streamLines(stream: Readable | null, line: (value: string) => void) {
  if (!stream) return
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const gb18030 = new TextDecoder('gb18030')
  const rawLimit = MAX_LINE * 3
  let pending: Buffer[] = []
  let bytes = 0
  let overflow = false
  function append(value: Buffer) {
    const size = Math.min(rawLimit - bytes, value.length)
    if (size) pending.push(value.subarray(0, size))
    bytes += size
    if (value.length > size) overflow = true
  }
  function flush() {
    const raw = Buffer.concat(pending, bytes)
    let decoded: string
    try {
      decoded = utf8.decode(raw)
    } catch {
      // Legacy Windows tools or scripts setting CP936/GBK emit non-UTF-8 bytes in both cmd and PowerShell.
      decoded = !overflow ? gb18030.decode(raw) : raw.toString('utf8')
    }
    decoded = decoded.replace(/\r$/, '')
    line(decoded.slice(0, MAX_LINE) + (overflow || decoded.length > MAX_LINE ? '…' : ''))
    pending = []
    bytes = 0
    overflow = false
  }
  stream.on('data', (chunk: Buffer) => {
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      append(chunk.subarray(start, end))
      flush()
      start = end + 1
    }
    append(chunk.subarray(start))
  })
  stream.on('end', () => { if (bytes || overflow) flush() })
}

export class TaskLog {
  private readonly lines: string[]
  private count = 0

  constructor(private readonly limit: number) {
    this.lines = new Array<string>(limit)
  }

  append(line: string) {
    this.lines[this.count % this.limit] = line.slice(0, MAX_LINE + 1)
    this.count++
  }

  page(before?: number) {
    const dropped = Math.max(0, this.count - this.limit)
    const end = Number.isSafeInteger(before) ? Math.min(before!, this.count) : this.count
    const past = end <= dropped && before !== undefined
    const lines: string[] = []
    let bytes = 0
    let index = past ? Math.min(this.count, dropped + 1) : end
    while (index > dropped) {
      const line = this.lines[(index - 1) % this.limit]
      const size = Buffer.byteLength(line) + 1
      if (lines.length && bytes + size > LOG_PAGE) break
      lines.push(line)
      bytes += size
      index--
    }
    return { text: lines.reverse().join('\n'), olderBefore: index > dropped ? index : null, dropped }
  }
}

export function stopTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(path.join(system32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, timeout: 1700
    }, (error) => error ? reject(error) : resolve())
  })
}

const PLUGIN_ID = 'bg-task-runner'
let cachedPluginKey: string | undefined

export function inferPluginKeyFromPath(filePath: string): string | undefined {
  const segments = filePath.replace(/\\/g, '/').split('/')
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i]
    if (/^[a-z0-9][a-z0-9._-]*\.bg-task-runner$/i.test(segment)) return segment
  }
  return undefined
}

export function selectPluginKey(plugins: unknown): string | undefined {
  if (!Array.isArray(plugins)) return undefined
  const matches = plugins.filter((item): item is { pluginKey: string; status?: string; isDev?: boolean } =>
    Boolean(item && typeof item === 'object' && typeof (item as { pluginKey?: unknown }).pluginKey === 'string' &&
      (item as { pluginKey: string }).pluginKey.endsWith('.' + PLUGIN_ID))
  )
  return (matches.find((item) => item.status === 'running') ?? matches[0])?.pluginKey
}

function execOrcaJson(cli: string, args: string[], timeout = 3500): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(cli, args, { windowsHide: true, timeout }, (error, stdout) => {
      if (!error) {
        try { return resolve(JSON.parse(stdout)) } catch { return resolve(undefined) }
      }
      try {
        const code = JSON.parse(stdout)?.error?.code
        if (typeof code === 'string') return reject(new Error(code))
      } catch {
        // The executable may have failed before it produced JSON.
      }
      reject(error)
    })
  })
}

async function resolvePluginKey(cli: string): Promise<string> {
  if (cachedPluginKey) return cachedPluginKey
  const fromEnv = process.env.ORCA_PLUGIN_KEY?.trim()
  if (fromEnv) {
    cachedPluginKey = fromEnv
    return fromEnv
  }
  try {
    const fromPath = inferPluginKeyFromPath(fileURLToPath(import.meta.url))
    if (fromPath) {
      cachedPluginKey = fromPath
      return fromPath
    }
  } catch {
    // Ignore invalid module URL in synthetic test runners.
  }
  try {
    const listed = await execOrcaJson(cli, ['plugin', 'list', '--json'], 3500) as { result?: { plugins?: unknown } } | undefined
    const found = selectPluginKey(listed?.result?.plugins)
    if (found) {
      cachedPluginKey = found
      return found
    }
  } catch {
    // Fall through to local default.
  }
  return 'local.' + PLUGIN_ID
}

export async function openTasksPanel(): Promise<void> {
  const configured = process.env.ORCA_CLI_COMMAND?.trim().replace(/^"(.*)"$/, '$1')
  const installed = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  const cli = configured || (existsSync(installed) ? installed : 'orca.exe')
  const pluginKey = await resolvePluginKey(cli)
  try {
    await execOrcaJson(cli, ['plugin', 'open', pluginKey, '--panel', 'tasks', '--json'])
  } catch (error) {
    cachedPluginKey = undefined
    const refreshed = await resolvePluginKey(cli)
    if (refreshed !== pluginKey) {
      await execOrcaJson(cli, ['plugin', 'open', refreshed, '--panel', 'tasks', '--json'])
      return
    }
    throw error
  }
}
