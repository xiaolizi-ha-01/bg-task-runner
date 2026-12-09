import type {} from 'orca/frame'
import { classifyLogLine, formatDurationSeconds, isNearBottom, truncateCommandPreview } from './panel-logic'
import type { ActionResult, CommandConfig, LogPage, PinEdit, ProjectCommand, Shell, Slot, Snapshot, Task } from './protocol'

type ViewMode = 'run' | 'manage'

type Draft = {
  id: string
  name: string
  command: string
  cwd: string
  env: string
  shell: Shell
  slot: string
  pin: boolean
}

const emptyDraft: Draft = {
  id: '', name: '', command: '', cwd: '', env: '', shell: 'powershell', slot: 'auto', pin: false
}

const statusLabel: Record<Task['status'], string> = {
  running: '运行中',
  success: '成功',
  failure: '失败',
  stopped: '已停止'
}

const QUICK_COLLAPSED_LIMIT = 6

let snapshot: Snapshot | null = null
let view: ViewMode = 'run'
let issue = ''
let selectedTaskId = ''
let currentLog: LogPage | null = null
let logBefore: number | undefined
let quickExpanded = false
let manageLimit = 20
let editorOpen = false
let advancedOpen = false
let draft: Draft = { ...emptyDraft }
let followBottom = true
let programmaticScroll = false
let copyResetTimer: ReturnType<typeof setTimeout> | undefined
let durationTimer: ReturnType<typeof setInterval> | undefined

let live = true
let autoClean = false
let watching = false
let reading = false
let again = false
let logVersion = 0

const headerRoot = document.getElementById('header-root') as HTMLDivElement
const noticesRoot = document.getElementById('notices-root') as HTMLDivElement
const runViewEl = document.getElementById('run-view') as HTMLDivElement
const quickRoot = document.getElementById('quick-root') as HTMLDivElement
const stageRoot = document.getElementById('stage-root') as HTMLDivElement
const manageViewEl = document.getElementById('manage-view') as HTMLDivElement

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; text?: string; title?: string; type?: string; disabled?: boolean },
  children?: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs?.className) node.className = attrs.className
  if (attrs?.text !== undefined) node.textContent = attrs.text
  if (attrs?.title) node.title = attrs.title
  if (attrs?.type) node.setAttribute('type', attrs.type)
  if (attrs?.disabled && 'disabled' in node) (node as HTMLButtonElement).disabled = true
  if (children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue
      node.append(typeof child === 'string' ? document.createTextNode(child) : child)
    }
  }
  return node
}

function setIssue(message: string) {
  issue = message
  renderNotices()
}

function setView(next: ViewMode) {
  if (view === next) return
  view = next
  runViewEl.classList.toggle('hidden', view !== 'run')
  manageViewEl.classList.toggle('hidden', view !== 'manage')
  renderHeader()
  if (view === 'manage') {
    renderManageView()
  } else {
    renderQuickStrip()
    renderStage()
    if (followBottom && logBefore === undefined) {
      scrollLogToBottom(stageRoot.querySelector<HTMLElement>('[data-log-viewer]'))
    }
  }
}

async function runAction(request: () => Promise<ActionResult>): Promise<boolean> {
  try {
    const result = await request()
    setIssue(result.message ?? '')
    return !result.message
  } catch (error) {
    setIssue(error instanceof Error ? error.message : String(error))
    return false
  }
}

async function watchPanel() {
  if (watching || !autoClean || !live) return
  watching = true
  try {
    while (live && autoClean) {
      const result = await orca.plugin.request('bg.watchPanel', undefined, { timeoutMs: 120000 })
      if (!result.renew) break
    }
  } catch {
    // Frame closed or worker restarted.
  } finally {
    watching = false
  }
}

function scrollLogToBottom(viewer: HTMLElement | null) {
  if (!viewer) return
  programmaticScroll = true
  viewer.scrollTop = viewer.scrollHeight
  requestAnimationFrame(() => {
    if (viewer.isConnected) {
      programmaticScroll = true
      viewer.scrollTop = viewer.scrollHeight
    }
    requestAnimationFrame(() => { programmaticScroll = false })
  })
}

function updateJumpButton() {
  const btn = stageRoot.querySelector<HTMLButtonElement>('[data-jump-bottom]')
  if (!btn) return
  btn.classList.toggle('hidden', followBottom && logBefore === undefined)
}

function renderHeader() {
  headerRoot.replaceChildren()
  const meta = el('div', { className: 'proj-meta' })
  if (!snapshot) {
    meta.append(el('div', { className: 'proj-name', text: '后台任务' }), el('div', { className: 'proj-path', text: '正在识别工作区…' }))
  } else if (snapshot.project) {
    meta.append(
      el('div', { className: 'proj-name truncate', text: snapshot.project.name, title: snapshot.project.name }),
      el('div', { className: 'proj-path truncate', text: snapshot.project.path, title: snapshot.project.path })
    )
  } else {
    meta.append(el('div', { className: 'proj-name', text: '后台任务' }), el('div', { className: 'proj-path', text: '未选择本机工作区' }))
  }

  const seg = el('div', { className: 'segmented' })
  const hasRunning = Boolean(snapshot?.tasks.some((t) => t.status === 'running'))
  const hasFailed = Boolean(snapshot?.tasks.some((t) => t.status === 'failure' && !t.viewed))
  const hasUnviewed = Boolean(snapshot?.tasks.some((t) => t.endedAt !== null && !t.viewed))
  const runDotCls = hasRunning ? 'running' : hasFailed ? 'failure' : hasUnviewed ? 'success' : ''

  const runBtn = el('button', { className: 'seg-btn' + (view === 'run' ? ' active' : '') }, [
    runDotCls ? el('span', { className: 'dot ' + runDotCls }) : null,
    '运行'
  ])
  runBtn.addEventListener('click', () => setView('run'))

  const cmdCount = snapshot?.commands.length ?? 0
  const manageBtn = el('button', {
    className: 'seg-btn' + (view === 'manage' ? ' active' : ''),
    text: cmdCount > 0 ? '管理 (' + cmdCount + ')' : '管理'
  })
  manageBtn.addEventListener('click', () => setView('manage'))

  seg.append(runBtn, manageBtn)
  headerRoot.append(meta, seg)
}

function renderNotices() {
  noticesRoot.replaceChildren()
  const items: HTMLElement[] = []
  if (issue) {
    const dismiss = el('button', { className: 'xs', text: '×' })
    dismiss.addEventListener('click', () => setIssue(''))
    items.push(el('div', { className: 'callout danger' }, [el('span', { text: issue }), dismiss]))
  }
  if (snapshot && !snapshot.project && snapshot.message) {
    items.push(el('div', { className: 'callout', text: snapshot.message }))
  }
  for (const warning of snapshot?.warnings ?? []) {
    items.push(el('div', { className: 'callout warning', text: warning }))
  }
  noticesRoot.classList.toggle('hidden', items.length === 0)
  for (const item of items) noticesRoot.append(item)
}

function renderQuickStrip() {
  quickRoot.replaceChildren()
  if (!snapshot?.project) return
  const project = snapshot.project
  const { commands, barIds, tasks } = snapshot

  const strip = el('div', { className: 'quick-strip' })
  if (commands.length === 0) {
    const head = el('div', { className: 'strip-head' }, [
      el('span', { className: 'xs muted', text: '此项目暂无命令' })
    ])
    const addBtn = el('button', { className: 'xs outline', text: '+ 新增命令' })
    addBtn.addEventListener('click', () => { startNewCommand(); setView('manage') })
    head.append(addBtn)
    strip.append(head)
    quickRoot.append(strip)
    return
  }

  // Order chips: bottom-pinned first, then remaining commands
  const pinnedSet = new Set(barIds)
  const ordered = [
    ...barIds.map((id) => commands.find((c) => c.id === id)).filter((c): c is ProjectCommand => Boolean(c)),
    ...commands.filter((c) => !pinnedSet.has(c.id))
  ]
  const visible = quickExpanded ? ordered : ordered.slice(0, QUICK_COLLAPSED_LIMIT)

  const head = el('div', { className: 'strip-head' }, [
    el('span', { className: 'xs muted', text: '快捷命令（点击静默后台运行）' })
  ])
  if (ordered.length > QUICK_COLLAPSED_LIMIT) {
    const toggleBtn = el('button', {
      className: 'xs',
      text: quickExpanded ? '收起' : '全部 (' + ordered.length + ')'
    })
    toggleBtn.addEventListener('click', () => { quickExpanded = !quickExpanded; renderQuickStrip() })
    head.append(toggleBtn)
  }
  strip.append(head)

  const runningNames = new Set(
    tasks.filter((t) => t.status === 'running' && t.path === project.path).map((t) => t.name)
  )
  const chips = el('div', { className: 'chips' })
  for (const cmd of visible) {
    const isPinned = pinnedSet.has(cmd.id)
    const isRunning = runningNames.has(cmd.name)
    const tip = cmd.name + '\n' + cmd.command + (cmd.shortcut ? '\n快捷键：Alt+Shift+' + cmd.shortcut : '') + (isPinned ? '\n已固定到底部状态栏' : '')
    const chip = el('button', {
      className: 'chip' + (isRunning ? ' active-run' : ''),
      title: tip
    }, [
      isPinned ? el('span', { className: 'pin-dot' }) : null,
      el('span', { text: isRunning ? '⏳' : '▶' }),
      el('span', { className: 'chip-label', text: cmd.name }),
      cmd.shortcut ? el('span', { className: 'kbd', text: 'Alt+Shift+' + cmd.shortcut }) : null
    ])
    chip.addEventListener('click', () => {
      void runAction(() => orca.plugin.request('bg.run', { id: cmd.id, projectKey: project.key, path: project.path }))
    })
    chips.append(chip)
  }
  strip.append(chips)
  quickRoot.append(strip)
}

function renderLogLines() {
  const viewer = stageRoot.querySelector<HTMLDivElement>('[data-log-viewer]')
  if (!viewer) return
  const previousTop = viewer.scrollTop
  viewer.replaceChildren()
  if (!currentLog) {
    viewer.append(el('div', { className: 'muted', text: '正在加载日志…' }))
  } else if (!currentLog.text) {
    viewer.append(el('div', { className: 'muted', text: '暂无输出，等待命令产生日志…' }))
  } else {
    const frag = document.createDocumentFragment()
    for (const line of currentLog.text.split('\n')) {
      const kind = classifyLogLine(line)
      frag.append(el('div', { className: kind === 'normal' ? 'log-line' : 'log-line ' + kind, text: line || ' ' }))
    }
    viewer.append(frag)
  }

  if (followBottom && logBefore === undefined) {
    scrollLogToBottom(viewer)
  } else {
    programmaticScroll = true
    viewer.scrollTop = previousTop
    requestAnimationFrame(() => { programmaticScroll = false })
  }
  updateJumpButton()

  const pagebar = stageRoot.querySelector<HTMLDivElement>('[data-log-pagebar]')
  if (pagebar) {
    const hasPaging = Boolean(currentLog && (currentLog.dropped > 0 || currentLog.olderBefore != null || logBefore !== undefined))
    pagebar.classList.toggle('hidden', !hasPaging)
    pagebar.replaceChildren()
    if (hasPaging && currentLog) {
      const left = el('span', {
        className: 'muted',
        text: currentLog.dropped > 0 ? '较早的 ' + currentLog.dropped + ' 行已截断' : '分段日志'
      })
      const right = el('div', { className: 'row' })
      if (currentLog.olderBefore != null) {
        const cursor = currentLog.olderBefore
        const olderBtn = el('button', { className: 'xs outline', text: '↑ 更早日志' })
        olderBtn.addEventListener('click', () => {
          logBefore = cursor
          followBottom = false
          void pullLog()
        })
        right.append(olderBtn)
      }
      if (logBefore !== undefined) {
        const latestBtn = el('button', { className: 'xs outline', text: '↓ 回到最新' })
        latestBtn.addEventListener('click', () => {
          logBefore = undefined
          followBottom = true
          void pullLog()
        })
        right.append(latestBtn)
      }
      pagebar.append(left, right)
    }
  }
}

function renderStage() {
  const tasks = snapshot?.tasks ?? []
  const task = tasks.find((item) => item.id === selectedTaskId)

  if (!task) {
    stageRoot.replaceChildren(
      el('div', { className: 'empty-stage' }, [
        el('strong', { text: '暂无后台任务' }),
        el('span', { className: 'xs', text: '点击上方快捷命令、底部状态栏，或按 Alt+Shift+1 静默执行' })
      ])
    )
    syncDurationTimer()
    return
  }

  const tabsKey = tasks.map((t) => t.id + ':' + t.status + ':' + (t.viewed ? '1' : '0')).join('|')
  const stageKey = task.id + '|' + task.status + '|' + String(task.exitCode) + '|' + tabsKey
  const existing = stageRoot.querySelector<HTMLElement>('[data-stage-key]')
  if (existing && existing.dataset.stageKey === stageKey) {
    renderLogLines()
    syncDurationTimer()
    return
  }

  const container = el('div', { className: 'log-stage' })
  container.dataset.stageKey = stageKey

  // Show compact horizontal task tabs when >1 task OR task is from another project
  const showTabs = tasks.length > 1 || (snapshot?.project && task.path !== snapshot.project.path)
  if (showTabs) {
    const tabBar = el('div', { className: 'task-tabs' })
    for (const item of tasks.slice(0, 12)) {
      const label = snapshot?.project && item.path !== snapshot.project.path
        ? item.projectName + ' · ' + item.name
        : item.name
      const btn = el('button', {
        className: 'task-tab' + (item.id === task.id ? ' active' : ''),
        title: item.projectName + ' · ' + item.name + '\n' + item.path
      }, [
        el('span', { className: 'dot ' + item.status }),
        el('span', { className: 'truncate', text: label })
      ])
      btn.addEventListener('click', () => {
        if (selectedTaskId === item.id) return
        selectedTaskId = item.id
        logBefore = undefined
        currentLog = null
        followBottom = true
        renderStage()
        void pullLog()
      })
      tabBar.append(btn)
    }
    tabBar.append(el('div', { className: 'task-tab-spacer' }))
    if (tasks.some((item) => item.endedAt !== null && item.viewed)) {
      const cleanBtn = el('button', { className: 'xs', text: '清已阅' })
      cleanBtn.style.marginBottom = '4px'
      cleanBtn.addEventListener('click', async () => {
        if (await runAction(() => orca.plugin.request('bg.clean'))) await pullState()
      })
      tabBar.append(cleanBtn)
    }
    container.append(tabBar)
  }

  // 1-line compact log toolbar (merges task status + actions)
  const durationEl = el('span', {
    className: 'xs muted',
    text: formatDurationSeconds(task.startedAt, task.endedAt)
  })
  if (task.endedAt === null) durationEl.dataset.durationStart = String(task.startedAt)

  const statusParts: (Node | string | null)[] = [
    el('span', { className: 'dot ' + task.status }),
    !showTabs ? el('strong', { text: task.name }) : null,
    el('span', { className: 'sm', text: statusLabel[task.status] }),
    el('span', { className: 'xs muted', text: '·' }),
    durationEl,
    task.exitCode !== null ? el('span', { className: 'xs muted', text: '· 退出码 ' + task.exitCode }) : null
  ]
  const actions = el('div', { className: 'log-actions' })

  const copyBtn = el('button', { className: 'xs outline', text: '复制' })
  copyBtn.addEventListener('click', async () => {
    const text = currentLog?.text ?? ''
    if (!text) return
    let ok = false
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.append(ta)
      ta.select()
      try { ok = document.execCommand('copy') } catch { ok = false }
      ta.remove()
    }
    if (ok) {
      copyBtn.textContent = '已复制 ✓'
      clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => { copyBtn.textContent = '复制' }, 1500)
    }
  })
  actions.append(copyBtn)

  if (task.endedAt === null) {
    const stopBtn = el('button', { className: 'xs danger', text: '⏹ 停止' })
    stopBtn.addEventListener('click', () => {
      void runAction(() => orca.plugin.request('bg.stop', { id: task.id }))
    })
    actions.append(stopBtn)
  } else {
    const destroyBtn = el('button', { className: 'xs outline', text: '看完销毁' })
    destroyBtn.addEventListener('click', async () => {
      if (await runAction(() => orca.plugin.request('bg.destroy', { id: task.id }))) await pullState()
    })
    actions.append(destroyBtn)
  }

  container.append(
    el('div', { className: 'log-toolbar', title: task.path }, [
      el('div', { className: 'log-status' }, statusParts),
      actions
    ])
  )

  const pagebar = el('div', { className: 'log-pagebar hidden' })
  pagebar.dataset.logPagebar = 'true'
  container.append(pagebar)

  const shell = el('div', { className: 'log-shell' })
  const viewer = el('div', { className: 'log-viewer' })
  viewer.dataset.logViewer = 'true'
  viewer.addEventListener('scroll', () => {
    if (programmaticScroll) return
    const near = isNearBottom(viewer.scrollTop, viewer.clientHeight, viewer.scrollHeight)
    if (near !== followBottom) {
      followBottom = near
      updateJumpButton()
    }
  })

  const jumpBtn = el('button', { className: 'xs primary jump-bottom hidden', text: '↓ 回到底部' })
  jumpBtn.dataset.jumpBottom = 'true'
  jumpBtn.addEventListener('click', () => {
    if (logBefore !== undefined) {
      logBefore = undefined
      followBottom = true
      void pullLog()
    } else {
      followBottom = true
      scrollLogToBottom(viewer)
      updateJumpButton()
    }
  })
  shell.append(viewer, jumpBtn)
  container.append(shell)

  stageRoot.replaceChildren(container)
  renderLogLines()
  syncDurationTimer()
}

function openEditor(command: CommandConfig, pinned: boolean) {
  draft = {
    id: command.id,
    name: command.name,
    command: command.command,
    cwd: command.cwd ?? '',
    shell: command.shell ?? 'powershell',
    slot: command.slot ? String(command.slot) : 'auto',
    env: command.env ? JSON.stringify(command.env, null, 2) : '',
    pin: pinned
  }
  editorOpen = true
  advancedOpen = Boolean(draft.cwd.trim() || draft.env.trim())
  setIssue('')
  renderManageView()
  manageViewEl.scrollTop = 0
}

function startNewCommand() {
  draft = { ...emptyDraft, pin: true }
  editorOpen = true
  advancedOpen = false
  setIssue('')
  if (view === 'manage') {
    renderManageView()
    manageViewEl.scrollTop = 0
  }
}

function closeEditor() {
  draft = { ...emptyDraft }
  editorOpen = false
  advancedOpen = false
  setIssue('')
  if (view === 'manage') renderManageView()
}

async function saveDraft(projectKey: string) {
  let env: Record<string, string> | undefined
  if (draft.env.trim()) {
    try {
      const parsed: unknown = JSON.parse(draft.env)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        Object.values(parsed).some((entry) => typeof entry !== 'string')) {
        throw new Error()
      }
      env = parsed as Record<string, string>
    } catch {
      setIssue('环境变量需要填写为 JSON 对象，值均为字符串。')
      return
    }
  }
  const command: CommandConfig = {
    id: draft.id || 'private:' + Date.now() + ':' + String(Math.random()).slice(2),
    name: draft.name,
    command: draft.command,
    shell: draft.shell,
    ...(draft.cwd.trim() && { cwd: draft.cwd.trim() }),
    ...(env && { env }),
    ...(draft.slot !== 'auto' && { slot: Number(draft.slot) as Slot })
  }
  if (await runAction(() => orca.plugin.request('bg.save', { projectKey, command, pin: draft.pin }))) {
    closeEditor()
    await pullState()
  }
}

function buildEditorCard(projectKey: string): HTMLElement {
  const card = el('div', { className: 'card stack-sm' })
  const titleBar = el('div', { className: 'row-between' }, [
    el('strong', { text: draft.id ? '编辑命令' : '新增项目命令' })
  ])
  const closeBtn = el('button', { className: 'xs', text: '取消' })
  closeBtn.addEventListener('click', closeEditor)
  titleBar.append(closeBtn)

  const nameInput = el('input', { type: 'text' })
  nameInput.value = draft.name
  nameInput.maxLength = 256
  nameInput.placeholder = '例如：编译烧录'

  const cmdArea = el('textarea')
  cmdArea.rows = 3
  cmdArea.maxLength = 12000
  cmdArea.value = draft.command
  cmdArea.placeholder = '输入要后台执行的命令'

  const shellSelect = el('select')
  for (const [val, label] of [['powershell', 'PowerShell'], ['cmd', 'CMD']] as const) {
    const opt = el('option', { text: label })
    opt.value = val
    opt.selected = draft.shell === val
    shellSelect.append(opt)
  }
  shellSelect.addEventListener('change', () => { draft.shell = shellSelect.value as Shell })

  const slotSelect = el('select')
  for (const [val, label] of [
    ['auto', '自动'], ['1', 'Alt+Shift+1'], ['2', 'Alt+Shift+2'], ['3', 'Alt+Shift+3']
  ] as const) {
    const opt = el('option', { text: label })
    opt.value = val
    opt.selected = draft.slot === val
    slotSelect.append(opt)
  }
  slotSelect.addEventListener('change', () => { draft.slot = slotSelect.value })

  const details = el('details')
  details.open = advancedOpen
  const summary = el('summary')
  details.addEventListener('toggle', () => { advancedOpen = details.open })

  const cwdInput = el('input', { type: 'text' })
  cwdInput.value = draft.cwd
  cwdInput.placeholder = '留空默认使用项目根目录'

  const envArea = el('textarea')
  envArea.rows = 2
  envArea.value = draft.env
  envArea.placeholder = '{"SDK_DIR":"$' + '{workspaceDir}/SDK"}'

  const clearAdvBtn = el('button', { className: 'xs outline', text: '清空工作目录和环境变量' })
  const syncAdv = () => {
    const has = Boolean(draft.cwd.trim() || draft.env.trim())
    summary.textContent = has ? '工作目录和环境变量（已设置）' : '工作目录和环境变量'
    clearAdvBtn.classList.toggle('hidden', !has)
  }
  cwdInput.addEventListener('input', () => { draft.cwd = cwdInput.value; syncAdv() })
  envArea.addEventListener('input', () => { draft.env = envArea.value; syncAdv() })
  clearAdvBtn.addEventListener('click', () => {
    draft.cwd = ''
    draft.env = ''
    cwdInput.value = ''
    envArea.value = ''
    syncAdv()
  })
  syncAdv()

  details.append(
    summary,
    el('div', { className: 'stack-sm' }, [
      el('div', { className: 'field' }, [el('label', { text: '工作目录' }), cwdInput]),
      el('div', { className: 'field' }, [el('label', { text: '环境变量（JSON）' }), envArea]),
      clearAdvBtn
    ])
  )

  const pinCheckbox = el('input', { type: 'checkbox' })
  pinCheckbox.checked = draft.pin
  pinCheckbox.addEventListener('change', () => { draft.pin = pinCheckbox.checked })
  const pinRow = el('label', { className: 'check-row' }, [pinCheckbox, '保存后固定到底部状态栏'])

  const saveBtn = el('button', {
    className: 'primary',
    text: draft.id ? '保存修改' : '添加命令',
    disabled: !draft.name.trim() || !draft.command.trim()
  })
  const syncSaveDisabled = () => { saveBtn.disabled = !draft.name.trim() || !draft.command.trim() }
  nameInput.addEventListener('input', () => { draft.name = nameInput.value; syncSaveDisabled() })
  cmdArea.addEventListener('input', () => { draft.command = cmdArea.value; syncSaveDisabled() })
  saveBtn.addEventListener('click', () => { void saveDraft(projectKey) })

  const cancelBtn = el('button', { className: 'outline', text: '取消编辑' })
  cancelBtn.addEventListener('click', closeEditor)

  card.append(
    titleBar,
    el('div', { className: 'field' }, [el('label', { text: '命令名称' }), nameInput]),
    el('div', { className: 'field' }, [el('label', { text: '命令内容' }), cmdArea]),
    el('div', { className: 'grid-2' }, [
      el('div', { className: 'field' }, [el('label', { text: 'Shell' }), shellSelect]),
      el('div', { className: 'field' }, [el('label', { text: '快捷槽位' }), slotSelect])
    ]),
    details,
    pinRow,
    el('div', { className: 'row' }, [saveBtn, cancelBtn])
  )
  return card
}

function renderManageView() {
  manageViewEl.replaceChildren()
  if (!snapshot?.project) {
    manageViewEl.append(el('div', { className: 'empty-stage' }, [el('strong', { text: '请先选择一个本机项目' })]))
    return
  }
  const project = snapshot.project
  const { commands, hiddenCount, barIds, autoBar } = snapshot

  const changePins = async (edit: PinEdit) => {
    if (await runAction(() => orca.plugin.request('bg.pins', { projectKey: project.key, path: project.path, edit }))) {
      await pullState()
    }
  }

  const pinned = barIds
    .map((id) => commands.find((command) => command.id === id))
    .filter((item): item is ProjectCommand => Boolean(item))
  const unpinned = commands.filter((command) => !barIds.includes(command.id))

  const topBar = el('div', { className: 'row-between' }, [
    el('span', { className: 'xs muted', text: autoBar ? '底部自动显示（最多 7 个）' : '底部手动固定（最多 7 个）' })
  ])
  const topActions = el('div', { className: 'row' })
  if (!autoBar) {
    const autoBtn = el('button', { className: 'xs outline', text: '恢复自动' })
    autoBtn.addEventListener('click', () => { void changePins({ kind: 'auto' }) })
    topActions.append(autoBtn)
  }
  if (pinned.length > 0) {
    const clearBtn = el('button', { className: 'xs outline', text: '清空底部' })
    clearBtn.addEventListener('click', () => { void changePins({ kind: 'clear' }) })
    topActions.append(clearBtn)
  }
  if (hiddenCount > 0) {
    const restoreBtn = el('button', { className: 'xs outline', text: '恢复隐藏 (' + hiddenCount + ')' })
    restoreBtn.addEventListener('click', async () => {
      if (await runAction(() => orca.plugin.request('bg.restoreHidden', { projectKey: project.key }))) {
        await pullState()
      }
    })
    topActions.append(restoreBtn)
  }
  const addBtn = el('button', { className: 'xs primary', text: '+ 新增命令' })
  addBtn.addEventListener('click', startNewCommand)
  topActions.append(addBtn)
  topBar.append(topActions)
  manageViewEl.append(topBar)

  if (editorOpen) {
    manageViewEl.append(buildEditorCard(project.key))
  }

  const buildRow = (command: ProjectCommand, index = -1) => {
    const isPrivate = command.source === '插件私有配置'
    const row = el('div', { className: 'mgr-row' })

    const top = el('div', { className: 'row-between' }, [
      el('div', { className: 'row' }, [
        el('span', { className: 'mgr-title', text: command.name }),
        index >= 0 ? el('span', { className: 'badge accent', text: '底部 #' + (index + 1) }) : null,
        command.shortcut ? el('span', { className: 'kbd', text: 'Alt+Shift+' + command.shortcut }) : null,
        el('span', { className: 'badge', text: command.source })
      ])
    ])

    const btns = el('div', { className: 'row' })
    const runBtn = el('button', { className: 'xs', text: '▶', title: '运行并查看日志' })
    runBtn.addEventListener('click', async () => {
      if (await runAction(() => orca.plugin.request('bg.run', { id: command.id, projectKey: project.key, path: project.path }))) {
        setView('run')
      }
    })
    const editBtn = el('button', { className: 'xs outline', text: '编辑' })
    editBtn.addEventListener('click', () => openEditor(command, index >= 0))
    const pinBtn = el('button', { className: 'xs outline', text: index < 0 ? '固定底部' : '取消固定' })
    pinBtn.addEventListener('click', () => {
      void changePins({ kind: index < 0 ? 'pin' : 'unpin', id: command.id })
    })
    btns.append(runBtn, editBtn, pinBtn)

    if (index >= 0) {
      const upBtn = el('button', { className: 'xs outline', text: '↑', title: '上移', disabled: index === 0 })
      upBtn.addEventListener('click', () => { void changePins({ kind: 'move', id: command.id, direction: -1 }) })
      const downBtn = el('button', { className: 'xs outline', text: '↓', title: '下移', disabled: index === pinned.length - 1 })
      downBtn.addEventListener('click', () => { void changePins({ kind: 'move', id: command.id, direction: 1 }) })
      btns.append(upBtn, downBtn)
    }

    const removeBtn = el('button', { className: 'xs danger', text: isPrivate ? '删除' : '隐藏' })
    removeBtn.addEventListener('click', async () => {
      const req = isPrivate
        ? () => orca.plugin.request('bg.delete', { projectKey: project.key, id: command.id })
        : () => orca.plugin.request('bg.hide', { projectKey: project.key, id: command.id })
      if (await runAction(req)) {
        if (draft.id === command.id) closeEditor()
        await pullState()
      }
    })
    btns.append(removeBtn)

    row.append(
      top,
      el('div', { className: 'mgr-cmd truncate', text: truncateCommandPreview(command.command, 96), title: command.command }),
      btns
    )
    return row
  }

  if (pinned.length > 0) {
    manageViewEl.append(el('div', { className: 'section-title', text: '底部状态栏已显示 (' + pinned.length + '/7)' }))
    for (let i = 0; i < pinned.length; i++) manageViewEl.append(buildRow(pinned[i], i))
  }
  if (unpinned.length > 0) {
    manageViewEl.append(el('div', { className: 'section-title', text: '其他项目命令 (' + unpinned.length + ')' }))
    for (const cmd of unpinned.slice(0, manageLimit)) manageViewEl.append(buildRow(cmd))
    if (unpinned.length > manageLimit) {
      const moreBtn = el('button', { className: 'xs outline', text: '加载更多命令' })
      moreBtn.addEventListener('click', () => { manageLimit += 20; renderManageView() })
      manageViewEl.append(moreBtn)
    }
  }
  if (commands.length === 0 && !editorOpen) {
    manageViewEl.append(el('div', { className: 'empty-stage' }, [
      el('strong', { text: '暂无项目命令' }),
      el('span', { className: 'xs', text: '点击右上角「+ 新增命令」添加本项目常用命令' })
    ]))
  }
}

function syncDurationTimer() {
  const hasRunning = Boolean(snapshot?.tasks.some((item) => item.endedAt === null))
  if (hasRunning && !durationTimer && !document.hidden) {
    durationTimer = setInterval(() => {
      const nodes = stageRoot.querySelectorAll<HTMLElement>('[data-duration-start]')
      const now = Date.now()
      for (const node of Array.from(nodes)) {
        const started = Number(node.dataset.durationStart)
        if (Number.isFinite(started)) node.textContent = formatDurationSeconds(started, null, now)
      }
    }, 1000)
  } else if ((!hasRunning || document.hidden) && durationTimer) {
    clearInterval(durationTimer)
    durationTimer = undefined
  }
}

async function pullLog() {
  const id = selectedTaskId
  const version = ++logVersion
  if (!id || !live) return
  const cursor = logBefore
  try {
    const page = await orca.plugin.request('bg.log', { id, ...(cursor === undefined ? {} : { before: cursor }) })
    if (!live || version !== logVersion || selectedTaskId !== id) return
    currentLog = page
    if (view === 'run') renderStage()
    const task = snapshot?.tasks.find((item) => item.id === id)
    if (!document.hidden && task && task.endedAt !== null && !task.viewed) {
      await orca.plugin.request('bg.viewed', { id })
    }
  } catch (error) {
    if (live && version === logVersion) setIssue(error instanceof Error ? error.message : String(error))
  }
}

async function pullState() {
  if (reading) {
    again = true
    return
  }
  reading = true
  try {
    do {
      again = false
      const next = await orca.plugin.request('bg.snapshot')
      if (!live) return
      const previous = snapshot
      const projectChanged = previous?.project?.key !== next.project?.key
      const commandsChanged = projectChanged ||
        JSON.stringify(previous?.commands) !== JSON.stringify(next.commands) ||
        JSON.stringify(previous?.barIds) !== JSON.stringify(next.barIds) ||
        previous?.autoBar !== next.autoBar ||
        previous?.hiddenCount !== next.hiddenCount
      snapshot = next
      const wasAutoClean = autoClean
      autoClean = next.autoClean
      if (!wasAutoClean && autoClean) void watchPanel()
      if (projectChanged) {
        draft = { ...emptyDraft }
        editorOpen = false
        advancedOpen = false
        quickExpanded = false
        manageLimit = 20
        setIssue('')
      }

      const oldTask = previous?.tasks.find((task) => task.id === selectedTaskId)
      const newTask = next.tasks.find((task) => task.id === selectedTaskId)
      let needLogPull = false
      if (!newTask) {
        const first = next.tasks.find((task) => task.path === next.project?.path && !task.viewed) ??
          next.tasks.find((task) => !task.viewed) ?? next.tasks[0]
        selectedTaskId = first?.id ?? ''
        logBefore = undefined
        currentLog = null
        followBottom = true
        needLogPull = Boolean(first)
      } else if (newTask.status !== oldTask?.status) {
        needLogPull = true
      }

      renderHeader()
      renderNotices()
      if (view === 'run') {
        renderQuickStrip()
        renderStage()
      } else if (commandsChanged || !manageViewEl.hasChildNodes()) {
        if (!editorOpen) renderManageView()
      }
      if (needLogPull) await pullLog()
    } while (again && live)
  } catch (error) {
    if (live) setIssue(error instanceof Error ? error.message : String(error))
  } finally {
    reading = false
  }
}

function handleClose() {
  if (!live) return
  live = false
  clearInterval(durationTimer)
  clearTimeout(copyResetTimer)
  if (autoClean) void orca.plugin.request('bg.panelClosed').catch(() => {})
}

orca.plugin.on('bg.changed', (event) => {
  if (event.state) void pullState()
  if (event.log === selectedTaskId && logBefore === undefined) void pullLog()
})

document.addEventListener('visibilitychange', () => {
  syncDurationTimer()
  if (!document.hidden && selectedTaskId) void pullLog()
})
window.addEventListener('pagehide', handleClose, { once: true })
window.addEventListener('beforeunload', handleClose, { once: true })

void pullState()
