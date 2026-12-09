import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, assert, mockHost, mountWorker, test, type MockHost, type TestWorker } from 'orca/testing'
import type { HostMethods } from 'orca/host'
import { buildSpawnEnv, inferPluginKeyFromPath, selectPluginKey, TaskLog } from './process'
import { discoverCommands } from './project'
import { BAR_SLOTS, type PinEdit, type Task } from './protocol'
import * as main from './worker'

const caps = ['workspace:read', 'notifications:show', 'storage:own', 'settings:own']
const commandNames = ['runSlot1', 'runSlot2', 'runSlot3', 'rerunLast', 'stopCurrent', 'openPanel', ...BAR_SLOTS.map((slot) => 'runBar' + slot)]
  .map((name) => 'bgTasks.' + name)
let testFolder: string | undefined
let worker: TestWorker | undefined

afterEach(async () => {
  await worker?.deactivate()
  if (testFolder) await rm(testFolder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  worker = undefined
  testFolder = undefined
})

function workspace(id: string, path: string, projectId: string | null = 'app', hostId: string | null = 'local') {
  return { id, path, projectId, hostId, kind: 'worktree', name: id, branch: 'main' }
}

function project(id: string, path: string) {
  return { id, name: '项目 ' + id, kind: 'git', path, hostId: 'local' }
}

function focus(id: string) {
  return { workspaceId: id, branch: 'main', displayName: id, terminals: [] }
}

function commandsKey(projectId: string) {
  return 'bg.commands.' + createHash('sha256').update(projectId).digest('hex')
}

async function fixture() {
  testFolder = await mkdtemp(join(process.cwd(), '.bg-task-test-'))
  const root = join(testFolder, 'project')
  const tree = join(testFolder, 'working copy')
  const other = join(testFolder, 'other')
  await Promise.all([root, tree, other].map((path) => mkdir(path)))
  return { root, tree, other }
}

async function mount(host: MockHost) {
  worker = await mountWorker(main, { host, commands: commandNames, events: ['workspace.changed'] })
  return worker
}

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + 10000
  do {
    const result = await read()
    if (result !== undefined) return result
    await delay(40)
  } while (Date.now() < until)
  throw new Error('等待 Windows 子进程结果超时')
}

const done = (worker: TestWorker, status: Task['status'], id?: string) => eventually(async () => {
  const { tasks } = await worker.request('bg.snapshot')
  return tasks.find((task) => task.status === status && (!id || task.id === id))
})

function bar(host: MockHost) {
  return barItem(host, 'bg-tasks-status')
}

function barItem(host: MockHost, id: string) {
  const calls = host.callsOf('statusBar.update') as HostMethods['statusBar.update']['params'][]
  return calls.filter((item) => item.id === id).at(-1)
}

test('merges three command layers, reserves explicit slots, and follows real worktree paths', async () => {
  const { root, tree, other } = await fixture()
  await Promise.all([
    writeFile(join(root, '.orca-bg.json'), '\uFEFF' + JSON.stringify({ commands: [
      { id: 'lint', name: '项目检查', command: 'Write-Output shared', slot: 3 },
      { id: 'json', name: '项目构建', command: 'Write-Output build' }
    ] })),
    writeFile(join(tree, 'orca.yaml'), [
      'quickCommands:',
      '  - label: "YAML 测试"',
      '    command: |-',
      '      Write-Output "测试 # 保留"',
      '      Write-Output end',
      '  - label: 重复命令',
      '    command: Write-Output build',
      '  - label: 构建 npm',
      '    command: npm run build',
      '  - label: 忽略 Agent 命令',
      '    action: agent-prompt',
      '    command: ignore-me',
      'scripts:',
      '  setup: ignore-this'
    ].join('\n')),
    writeFile(join(tree, 'package.json'), JSON.stringify({ scripts: {
      lint: 'example', foo: 'example', build: 'example', typecheck: 'example',
      dev: 'example', start: 'example', 'test:watch': 'example'
    } })),
    writeFile(join(other, 'build.ps1'), '')
  ])
  const host = mockHost({
    capabilities: caps,
    results: {
      'workspace.readContext': focus('tree'),
      'workspace.list': { workspaces: [
        workspace('root', root), workspace('tree', tree), workspace('other', other, null, null),
        workspace('wsl', '\\\\wsl.localhost\\Ubuntu\\src'), workspace('ssh', other, 'remote', 'ssh:work')
      ], truncated: false },
      'project.list': { projects: [project('app', root)], truncated: false }
    },
    storage: { [commandsKey('app')]: [
      { id: 'lint', name: '被覆盖', command: 'Write-Output duplicate' },
      { id: 'private', name: '本地私有', command: 'Write-Output local' }
    ] }
  })
  const w = await mount(host)
  const snapshot = await w.request('bg.snapshot')
  assert.equal(snapshot.project?.path, tree)
  assert.equal(snapshot.project?.root, root)
  assert.equal(snapshot.project?.key, 'app')
  assert.deepEqual(snapshot.commands.map(({ name, source, shortcut }) => [name, source, shortcut]), [
    ['被覆盖', '插件私有配置', 1], ['项目构建', '.orca-bg.json', 2],
    ['YAML 测试', 'orca.yaml', 3], ['构建 npm', 'orca.yaml', undefined],
    ['本地私有', '插件私有配置', undefined], ['typecheck', 'package.json', undefined],
    ['lint', 'package.json', undefined], ['foo', 'package.json', undefined]
  ])
  assert.equal(snapshot.commands[2].command, 'Write-Output "测试 # 保留"\nWrite-Output end')
  await w.request('bg.save', { projectKey: 'app', command: { id: 'private', name: '已修改', command: 'echo ok', slot: 2 } })
  host.respond('workspace.readContext', focus('root'))
  await w.emit('workspace.changed', { context: focus('root') })
  assert.ok(w.posts.some(({ event }) => event === 'bg.changed'))
  const switched = await w.request('bg.snapshot')
  assert.equal(switched.project?.path, root)
  assert.equal(switched.commands.find((item) => item.id === 'private')?.shortcut, 2)
  assert.match((await w.request('bg.run', { projectKey: 'app', path: tree, id: 'json' })).message ?? '', /工作树已切换/)
  await w.request('bg.delete', { projectKey: 'app', id: 'private' })
  assert.deepEqual((await w.request('bg.snapshot')).privateCommands.map((item) => item.id), ['lint'])

  // Editing an auto-detected command overrides it in-place and updates bottom status bar; hiding & restoring works
  await w.request('bg.hide', { projectKey: 'app', id: 'json' })
  assert.equal((await w.request('bg.snapshot')).commands.some((item) => item.id === 'json'), false)
  assert.equal((await w.request('bg.snapshot')).hiddenCount, 1)
  await w.request('bg.delete', { projectKey: 'app', id: 'lint' })
  assert.equal((await w.request('bg.snapshot')).commands.some((item) => item.id === 'lint'), false)
  assert.equal((await w.request('bg.snapshot')).hiddenCount, 2)
  await w.request('bg.restoreHidden', { projectKey: 'app' })
  assert.equal((await w.request('bg.snapshot')).hiddenCount, 0)
  assert.equal((await w.request('bg.snapshot')).commands.find((item) => item.id === 'lint')?.source, '.orca-bg.json')
  assert.equal((await w.request('bg.snapshot')).commands.find((item) => item.id === 'lint')?.shortcut, 3)

  host.respond('workspace.readContext', focus('other'))
  const fallback = await w.request('bg.snapshot')
  assert.equal(fallback.project?.key, other.toLowerCase())
  assert.equal(fallback.commands[0].source, '项目脚本')
  for (const id of ['wsl', 'ssh']) {
    host.respond('workspace.readContext', focus(id))
    assert.match((await w.request('bg.snapshot')).message, /仅支持本机 Windows/)
    await w.command('bgTasks.runSlot1')
  }
  assert.equal((await w.request('bg.snapshot')).tasks.length, 0)
  assert.equal(host.callsOf('notifications.show').length, 2)
  assert.deepEqual(w.refusals, [])
})

test('bootstraps bottom buttons, preserves manual order per project, and restores automatic mode', async () => {
  const { root, other } = await fixture()
  const commands = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 1), name: '命令 ' + (index + 1), command: 'echo ' + (index + 1)
  }))
  await writeFile(join(root, '.orca-bg.json'), JSON.stringify({ commands }))
  await writeFile(join(other, '.orca-bg.json'), JSON.stringify({
    commands: [{ id: 'a', name: '另一个项目的长命令名需要在底部截断', command: 'echo other' }]
  }))
  const host = mockHost({
    capabilities: caps, settings: { autoStatusBarCount: 3 },
    results: {
      'workspace.readContext': focus('root'),
      'workspace.list': { workspaces: [workspace('root', root), workspace('other', other, 'other')], truncated: false },
      'project.list': { projects: [project('app', root), project('other', other)], truncated: false }
    }
  })
  let setCount: ((count: number) => Promise<void>) | undefined
  worker = await mountWorker({
    ...main,
    default: async (orca) => {
      setCount = (count) => orca.settings.set('autoStatusBarCount', count)
      await main.default(orca)
    }
  }, { host, commands: commandNames, events: ['workspace.changed'] })
  const w = worker
  const snapshot = () => w.request('bg.snapshot')
  const edit = (change: PinEdit) => w.request('bg.pins', { projectKey: 'app', path: root, edit: change })
  const item = (slot: number) => barItem(host, 'bg-bar-' + slot)
  const switchTo = async (id: string) => {
    host.respond('workspace.readContext', focus(id))
    await w.emit('workspace.changed', { context: focus(id) })
  }
  const pinKey = 'bg.pins.' + createHash('sha256').update('app').digest('hex')
  assert.deepEqual((await snapshot()).barIds, ['1', '2', '3'])
  assert.equal((await snapshot()).autoBar, true)
  assert.deepEqual(item(1), {
    id: 'bg-bar-1', visible: true, text: '命令 1', icon: 'play', tone: 'neutral',
    tooltip: '命令 1\necho 1\nAlt+Shift+1\n.orca-bg.json'
  })
  assert.deepEqual(item(4), { id: 'bg-bar-4', visible: false })
  const before = host.callsOf('statusBar.update').length
  await switchTo('root')
  assert.equal(host.callsOf('statusBar.update').length, before)

  assert.ok(setCount)
  await setCount(0)
  await eventually(async () => item(1)?.visible === false ? true : undefined)
  assert.deepEqual((await snapshot()).barIds, [])
  await setCount(3)
  await eventually(async () => item(3)?.visible === true ? true : undefined)

  await edit({ kind: 'unpin', id: '2' })
  await edit({ kind: 'move', id: '3', direction: -1 })
  for (const id of ['4', '5', '6', '7', '8']) await edit({ kind: 'pin', id })
  assert.deepEqual((await snapshot()).barIds, ['3', '1', '4', '5', '6', '7', '8'])
  assert.deepEqual(host.data().storage[pinKey], ['3', '1', '4', '5', '6', '7', '8'])
  assert.match((await edit({ kind: 'pin', id: '2' })).message ?? '', /最多固定 7/)

  await switchTo('other')
  assert.deepEqual((await snapshot()).barIds, ['a'])
  assert.equal(item(1)?.text?.length, 14)
  assert.match(item(1)?.tooltip ?? '', /需要在底部截断/)
  assert.equal(item(7)?.visible, false)
  await switchTo('root')
  assert.equal(item(7)?.text, '命令 8')
  await edit({ kind: 'clear' })
  assert.deepEqual(host.data().storage[pinKey], [])
  assert.equal((await snapshot()).autoBar, false)
  assert.ok(BAR_SLOTS.every((slot) => item(slot)?.visible === false))
  await w.request('bg.save', { projectKey: 'app', command: { id: 'private', name: '私有', command: 'echo saved' }, pin: true })
  assert.deepEqual((await snapshot()).barIds, ['private'])
  await w.request('bg.delete', { projectKey: 'app', id: 'private' })
  assert.deepEqual((await snapshot()).barIds, [])
  await edit({ kind: 'auto' })
  assert.equal(host.data().storage[pinKey], undefined)
  assert.deepEqual((await snapshot()).barIds, ['1', '2', '3'])
  assert.deepEqual(w.refusals, [])
})

test('runs all seven displayed commands in the focused tree and updates running indicators', async () => {
  const { root, tree } = await fixture()
  await writeFile(join(root, '.orca-bg.json'), JSON.stringify({ commands: BAR_SLOTS.map((slot) => ({
    id: String(slot), name: '命令 ' + slot,
    command: slot === 1 ? 'Start-Sleep -Seconds 40' : 'echo ' + slot + ' & cd', shell: slot === 1 ? 'powershell' : 'cmd'
  })) }))
  const host = mockHost({
    capabilities: caps, settings: { autoStatusBarCount: 7, notifyOnSuccess: false },
    results: {
      'workspace.readContext': focus('tree'),
      'workspace.list': { workspaces: [workspace('tree', tree)], truncated: false },
      'project.list': { projects: [project('app', root)], truncated: false }
    }
  })
  const w = await mount(host)
  await eventually(async () => barItem(host, 'bg-bar-7')?.visible === true ? true : undefined)
  assert.equal(barItem(host, 'bg-bar-1')?.text, '命令 1')
  await w.command('bgTasks.runBar1')
  const first = (await w.request('bg.snapshot')).tasks[0]
  assert.equal(first?.status, 'running', JSON.stringify({ logs: w.logs, notifications: host.callsOf('notifications.show') }))
  assert.equal(first.path, tree)
  assert.equal(barItem(host, 'bg-bar-1')?.icon, 'activity')
  assert.equal(barItem(host, 'bg-bar-1')?.tone, 'accent')
  await w.command('bgTasks.runBar1')
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: '后台任务', body: '正在运行中' }])
  await w.command('bgTasks.stopCurrent')
  await done(w, 'stopped', first.id)
  assert.equal(barItem(host, 'bg-bar-1')?.icon, 'play')
  for (const slot of BAR_SLOTS.slice(1)) {
    await w.command('bgTasks.runBar' + slot)
    const task = await eventually(async () => (await w.request('bg.snapshot')).tasks.find(
      (entry) => entry.name === '命令 ' + slot && entry.status === 'success'
    ))
    const output = (await w.request('bg.log', { id: task.id })).text
    assert.ok(output.startsWith(String(slot)))
    assert.ok(output.includes(tree))
  }
  assert.equal(host.callsOf('terminal.create').length, 0)
  assert.deepEqual(w.refusals, [])
})

test('finds both SDK spellings and merges npm, scripts, JSONC tasks and standard build files', async () => {
  const { root, tree, other } = await fixture()
  for (const [directory, sdk] of [[root, 'SDK'], [tree, 'sdk']]) {
    await mkdir(join(directory, sdk, 'tools', 'utils'), { recursive: true })
    await writeFile(join(directory, sdk, 'Makefile'), '')
    await writeFile(join(directory, sdk, 'tools', 'utils', 'make.exe'), '')
  }
  await mkdir(join(tree, '.vscode'))
  await mkdir(join(other, 'sdk'))
  await mkdir(join(other, 'tests'))
  const workspaceToken = '$' + '{workspaceDir}'
  const envToken = '$' + '{env:PATH}'
  await Promise.all([
    writeFile(join(tree, 'package.json'), JSON.stringify({ scripts: Object.fromEntries([
      'lint', 'test:node', 'build:factory', 'package', 'test', 'build', 'build:win', 'typecheck',
      'dev', 'start', 'watch', 'test:watch', 'serve', 'preview', 'preinstall', 'install', 'postinstall', 'prepare',
      'prepublish', 'prepublishOnly'
    ].map((name) => [name, 'fake task'])) })),
    ...['打包 10.bat', '打包 2.bat', '检查 打包.ps1', 'build.cmd', 'make_prompt.bat', '运行工具.bat', 'start-gui.cmd',
      'open_shell.ps1', 'cmd_prompt.bat', 'launch_gui.cmd', 'interactive.dev.ps1',
      'Makefile', 'Cargo.toml', 'CMakeLists.txt'].map((name) => writeFile(join(tree, name), '')),
    writeFile(join(tree, 'pyproject.toml'), '[tool.pytest.ini_options]'),
    writeFile(join(other, 'sdk', 'Makefile'), ''),
    writeFile(join(other, 'pyproject.toml'), '[project]'),
    writeFile(join(tree, '.vscode', 'tasks.json'), [
      '{ // root comment',
      '  "tasks": [',
      '    { "label": "检查", "type": "shell", "command": "echo https://example.test /* keep */,]", },',
      '    { "label": "带参数", "type": "process", "command": "ignored", "windows": { "command": "node" },',
      '      "args": ["check file.js"], /* comment */ "options": { "cwd": "$' + '{workspaceFolder}/x" }, },',
      '    { "label": "后台常驻", "type": "shell", "command": "serve", "isBackground": true },',
      '    { "label": "扩展任务", "type": "npm", "script": "build" },',
      '  ],',
      '}'
    ].join('\n'))
  ])
  const discover = (path: string) => discoverCommands({ key: path, name: path, path, root: path }, [])
  for (const [directory, sdk] of [[root, 'SDK'], [tree, 'sdk']]) {
    const result = await discover(directory)
    assert.deepEqual(result.warnings, [])
    const firmware = result.commands.filter((item) => item.source === '固件工程')
    const tools = workspaceToken + '\\' + sdk + '\\tools\\utils'
    assert.deepEqual(firmware.map(({ cwd, shell, command, env }) => [cwd, shell, command, env]), [
      [sdk, 'cmd', '"' + tools + '\\make.exe"', { PATH: tools + ';C:\\Windows\\System32;' + envToken }],
      [sdk, 'cmd', 'make.exe clean', { PATH: tools + ';C:\\Windows\\System32;' + envToken }]
    ])
  }
  const { commands } = await discover(tree)
  assert.deepEqual(commands.map((item) => item.source).filter((source, index, sources) => source !== sources[index - 1]),
    ['固件工程', 'package.json', '项目脚本', 'VS Code 任务', '构建文件'])
  assert.deepEqual(commands.filter((item) => item.source === 'package.json').map((item) => item.name),
    ['build', 'package', 'build:win', 'build:factory', 'typecheck', 'test', 'test:node', 'lint'])
  assert.deepEqual(commands.filter((item) => item.source === '项目脚本').map(({ shell, command }) => [shell, command]), [
    ['cmd', 'call ".\\打包 2.bat"'], ['cmd', 'call ".\\打包 10.bat"'], ['powershell', '& ".\\检查 打包.ps1"'], ['cmd', 'call ".\\build.cmd"']
  ])
  assert.deepEqual(commands.filter((item) => item.source === 'VS Code 任务').map(({ shell, command, cwd }) => [shell, command, cwd]), [
    ['cmd', 'echo https://example.test /* keep */,]', undefined], ['powershell', "& 'node' 'check file.js'", workspaceToken + '/x']
  ])
  assert.deepEqual(commands.filter((item) => item.source === '构建文件').map((item) => item.command),
    ['make', 'cmake --build build', 'cargo build', 'cargo test', 'pytest'])
  assert.deepEqual((await discover(other)).commands.map((item) => item.command), ['pytest'])
})

test('runs real PowerShell and cmd tasks, checks result/status/notifications, and destroys viewed logs', async () => {
  const { root, tree } = await fixture()
  const sdk = join(tree, 'SDK')
  await mkdir(sdk)
  await writeFile(join(root, '.orca-bg.json'), JSON.stringify({ commands: [
    {
      id: 'ok', name: '成功',
      command: 'Write-Output ("编译中 " + $env:SDK_DIR); Write-Output ("运行目录 " + (Get-Location).Path); Write-Output $env:PATH; [Console]::Error.WriteLine("警告"); exit 0',
      cwd: '$' + '{workspaceDir}\\SDK',
      env: { SDK_DIR: '$' + '{workspaceDir}\\SDK', PATH: '$' + '{workspaceDir}\\SDK;' + '$' + '{env:pAtH}' }, slot: 1
    },
    { id: 'fail', name: '失败', command: 'echo 中文报错 1>&2 & exit /b 1', shell: 'cmd', slot: 2 }
  ] }))
  const host = mockHost({
    capabilities: caps,
    results: {
      'workspace.readContext': focus('tree'),
      'workspace.list': { workspaces: [workspace('tree', tree)], truncated: false },
      'project.list': { projects: [project('app', root)], truncated: false }
    }
  })
  const w = await mount(host)
  assert.deepEqual(bar(host), { id: 'bg-tasks-status', text: '后台任务', tone: 'neutral' })

  await w.command('bgTasks.runSlot1')
  assert.match(JSON.stringify(bar(host)), /⏳/)
  const ok = await done(w, 'success')
  assert.equal(ok.exitCode, 0)
  assert.equal(ok.path, tree)
  const first = await w.request('bg.log', { id: ok.id })
  assert.ok(first.text.includes('编译中 ' + sdk))
  assert.ok(first.text.includes('运行目录 ' + sdk))
  assert.ok(first.text.includes('警告'))
  assert.ok(first.text.includes(sdk + ';' + process.env.PATH))
  assert.match(JSON.stringify(bar(host)), /✓ 待查看 1/)
  await w.request('bg.viewed', { id: ok.id })
  assert.match(JSON.stringify(bar(host)), /"tone":"neutral"/)
  await w.request('bg.panelClosed')
  assert.equal((await w.request('bg.snapshot')).tasks.length, 1)

  await w.command('bgTasks.runSlot2')
  const fail = await done(w, 'failure')
  assert.equal(fail.exitCode, 1)
  assert.match((await w.request('bg.log', { id: fail.id })).text, /中文报错/)
  assert.match(JSON.stringify(bar(host)), /✕ 失败 1/)
  await w.request('bg.destroy', { id: fail.id })
  assert.equal((await w.request('bg.log', { id: fail.id })).text, '')

  await w.command('bgTasks.rerunLast')
  const again = await done(w, 'failure')
  assert.notEqual(again.id, fail.id)
  await w.request('bg.clean')
  assert.deepEqual((await w.request('bg.snapshot')).tasks.map((task) => task.id), [again.id])
  assert.equal(host.callsOf('notifications.show').length, 3)
  assert.equal(host.callsOf('terminal.create').length, 0)
  assert.deepEqual(w.refusals, [])
})

test('one task per project, concurrent projects, Windows descendant kill, and automatic cleanup', async () => {
  const { root, other } = await fixture()
  const command = [
    '$leaf = Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
    ' -ArgumentList "-NoProfile -Command Start-Sleep -Seconds 40" -WindowStyle Hidden -PassThru',
    '; Write-Output ("child=" + $leaf.Id); Start-Sleep -Seconds 40'
  ].join('')
  const testCommand = JSON.stringify({ commands: [
    { id: 'tree', name: '进程树', command, slot: 3 }
  ] })
  await Promise.all([root, other].map((directory) => writeFile(join(directory, '.orca-bg.json'), testCommand)))
  const host = mockHost({
    capabilities: caps,
    settings: { autoCleanOnPanelClose: true },
    results: {
      'workspace.readContext': focus('root'),
      'workspace.list': { workspaces: [workspace('root', root), workspace('other', other, 'other')], truncated: false },
      'project.list': { projects: [project('app', root), project('other', other)], truncated: false }
    }
  })
  const w = await mount(host)
  await w.command('bgTasks.runSlot3')
  await w.command('bgTasks.runSlot3')
  assert.equal((await w.request('bg.snapshot')).tasks.length, 1)
  assert.equal(host.callsOf('notifications.show').length, 1)
  const rootTask = (await w.request('bg.snapshot')).tasks[0]
  await w.request('bg.destroy', { id: rootTask.id })
  assert.equal((await w.request('bg.snapshot')).tasks.length, 1)

  host.respond('workspace.readContext', focus('other'))
  await w.command('bgTasks.runSlot3')
  assert.match(JSON.stringify(bar(host)), /⏳ 运行中 2/)
  const otherTask = (await w.request('bg.snapshot')).tasks[0]
  const waitForChild = (id: string) => eventually(async () => {
    const log = await w.request('bg.log', { id })
    const pid = log.text.match(/child=(\d+)/)?.[1]
    return pid ? Number(pid) : undefined
  })
  const [rootPid, otherPid] = await Promise.all([waitForChild(rootTask.id), waitForChild(otherTask.id)])
  assert.equal(process.kill(rootPid, 0), true)
  assert.equal(process.kill(otherPid, 0), true)

  await w.command('bgTasks.stopCurrent')
  await done(w, 'stopped', otherTask.id)
  await eventually(async () => {
    try { process.kill(otherPid, 0) } catch { return true }
  })
  assert.equal(process.kill(rootPid, 0), true)
  assert.match((await w.request('bg.log', { id: otherTask.id })).text, /child=/)
  await w.request('bg.panelClosed')
  assert.equal((await w.request('bg.snapshot')).tasks.length, 2)
  await w.request('bg.viewed', { id: otherTask.id })
  await w.request('bg.panelClosed')
  assert.deepEqual((await w.request('bg.snapshot')).tasks.map((task) => task.id), [rootTask.id])
  assert.deepEqual(w.refusals, [])

  await w.deactivate()
  worker = undefined
  await eventually(async () => {
    try { process.kill(rootPid, 0) } catch { return true }
  })
})

test('ring keeps only the requested tail and pages within the panel data limit', () => {
  const log = new TaskLog(200)
  for (let i = 0; i < 205; i++) log.append(i + ' ' + '中文'.repeat(150))
  let page = log.page()
  assert.equal(page.dropped, 5)
  assert.match(page.text, /204 中文/)
  const lines = page.text.split('\n')
  while (page.olderBefore !== null) {
    page = log.page(page.olderBefore)
    assert.ok(Buffer.byteLength(page.text) <= 12000)
    lines.unshift(...page.text.split('\n'))
  }
  assert.equal(lines.length, 200)
  assert.match(lines[0], /^5 中文/)
})

test('restores stripped Windows system variables such as OS and NUMBER_OF_PROCESSORS', () => {
  const savedOs = process.env.OS
  const savedProcs = process.env.NUMBER_OF_PROCESSORS
  try {
    delete process.env.OS
    delete process.env.NUMBER_OF_PROCESSORS
    const env = buildSpawnEnv({ key: 'p', name: 'p', path: 'F:\\p', root: 'F:\\p' })
    assert.equal(env.OS, 'Windows_NT')
    assert.ok(Number(env.NUMBER_OF_PROCESSORS) >= 1)
    assert.match(env.ComSpec ?? '', /cmd\.exe$/i)
    assert.match(env.PATHEXT ?? '', /\.BAT/i)
  } finally {
    if (savedOs !== undefined) process.env.OS = savedOs
    if (savedProcs !== undefined) process.env.NUMBER_OF_PROCESSORS = savedProcs
  }
})

test('decodes GBK/CP936 Chinese output cleanly inside PowerShell commands', async () => {
  const { root } = await fixture()
  await writeFile(join(root, '.orca-bg.json'), JSON.stringify({ commands: [
    {
      id: 'gbk', name: 'GBK 输出',
      command: "[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936); Write-Output '生成UFW文件 成功'; Write-Output '下载完毕。'",
      shell: 'powershell', slot: 1
    }
  ] }))
  const host = mockHost({
    capabilities: caps,
    settings: { notifyOnSuccess: false },
    results: {
      'workspace.readContext': focus('root'),
      'workspace.list': { workspaces: [workspace('root', root)], truncated: false },
      'project.list': { projects: [project('app', root)], truncated: false }
    }
  })
  const w = await mount(host)
  await w.command('bgTasks.runSlot1')
  const finished = await done(w, 'success')
  const output = (await w.request('bg.log', { id: finished.id })).text
  assert.ok(output.includes('生成UFW文件 成功'), 'unexpected log: ' + output)
  assert.ok(output.includes('下载完毕。'), 'unexpected log: ' + output)
  assert.equal(output.includes('\uFFFD'), false)
})

test('resolves pluginKey dynamically for installed GitHub and dev plugins', () => {
  assert.equal(
    inferPluginKeyFromPath('C:\\Users\\demo\\AppData\\Roaming\\orca\\plugins\\xiaolizi-ha-01.bg-task-runner\\src\\process.ts'),
    'xiaolizi-ha-01.bg-task-runner'
  )
  assert.equal(inferPluginKeyFromPath('C:\\dev\\bg-task-runner\\src\\process.ts'), undefined)
  assert.equal(selectPluginKey([
    { pluginKey: 'local.bg-task-runner', status: 'idle' },
    { pluginKey: 'xiaolizi-ha-01.bg-task-runner', status: 'running' }
  ]), 'xiaolizi-ha-01.bg-task-runner')
  assert.equal(selectPluginKey([{ pluginKey: 'local.bg-task-runner', status: 'idle' }]), 'local.bg-task-runner')
})
