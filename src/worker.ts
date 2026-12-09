import { createHash, randomUUID } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import type { HostMethods } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { commandArray, discoverCommands, parseCommand, resolveProject, SLOTS } from './project'
import { openTasksPanel, spawnTask, stopTree, streamLines, TaskLog } from './process'
import { BAR_COUNT, BAR_SLOTS, type ActionResult, type CommandConfig, type Project, type ProjectCommand, type Snapshot, type Task } from './protocol'

type RunningTask = {
  info: Task
  projectKey: string
  commandId: string
  log: TaskLog
  child?: ChildProcess
  stop?: Promise<ActionResult>
  changedLog: boolean
}

function storageKey(kind: 'commands' | 'last' | 'pins' | 'hidden', projectKey: string) {
  return 'bg.' + kind + '.' + createHash('sha256').update(projectKey).digest('hex')
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
const seconds = (ms: number) => Math.floor(Math.max(ms, 0) / 1000) + ' 秒'
const truncate = (text: string, limit: number) => text.length <= limit ? text : text.slice(0, limit - 1) + '…'

function shortcutTooltip(command: ProjectCommand) {
  const footer = '\n' + (command.shortcut ? 'Alt+Shift+' + command.shortcut + '\n' : '') + command.source
  const title = truncate(command.name, 256 - footer.length - 3)
  return title + '\n' + truncate(command.command, 255 - title.length - footer.length) + footer
}
let shutdown: (() => Promise<void>) | undefined

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const tasks = new Map<string, RunningTask>()
  const running = new Map<string, RunningTask>()
  const last = new Map<string, CommandConfig>()
  const watchers = new Set<() => void>()
  let ending = false
  let logTimer: ReturnType<typeof setTimeout> | undefined
  let barTimer: ReturnType<typeof setInterval> | undefined
  let previousBar = ''
  const previousShortcuts = new Map<string, string>()
  let barProject: Project | null = null
  let barCommands: ProjectCommand[] = []
  let shortcutRevision = 0
  let configurationWrites = Promise.resolve()

  function report(error: unknown) {
    orca.log(reason(error))
  }

  function notify(title: string, body?: string) {
    return orca.host.call('notifications.show', { title, ...(body ? { body } : {}) }).catch(report)
  }

  function updateBar() {
    if (ending) return
    let failed = 0
    let succeeded = 0
    for (const { info } of tasks.values()) {
      if (info.viewed) continue
      if (info.status === 'failure') failed++
      if (info.status === 'success') succeeded++
    }

    const active = running.values().next().value
    const value = running.size > 1 ? { text: '⏳ 运行中 ' + running.size, tone: 'accent' as const }
      : active ? { text: '⏳ ' + active.info.name.slice(0, 48) + ' ' + seconds(Date.now() - active.info.startedAt), tone: 'accent' as const }
      : failed ? { text: '✕ 失败 ' + failed, tone: 'danger' as const }
      : succeeded ? { text: '✓ 待查看 ' + succeeded, tone: 'success' as const }
      : { text: '后台任务', tone: 'neutral' as const }
    if (value.text === previousBar) return
    previousBar = value.text
    void orca.host.call('statusBar.update', { id: 'bg-tasks-status', ...value }).catch((error) => {
      if (previousBar === value.text) previousBar = ''
      report(error)
    })
  }

  function changed() {
    if (ending) return
    orca.panels.post('bg.changed', { state: true })
    if (running.size === 1 && !barTimer) barTimer = setInterval(updateBar, 1000)
    if (running.size === 0 && barTimer) {
      clearInterval(barTimer)
      barTimer = undefined
    }
    updateBar()
    void updateShortcuts()
  }

  async function updateShortcuts() {
    if (ending) return
    const active = barProject && running.get(barProject.key)
    await Promise.all(BAR_SLOTS.map(async (slot) => {
      const id = 'bg-bar-' + slot
      const command = barCommands[slot - 1]
      const isRunning = active && active.info.path === barProject?.path && active.commandId === command?.id
      const value: HostMethods['statusBar.update']['params'] = command ? {
        id, visible: true, text: Array.from(command.name).slice(0, 14).join(''),
        icon: isRunning ? 'activity' : 'play', tone: isRunning ? 'accent' : 'neutral',
        tooltip: shortcutTooltip(command)
      } : { id, visible: false }
      const serialized = JSON.stringify(value)
      if (previousShortcuts.get(id) === serialized) return
      previousShortcuts.set(id, serialized)
      try {
        await orca.host.call('statusBar.update', value)
      } catch (error) {
        if (previousShortcuts.get(id) === serialized) previousShortcuts.delete(id)
        report(error)
      }
    }))
  }

  async function refreshShortcuts() {
    const revision = ++shortcutRevision
    try {
      const { project } = await currentProject()
      const catalog = project ? await projectCatalog(project) : null
      if (ending || revision !== shortcutRevision) return
      barProject = project
      barCommands = catalog?.barIds.map((id) => catalog.commands.find((command) => command.id === id)!) ?? []
      await updateShortcuts()
    } catch (error) {
      report(error)
      if (!ending && revision === shortcutRevision) {
        barProject = null
        barCommands = []
        await updateShortcuts()
      }
    }
  }

  function addLine(task: RunningTask, line: string) {
    task.log.append(line)
    task.changedLog = true
    if (ending || logTimer) return
    logTimer = setTimeout(() => {
      logTimer = undefined
      for (const current of tasks.values()) {
        if (!current.changedLog) continue
        current.changedLog = false
        orca.panels.post('bg.changed', { log: current.info.id })
      }
    }, 250)
  }

  async function currentProject() {
    const context = await orca.host.call('workspace.readContext')
    if (!context?.workspaceId) return resolveProject(context, [], [])
    const [{ workspaces }, { projects }] = await Promise.all([
      orca.host.call('workspace.list'),
      orca.host.call('project.list')
    ])
    return resolveProject(context, workspaces, projects)
  }

  async function getPrivate(project: Project) {
    return commandArray(await orca.storage.get(storageKey('commands', project.key)))
  }

  async function getPins(project: Project) {
    const stored = await orca.storage.get(storageKey('pins', project.key))
    return Array.isArray(stored)
      ? [...new Set(stored.filter((id): id is string => typeof id === 'string'))].slice(0, BAR_COUNT)
      : null
  }

  async function getHidden(project: Project) {
    const stored = await orca.storage.get(storageKey('hidden', project.key))
    return Array.isArray(stored)
      ? [...new Set(stored.filter((id): id is string => typeof id === 'string'))]
      : []
  }

  async function projectCatalog(project: Project, supplied?: CommandConfig[], suppliedHidden?: string[]) {
    const [privateCommands, hiddenIds, pins, count] = await Promise.all([
      supplied ?? getPrivate(project),
      suppliedHidden ?? getHidden(project),
      getPins(project),
      orca.settings.get('autoStatusBarCount')
    ])
    const catalog = await discoverCommands(project, privateCommands, hiddenIds)
    const autoCount = typeof count === 'number' && Number.isInteger(count) ? Math.max(0, Math.min(BAR_COUNT, count)) : 2
    const barIds = pins === null
      ? catalog.commands.slice(0, autoCount).map((command) => command.id)
      : pins.filter((id) => catalog.commands.some((command) => command.id === id))
    return { ...catalog, privateCommands, hiddenIds, hiddenCount: hiddenIds.length, barIds, autoBar: pins === null, pins }
  }

  async function snapshot(): Promise<Snapshot> {
    const [focus, autoClean] = await Promise.all([currentProject(), orca.settings.get('autoCleanOnPanelClose')])
    const { commands, warnings, privateCommands, hiddenCount, barIds, autoBar } = focus.project
      ? await projectCatalog(focus.project)
      : { commands: [], warnings: [], privateCommands: [], hiddenCount: 0, barIds: [], autoBar: true }
    return {
      ...focus, commands, warnings, privateCommands, hiddenCount, barIds, autoBar, autoClean: autoClean === true,
      tasks: Array.from(tasks.values(), (task) => ({ ...task.info })).reverse()
    }
  }

  async function finish(task: RunningTask, code: number | null) {
    task.info.endedAt = Date.now()
    task.info.exitCode = code
    task.info.status = task.stop ? 'stopped' : code === 0 ? 'success' : 'failure'
    running.delete(task.projectKey)
    task.child = undefined
    changed()
    if (ending || task.info.status === 'stopped') return
    const success = task.info.status === 'success'
    if (await orca.settings.get(success ? 'notifyOnSuccess' : 'notifyOnFailure') !== false && !ending) {
      await notify(success ? '后台任务成功' : '后台任务失败',
        task.info.name.slice(0, 120) + ' · ' + (code === null ? '无法获取退出码' : '退出码 ' + code) +
          ' · ' + seconds(task.info.endedAt - task.info.startedAt))
    }
  }

  async function start(project: Project, command: CommandConfig, fromBar = false): Promise<ActionResult> {
    const setting = await orca.settings.get('maxLogLines')
    const limit = typeof setting === 'number' && Number.isInteger(setting) ? Math.min(10000, Math.max(200, setting)) : 2000
    if (ending) return { message: '后台任务插件正在关闭。' }
    const active = running.get(project.key)
    if (active) return {
      message: fromBar && active.commandId === command.id && active.info.path === project.path
        ? '正在运行中' : '此项目已有任务在运行。'
    }
    const task: RunningTask = {
      info: {
        id: randomUUID(), name: command.name, path: project.path, projectName: project.name,
        startedAt: Date.now(), endedAt: null, exitCode: null, status: 'running', viewed: false
      },
      projectKey: project.key,
      commandId: command.id,
      log: new TaskLog(limit),
      changedLog: false
    }
    tasks.set(task.info.id, task)
    running.set(project.key, task)
    last.set(project.key, command)
    // Keep only the command, so rerun also works after the worker restarts.
    const { id, name, command: script, cwd, shell, env, slot } = command
    void orca.storage.set(storageKey('last', project.key), {
      id, name, command: script,
      ...(cwd && { cwd }), ...(shell && { shell }), ...(env && { env }), ...(slot && { slot })
    }).catch(report)

    try {
      const child = spawnTask(project, command)
      task.child = child
      streamLines(child.stdout, (line) => addLine(task, line))
      streamLines(child.stderr, (line) => addLine(task, line))
      child.once('error', (error) => addLine(task, '执行错误 · ' + reason(error)))
      child.once('close', (code) => void finish(task, code).catch(report))
      changed()
    } catch (error) {
      addLine(task, '执行错误 · ' + reason(error))
      void finish(task, null).catch(report)
    }
    return {}
  }

  function stop(task: RunningTask): Promise<ActionResult> {
    const pid = task.child?.pid
    if (task.stop) return task.stop
    if (!pid) return Promise.resolve({ message: '任务已结束或进程尚未启动。' })
    task.stop = stopTree(pid).then(() => ({}), (error) => {
      task.stop = undefined
      if (task.info.endedAt !== null) return {}
      addLine(task, '停止失败 · ' + reason(error))
      return { message: '停止进程树失败，详情见任务日志。' }
    })
    return task.stop
  }

  function cleanViewed() {
    let removed = false
    for (const [id, task] of tasks) {
      if (task.info.endedAt !== null && task.info.viewed) {
        tasks.delete(id)
        removed = true
      }
    }
    if (removed) changed()
    return {}
  }

  async function panelClosed() {
    if (!ending && await orca.settings.get('autoCleanOnPanelClose') === true) cleanViewed()
    return {}
  }

  function editProject(key: string, edit: (project: Project) => Promise<ActionResult>) {
    const write = configurationWrites.then(async () => {
      const { project } = await currentProject()
      if (!project || project.key !== key) return { message: '当前项目已切换，请重新打开配置。' }
      try {
        return await edit(project)
      } finally {
        if (!ending) {
          orca.panels.post('bg.changed', { state: true })
          await refreshShortcuts()
        }
      }
    })
    configurationWrites = write.then(() => {}, () => {})
    return write
  }

  orca.panels.handle('bg.snapshot', snapshot)
  orca.panels.handle('bg.run', async ({ projectKey, path, id }) => {
    const { project, message } = await currentProject()
    if (!project) return { message }
    if (project.key !== projectKey || project.path !== path) return { message: '当前工作树已切换，请重新选择命令。' }
    const { commands } = await projectCatalog(project)
    const command = commands.find((item) => item.id === id)
    return command ? start(project, command) : { message: '命令已删除或更改，请重新选择。' }
  })
  orca.panels.handle('bg.stop', ({ id }) => {
    const task = tasks.get(id)
    return task ? stop(task) : {}
  })
  orca.panels.handle('bg.log', ({ id, before }) => tasks.get(id)?.log.page(before) ?? {
    text: '', olderBefore: null, dropped: 0
  })
  orca.panels.handle('bg.viewed', ({ id }) => {
    const task = tasks.get(id)
    if (task && task.info.endedAt !== null && !task.info.viewed) {
      task.info.viewed = true
      changed()
    }
    return {}
  })
  orca.panels.handle('bg.destroy', ({ id }) => {
    const task = tasks.get(id)
    if (task && task.info.endedAt !== null) {
      tasks.delete(id)
      changed()
    }
    return {}
  })
  orca.panels.handle('bg.clean', cleanViewed)
  orca.panels.handle('bg.panelClosed', panelClosed)
  orca.panels.handle('bg.watchPanel', (_input, { signal }) => new Promise((resolve) => {
    // Orca cancels in-flight requests on panel teardown, even if a final request cannot reach the worker.
    const finishWatch = (renew: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      watchers.delete(dispose)
      resolve({ renew })
    }
    const onAbort = () => {
      finishWatch(false)
      void panelClosed().catch(report)
    }
    const dispose = () => finishWatch(false)
    const timer = setTimeout(() => finishWatch(true), 85000)
    watchers.add(dispose)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }))

  orca.panels.handle('bg.save', ({ projectKey, command, pin }) => {
    const item = parseCommand(command)
    if (!item) return { message: '请输入有效的命令名称、内容与运行设置。' }
    return editProject(projectKey, async (project) => {
      const [items, hiddenIds] = await Promise.all([getPrivate(project), getHidden(project)])
      const current = await projectCatalog(project, items, hiddenIds)
      const nextHidden = hiddenIds.filter((id) => id !== item.id)
      const nextItems = [...items]
      const index = nextItems.findIndex((previous) => previous.id === item.id)
      if (index < 0) nextItems.push(item)
      else nextItems[index] = item
      if (item.slot) {
        for (let i = 0; i < nextItems.length; i++) {
          if (nextItems[i].id !== item.id && nextItems[i].slot === item.slot) {
            const { slot: _removed, ...rest } = nextItems[i]
            nextItems[i] = rest
          }
        }
      }
      const catalog = await discoverCommands(project, nextItems, nextHidden)
      if (!catalog.commands.some((entry) => entry.id === item.id && entry.source === '插件私有配置')) {
        return { message: '命令与已有命令重复，请直接编辑列表里的命令。' }
      }
      let nextPins: string[] | undefined
      if (pin === true && !current.barIds.includes(item.id)) {
        nextPins = current.pins ? [...current.pins] : [...current.barIds]
        if (nextPins.length >= BAR_COUNT) return { message: '底部最多固定 7 条命令，请先取消一条。' }
        nextPins.push(item.id)
      } else if (pin === false && current.barIds.includes(item.id)) {
        nextPins = (current.pins ? [...current.pins] : [...current.barIds]).filter((id) => id !== item.id)
      }
      await orca.storage.set(storageKey('commands', projectKey), nextItems)
      if (nextHidden.length !== hiddenIds.length) {
        if (nextHidden.length) await orca.storage.set(storageKey('hidden', projectKey), nextHidden)
        else await orca.storage.delete(storageKey('hidden', projectKey))
      }
      if (nextPins) await orca.storage.set(storageKey('pins', projectKey), nextPins)
      return {}
    })
  })
  orca.panels.handle('bg.delete', ({ projectKey, id }) => editProject(projectKey, async (project) => {
    const [items, hiddenIds, pins] = await Promise.all([getPrivate(project), getHidden(project), getPins(project)])
    const nextItems = items.filter((item) => item.id !== id)
    if (nextItems.length !== items.length) {
      await orca.storage.set(storageKey('commands', projectKey), nextItems)
    }
    const base = await discoverCommands(project, nextItems, hiddenIds)
    if (base.commands.some((entry) => entry.id === id) && !hiddenIds.includes(id)) {
      await orca.storage.set(storageKey('hidden', projectKey), [...hiddenIds, id])
    }
    if (pins?.includes(id)) await orca.storage.set(storageKey('pins', projectKey), pins.filter((entry) => entry !== id))
    return {}
  }))
  orca.panels.handle('bg.hide', ({ projectKey, id }) => editProject(projectKey, async (project) => {
    const [hiddenIds, pins] = await Promise.all([getHidden(project), getPins(project)])
    if (!hiddenIds.includes(id)) {
      await orca.storage.set(storageKey('hidden', projectKey), [...hiddenIds, id])
    }
    if (pins?.includes(id)) await orca.storage.set(storageKey('pins', projectKey), pins.filter((entry) => entry !== id))
    return {}
  }))
  orca.panels.handle('bg.restoreHidden', ({ projectKey }) => editProject(projectKey, async () => {
    await orca.storage.delete(storageKey('hidden', projectKey))
    return {}
  }))

  orca.panels.handle('bg.pins', ({ projectKey, path, edit }) => editProject(projectKey, async (project) => {
    if (project.path !== path) return { message: '当前工作树已切换，请重新选择命令。' }
    const key = storageKey('pins', projectKey)
    if (edit.kind === 'auto') {
      await orca.storage.delete(key)
      return {}
    }
    if (edit.kind === 'clear') {
      await orca.storage.set(key, [])
      return {}
    }
    const catalog = await projectCatalog(project)
    const pins = catalog.pins ?? [...catalog.barIds]
    if (!('id' in edit) || !catalog.commands.some((entry) => entry.id === edit.id)) {
      return { message: '命令已删除或更改，请重新选择。' }
    }
    const index = pins.indexOf(edit.id)
    switch (edit.kind) {
      case 'pin':
        if (index >= 0) break
        if (pins.length >= BAR_COUNT) return { message: '底部最多固定 7 条命令，请先取消一条。' }
        pins.push(edit.id)
        break
      case 'unpin':
        if (index >= 0) pins.splice(index, 1)
        break
      case 'move': {
        const visibleIndex = catalog.barIds.indexOf(edit.id)
        const other = visibleIndex >= 0 ? catalog.barIds[visibleIndex + edit.direction] : undefined
        const otherIndex = other === undefined ? -1 : pins.indexOf(other)
        if (index >= 0 && otherIndex >= 0) [pins[index], pins[otherIndex]] = [pins[otherIndex], pins[index]]
        break
      }
    }
    await orca.storage.set(key, pins)
    return {}
  }))

  orca.events.on('workspace.changed', async () => {
    if (ending) return
    orca.panels.post('bg.changed', { state: true })
    await refreshShortcuts()
  })
  orca.settings.onDidChange(({ key }) => {
    if (ending) return
    if (key === 'autoCleanOnPanelClose' || key === 'autoStatusBarCount') orca.panels.post('bg.changed', { state: true })
    if (key === 'autoStatusBarCount') void refreshShortcuts()
  })

  async function workspaceCommand(action: (project: Project) => Promise<ActionResult>) {
    try {
      const { project, message } = await currentProject()
      const result = project ? await action(project) : { message }
      if (result.message) await notify('后台任务', result.message)
    } catch (error) {
      report(error)
      await notify('后台任务', '操作失败 · ' + reason(error).slice(0, 250))
    }
  }

  for (const slot of SLOTS) {
    orca.commands.register('bgTasks.runSlot' + slot, () => workspaceCommand(async (project) => {
      const { commands } = await projectCatalog(project)
      const command = commands.find((command) => command.shortcut === slot)
      return command ? start(project, command) : { message: '此项目没有分配 ' + slot + ' 号槽位。' }
    }))
  }
  for (const slot of BAR_SLOTS) {
    orca.commands.register('bgTasks.runBar' + slot, () => workspaceCommand(async (project) => {
      if (barProject?.key !== project.key || barProject.path !== project.path) {
        return { message: '工作区已切换，请稍后点击底部按钮。' }
      }
      const command = barCommands[slot - 1]
      return command ? start(project, command, true) : { message: '此底部按钮还未绑定命令。' }
    }))
  }
  orca.commands.register('bgTasks.rerunLast', () => workspaceCommand(async (project) => {
    const command = last.get(project.key) ?? parseCommand(await orca.storage.get(storageKey('last', project.key)))
    return command ? start(project, command) : { message: '此项目还没有运行过命令。' }
  }))
  orca.commands.register('bgTasks.stopCurrent', () => workspaceCommand(async (project) => {
    const task = running.get(project.key)
    return task ? stop(task) : { message: '此项目没有运行中的任务。' }
  }))
  orca.commands.register('bgTasks.openPanel', async () => {
    try {
      await openTasksPanel()
    } catch (error) {
      report('打开后台任务面板 · ' + reason(error))
      await notify('后台任务', '请点击 Orca 右侧活动栏的终端图标打开「后台任务」。')
    }
  })

  updateBar()
  shutdown = async () => {
    ending = true
    clearTimeout(logTimer)
    clearInterval(barTimer)
    for (const dispose of watchers) dispose()
    await Promise.all(Array.from(running.values(), async (task) => {
      const outcome = await stop(task)
      if (outcome.message) report(task.info.name + ' · ' + outcome.message)
    }))
  }
  await refreshShortcuts()
}

export async function deactivate(): Promise<void> {
  const stop = shutdown
  shutdown = undefined
  await stop?.()
}
