export type Slot = 1 | 2 | 3
export type Shell = 'powershell' | 'cmd'
export type Source = '.orca-bg.json' | 'orca.yaml' | '插件私有配置' | '固件工程' | 'package.json' | '项目脚本' | '构建文件' | 'VS Code 任务'
export const BAR_COUNT = 7
export const BAR_SLOTS = [1, 2, 3, 4, 5, 6, 7] as const

export type PinEdit =
  | { kind: 'pin' | 'unpin'; id: string }
  | { kind: 'move'; id: string; direction: -1 | 1 }
  | { kind: 'auto' | 'clear' }

export type CommandConfig = {
  id: string
  name: string
  command: string
  cwd?: string
  shell?: Shell
  env?: Record<string, string>
  slot?: Slot
}

export type ProjectCommand = CommandConfig & { source: Source; shortcut?: Slot }
export type Project = { key: string; name: string; path: string; root: string }

export type Task = {
  id: string
  name: string
  path: string
  projectName: string
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  status: 'running' | 'success' | 'failure' | 'stopped'
  viewed: boolean
}

export type Snapshot = {
  project: Project | null
  message: string
  warnings: string[]
  commands: ProjectCommand[]
  privateCommands: CommandConfig[]
  hiddenCount: number
  barIds: string[]
  autoBar: boolean
  autoClean: boolean
  tasks: Task[]
}

export type LogPage = { text: string; olderBefore: number | null; dropped: number }
export type ActionResult = { message?: string }

declare module 'orca' {
  interface PluginRequests {
    'bg.snapshot': { output: Snapshot }
    'bg.run': { input: { projectKey: string; path: string; id: string }; output: ActionResult }
    'bg.stop': { input: { id: string }; output: ActionResult }
    'bg.log': { input: { id: string; before?: number }; output: LogPage }
    'bg.viewed': { input: { id: string }; output: ActionResult }
    'bg.destroy': { input: { id: string }; output: ActionResult }
    'bg.clean': { output: ActionResult }
    'bg.panelClosed': { output: ActionResult }
    'bg.watchPanel': { output: { renew: boolean } }
    'bg.save': { input: { projectKey: string; command: CommandConfig; pin?: boolean }; output: ActionResult }
    'bg.delete': { input: { projectKey: string; id: string }; output: ActionResult }
    'bg.hide': { input: { projectKey: string; id: string }; output: ActionResult }
    'bg.restoreHidden': { input: { projectKey: string }; output: ActionResult }
    'bg.pins': { input: { projectKey: string; path: string; edit: PinEdit }; output: ActionResult }
  }

  interface PluginPanelEvents {
    'bg.changed': { state?: boolean; log?: string }
  }
}
