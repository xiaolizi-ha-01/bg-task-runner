import { readdir, readFile, stat } from 'node:fs/promises'
import { win32 as path } from 'node:path'
import type { HostMethods } from 'orca/host'
import type { CommandConfig, Project, ProjectCommand, Slot, Source } from './protocol'

type Context = HostMethods['workspace.readContext']['result']
type Workspace = HostMethods['workspace.list']['result']['workspaces'][number]
type HostProject = HostMethods['project.list']['result']['projects'][number]

export const SLOTS = [1, 2, 3] as const
export const NO_WORKSPACE = '请先打开一个 Orca 工作区。'

function localWindowsPath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value)
}

function normalized(value: string): string {
  return path.normalize(value).replace(/[\\/]+$/, '').toLowerCase()
}

export function resolveProject(context: Context, workspaces: Workspace[], projects: HostProject[]) {
  const workspace = workspaces.find((item) => item.id === context?.workspaceId)
  if (!context?.workspaceId) return { project: null, message: NO_WORKSPACE }
  if (!workspace) return { project: null, message: '找不到当前工作区目录，请重新选择工作区。' }

  const record = workspace.projectId ? projects.find((item) => item.id === workspace.projectId) : undefined
  const host = workspace.hostId ?? record?.hostId
  if (process.platform !== 'win32' || (host && host !== 'local') || !localWindowsPath(workspace.path)) {
    return { project: null, message: '后台任务仅支持本机 Windows 工作区。请切换到本机目录后再运行。' }
  }

  const root = record && (!record.hostId || record.hostId === 'local') && localWindowsPath(record.path)
    ? record.path
    : workspace.path
  const project: Project = {
    key: workspace.projectId || normalized(root),
    name: record?.name || workspace.project || context.displayName || workspace.name,
    path: workspace.path,
    root
  }
  return { project, message: '' }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function parseCommand(value: unknown): CommandConfig | null {
  const item = record(value)
  if (!item) return null
  const { id, name, command, cwd, shell, env, slot } = item
  if (typeof id !== 'string' || !id.trim() || id.length > 256 ||
      typeof name !== 'string' || !name.trim() || name.length > 256 ||
      typeof command !== 'string' || !command.trim() || command.length > 12000 ||
      (cwd !== undefined && typeof cwd !== 'string') ||
      (shell !== undefined && shell !== 'cmd' && shell !== 'powershell') ||
      (slot !== undefined && slot !== 1 && slot !== 2 && slot !== 3)) return null
  const variables = env === undefined ? undefined : record(env)
  if (variables === null || (variables && Object.entries(variables).some(([key, val]) =>
    !key || /[=\0]/.test(key) || typeof val !== 'string' || val.includes('\0')
  ))) return null

  return {
    id: id.trim(), name: name.trim(), command: command.trim(),
    ...(typeof cwd === 'string' && cwd.trim() ? { cwd: cwd.trim() } : {}),
    ...(shell ? { shell } : {}),
    ...(variables ? { env: variables as Record<string, string> } : {}),
    ...(slot ? { slot } : {})
  }
}

export function commandArray(value: unknown): CommandConfig[] {
  return Array.isArray(value) ? value.map(parseCommand).filter((item) => item !== null) : []
}

function yamlScalar(raw: string): string {
  if (raw.startsWith('"')) {
    const quoted = raw.match(/^"(?:[^"\\]|\\.)*"/)?.[0]
    if (!quoted) return ''
    try { return JSON.parse(quoted) } catch { return '' }
  }
  if (raw.startsWith("'")) {
    const quoted = raw.match(/^'(?:[^']|'')*'/)?.[0]
    return quoted?.slice(1, -1).replace(/''/g, "'") ?? ''
  }
  return raw.replace(/(?:^|\s+)#.*$/, '').trimEnd()
}

// shortcut: supports the block sequence used by quickCommands, extend only if other YAML shapes are needed.
function yamlCommands(text: string): CommandConfig[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^quickCommands:[ \t]*(?:#.*)?$/.test(line))
  if (start < 0) return []

  const entries: Record<string, string>[] = []
  let itemIndent: number | undefined
  let fieldIndent = 0
  let current: Record<string, string> | undefined
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    const item = line.match(/^ *- +/)
    if (item && (itemIndent === undefined || indent === itemIndent)) {
      itemIndent = indent
      fieldIndent = item[0].length
      current = {}
      entries.push(current)
    } else if (indent === 0) {
      break
    } else if (!current || indent !== fieldIndent) {
      continue
    }

    const field = line.slice(fieldIndent).match(/^(id|label|name|action|kind|type|command):[ \t]*(.*)$/)
    if (!field || !current) continue
    const [, key, raw] = field
    if (!/^[|>][-+]?(?:\s+#.*)?$/.test(raw)) {
      current[key] = yamlScalar(raw)
      continue
    }

    const block: string[] = []
    while (i + 1 < lines.length && (!lines[i + 1].trim() ||
      lines[i + 1].length - lines[i + 1].trimStart().length > fieldIndent)) {
      block.push(lines[++i])
    }
    const margin = block.find((part) => part.trim())?.match(/^ */)?.[0].length ?? 0
    const body = block.map((part) => part.slice(margin)).join('\n').trimEnd()
    current[key] = raw.startsWith('>') ? body.replace(/(?<=\S)\n(?=\S)/g, ' ') : body
  }

  return commandArray(entries.filter((item) => {
    const type = item.action ?? item.kind ?? item.type
    return !type || type === 'terminal' || type === 'terminal-command'
  }).map((item) => ({
    id: item.id || 'quick:' + (item.label || item.name),
    name: item.label || item.name,
    command: item.command
  })))
}

async function optionalText(file: string): Promise<string | null> {
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    if (info.size > 1024 * 1024) throw new Error('文件超过 1 MiB')
    return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

const workspaceToken = '$' + '{workspaceDir}'
const preferred = ['build', 'package', 'build:win', 'build:factory', 'typecheck', 'test', 'test:node', 'lint']
const interactiveNpm = /(^|[.:-])(dev|start|watch|serve|preview)([.:-]|$)/i
const lifecycleNpm = /^(preinstall|install|postinstall|prepare|prepublish|prepublishOnly)$/i
const interactiveScript = /make_prompt|cmd_prompt|运行工具|open_shell|(^|[-_.\s])(prompt|shell|dev|start|launch)([-_.\s]|$)/i

function scriptRank(name: string): number {
  const index = preferred.indexOf(name)
  return index < 0 ? preferred.length : index
}

async function isFile(file: string) {
  return stat(file).then((info) => info.isFile(), () => false)
}

function vscodeCommands(text: string): CommandConfig[] {
  const withoutComments = text.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => token.startsWith('"') ? token : ' ')
  const json = withoutComments.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g,
    (token) => token === ',' ? '' : token)
  const value = record(JSON.parse(json))
  if (!Array.isArray(value?.tasks)) return []
  const sharedOptions = record(value.options)
  const windowsPath = (part: string) => part.replaceAll('$' + '{workspaceFolder}', workspaceToken)
  const tasks: CommandConfig[] = []
  for (const entry of value.tasks) {
    const base = record(entry)
    const task = { ...base, ...record(base?.windows) }
    const { label, type, command, args } = task
    if (typeof label !== 'string' || typeof command !== 'string' || !command.trim() ||
        (type !== 'shell' && type !== 'process') || task.isBackground === true) continue
    if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) continue
    const options = { ...sharedOptions, ...record(base?.options), ...record(task.options) }
    const executable = record(options.shell)?.executable
    const shell = type === 'process' || (typeof executable === 'string' && /(?:powershell|pwsh)(?:\.exe)?$/i.test(executable))
      ? 'powershell' : 'cmd'
    const quote = (part: string) => shell === 'powershell'
      ? "'" + part.replaceAll("'", "''") + "'"
      : '"' + part.replaceAll('"', '""') + '"'
    const script = type === 'process' || args?.length
      ? (shell === 'powershell' ? '& ' : '') + [command, ...(args ?? [])].map(quote).join(' ')
      : command
    const vars = record(options.env)
    const env = vars ? Object.fromEntries(Object.entries(vars).map(([key, val]) =>
      [key, typeof val === 'string' ? windowsPath(val) : val])) : undefined
    const item = parseCommand({
      id: 'vscode:' + label, name: label, command: windowsPath(script), shell, env,
      cwd: typeof options.cwd === 'string' ? windowsPath(options.cwd) : undefined
    })
    if (item) tasks.push(item)
  }
  return tasks
}

export async function discoverCommands(
  project: Project,
  privateCommands: CommandConfig[],
  hiddenIds: readonly string[] = []
) {
  const commands: ProjectCommand[] = []
  const warnings: string[] = []
  const hidden = new Set(hiddenIds)
  const privateById = new Map(privateCommands.map((item) => [item.id, item]))
  const consumedPrivate = new Set<string>()
  const ids = new Set<string>()
  const signatures = new Set<string>()
  type BucketEntry = { item: CommandConfig; source: Source }
  const configEntries: BucketEntry[] = []
  const autoEntries: BucketEntry[] = []

  function pushBucket(bucket: BucketEntry[], items: CommandConfig[], source: Source) {
    for (const item of items) bucket.push({ item, source })
  }

  function addEntry(raw: CommandConfig, rawSource: Source, allowOverride: boolean) {
    if (allowOverride && hidden.has(raw.id)) return
    const overridden = allowOverride ? privateById.get(raw.id) : undefined
    const item = overridden ?? raw
    const source: Source = overridden ? '插件私有配置' : rawSource
    if (overridden) consumedPrivate.add(raw.id)
    const signature = JSON.stringify([
      item.command, item.cwd ?? '.', item.shell ?? 'powershell',
      Object.entries(item.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
    ])
    if (ids.has(item.id) || signatures.has(signature)) return
    commands.push({ ...item, source })
    ids.add(item.id)
    signatures.add(signature)
  }

  async function readConfig(
    bucket: BucketEntry[],
    root: string,
    file: string,
    source: Source,
    load: (text: string) => CommandConfig[]
  ) {
    try {
      const text = await optionalText(path.join(root, file))
      if (text !== null) pushBucket(bucket, load(text), source)
    } catch (error) {
      warnings.push(path.join(root, file) + ' 读取失败 · ' + (error as Error).message)
    }
  }

  const roots = normalized(project.path) === normalized(project.root) ? [project.path] : [project.path, project.root]
  for (const root of roots) {
    await readConfig(configEntries, root, '.orca-bg.json', '.orca-bg.json', (text) => {
      const value = record(JSON.parse(text))?.commands
      if (!Array.isArray(value)) throw new Error('需要 commands 数组')
      const parsed = commandArray(value)
      if (parsed.length !== value.length) warnings.push('.orca-bg.json 中有格式无效的命令，已跳过。')
      return parsed
    })
  }
  for (const root of roots) await readConfig(configEntries, root, 'orca.yaml', 'orca.yaml', yamlCommands)

  let entries: string[] = []
  try {
    entries = await readdir(project.path)
  } catch (error) {
    warnings.push(project.path + ' 读取失败 · ' + (error as Error).message)
  }

  for (const sdk of entries.filter((name) => /^sdk$/i.test(name))) {
    const tools = path.join(sdk, 'tools', 'utils')
    if (!(await isFile(path.join(project.path, sdk, 'Makefile'))) ||
        !(await isFile(path.join(project.path, tools, 'make.exe')))) continue
    const env = { PATH: workspaceToken + '\\' + tools + ';C:\\Windows\\System32;${env:PATH}' }
    pushBucket(autoEntries, [
      { id: 'firmware:build', name: '编译固件', command: '"' + workspaceToken + '\\' + tools + '\\make.exe"', cwd: sdk, shell: 'cmd', env },
      { id: 'firmware:clean', name: '清理构建', command: 'make.exe clean', cwd: sdk, shell: 'cmd', env }
    ], '固件工程')
    break
  }

  await readConfig(autoEntries, project.path, 'package.json', 'package.json', (text) => {
    const scripts = record(record(JSON.parse(text))?.scripts)
    const names = Object.keys(scripts ?? {}).filter((name) =>
      typeof scripts?.[name] === 'string' && /^[\w][\w.:-]*$/.test(name) &&
      !interactiveNpm.test(name) && !lifecycleNpm.test(name)
    ).sort((a, b) => scriptRank(a) - scriptRank(b))
    return names.map((name) => ({ id: 'npm:' + name, name, command: 'npm run ' + name, shell: 'cmd' as const }))
  })

  const scripts = entries.filter((file) => /\.(bat|cmd|ps1)$/i.test(file) && !interactiveScript.test(path.parse(file).name))
    .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' }))
  const rootCommands: CommandConfig[] = []
  for (const file of scripts) {
    if (!(await isFile(path.join(project.path, file)))) continue
    const shell = /\.ps1$/i.test(file) ? 'powershell' : 'cmd'
    const target = shell === 'powershell' ? file.replace(/[$\x60]/g, (char) => '\x60' + char) : file
    const command = (shell === 'powershell' ? '& ' : 'call ') + '".\\' + target + '"'
    rootCommands.push({ id: file, name: path.parse(file).name, command, shell })
    if (rootCommands.length === 12) break
  }
  pushBucket(autoEntries, rootCommands, '项目脚本')

  await readConfig(autoEntries, project.path, '.vscode/tasks.json', 'VS Code 任务', vscodeCommands)
  if (await isFile(path.join(project.path, 'Makefile'))) {
    pushBucket(autoEntries, [{ id: 'Makefile', name: 'Makefile', command: 'make', shell: 'cmd' }], '构建文件')
  }
  if (await isFile(path.join(project.path, 'CMakeLists.txt'))) {
    pushBucket(autoEntries, [{ id: 'cmake:build', name: 'CMake 构建', command: 'cmake --build build', shell: 'cmd' }], '构建文件')
  }
  if (await isFile(path.join(project.path, 'Cargo.toml'))) {
    pushBucket(autoEntries, [
      { id: 'cargo:build', name: 'Cargo 构建', command: 'cargo build', shell: 'cmd' },
      { id: 'cargo:test', name: 'Cargo 测试', command: 'cargo test', shell: 'cmd' }
    ], '构建文件')
  }
  const hasTests = await stat(path.join(project.path, 'tests')).then((info) => info.isDirectory(), () => false)
  await readConfig(autoEntries, project.path, 'pyproject.toml', '构建文件', (text) =>
    hasTests || /^\s*\[tool\.pytest(?:\.[^\]\r\n]+)?\]/m.test(text)
      ? [{ id: 'pytest', name: 'pytest', command: 'pytest', shell: 'cmd' }] : [])

  const autoIds = new Set(autoEntries.map((entry) => entry.item.id))
  for (const { item, source } of configEntries) addEntry(item, source, true)
  for (const item of privateCommands) {
    if (!consumedPrivate.has(item.id) && !autoIds.has(item.id)) addEntry(item, '插件私有配置', false)
  }
  for (const { item, source } of autoEntries) {
    if (source === 'package.json' && !privateById.has(item.id)) {
      const configuredHere = commands.some((existing) => !existing.cwd && !Object.keys(existing.env ?? {}).length && existing.command === item.command)
      if (configuredHere) continue
    }
    addEntry(item, source, true)
  }

  const assigned = new Set<Slot>()
  for (const command of commands) {
    if (!command.slot || assigned.has(command.slot)) continue
    command.shortcut = command.slot
    assigned.add(command.slot)
  }
  const unassigned = commands.filter((command) => !command.slot)
  for (const slot of SLOTS) {
    if (assigned.has(slot)) continue
    const command = unassigned.shift()
    if (command) command.shortcut = slot
  }
  return { commands, warnings }
}
