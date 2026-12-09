# 项目后台任务（bg-task-runner）

适用于 **Orca（Windows 本机工作区，`>=1.4.291`）** 的免打扰后台命令执行插件：不新建终端标签页、不抢占焦点，支持按项目自动识别命令、底部状态栏一键触发、快捷键触发、正序自动滚底日志以及看完销毁。

## 安装与更新

```powershell
# 直接从 GitHub 安装（首次安装按 Orca 提示确认 --approve 权限）
orca plugin install xiaolizi-ha-01/bg-task-runner

# 后续升级到最新版
orca plugin update xiaolizi-ha-01.bg-task-runner
```

> 收录进 Orca 社区插件市场后，也可直接在 Orca 插件市场搜索「项目后台任务」一键安装与更新。

## 核心功能

### 1. 免打扰后台执行与状态栏入口
- **真后台执行**：通过独立 Node Worker 启动子进程运行命令，不弹新终端页，自动补齐 Windows 基础环境变量（`OS=Windows_NT`、`NUMBER_OF_PROCESSORS` 等），支持 UTF-8 与 GBK/CP936 中文输出自动解码。
- **底部状态栏**：
  - 1 个主状态入口：显示空闲 / ⏳ 实时耗时 / ✓ 待查看 / ✕ 失败，点击展开右侧面板。
  - 最多 7 个自定义项目快捷按钮：切项目自动切换对应按钮，鼠标一点直接静默后台运行；未手动固定时自动显示前 `autoStatusBarCount` 条（默认 2 条，可在插件设置里调为 0–7）。

### 2. 快捷键
| 快捷键 | 作用 |
|---|---|
| `Alt+Shift+1` / `2` / `3` | 静默后台运行当前项目的 1 / 2 / 3 号槽位命令 |
| `Alt+Shift+R` | 后台重跑当前项目上一次运行的命令 |
| `Alt+Shift+X` | 立即停止当前项目运行中的任务（终止整个进程树） |
| `Alt+Shift+L` | 打开右侧「后台任务」面板 |

### 3. 双视图右侧面板
- **运行页（默认）**：顶部紧凑快捷命令胶囊条 + 占满剩余全高的终端日志舞台（正序输出、自动滚到最后一行、上翻历史自动暂停跟底、一键复制日志、报错/警告/成功行轻高亮、一键「看完销毁」）。
- **管理页**：集中管理当前项目的全部命令——新增、原地编辑/覆盖、隐藏与恢复、固定/取消固定到底部状态栏以及上下排序，所有私有配置按项目保存，不污染项目 Git。

### 4. 按项目自动识别（动态跟随 Worktree 路径）
命令按以下来源合并识别，执行目录始终采用当前聚焦工作树的真实路径：
1. 项目根目录或工作树中的 `.orca-bg.json`
2. 项目根目录或工作树中的 `orca.yaml`（`quickCommands`）
3. 插件私有配置（在「管理」页新增或覆盖，不改动项目仓库）
4. 自动探测：杰理固件工程（`SDK/Makefile` 或 `sdk/Makefile` + `tools/utils/make.exe`）、`package.json` 脚本、根目录 `.bat`/`.cmd`/`.ps1` 脚本、`.vscode/tasks.json`、以及 `Makefile` / `CMakeLists.txt` / `Cargo.toml` / `pyproject.toml`。

#### `.orca-bg.json` 示例
```json
{
  "commands": [
    {
      "id": "build",
      "name": "编译构建",
      "command": "npm run build",
      "shell": "cmd",
      "slot": 1
    }
  ]
}
```
支持可选字段 `cwd`、`shell`（`powershell` / `cmd`）、`env`（支持 `${workspaceDir}` 与 `${env:PATH}` 变量展开）及 `slot`（`1` / `2` / `3`）。

## 插件设置
在 Orca「设置 → 插件 → 项目后台任务」中可配置：
- `关闭面板时销毁已阅任务`（默认关闭）
- `任务成功时通知` / `任务失败时通知`（默认开启）
- `单个任务保留的日志行数`（200–10000，默认 2000）
- `未手动固定时自动显示到底部的命令数`（0–7，默认 2）

## 本地开发与迭代发布

```powershell
# 安装开发依赖（仅用于 TypeScript 类型检查，插件运行时零依赖）
npm ci

# 类型检查、清单校验与测试
npx tsc -p .
orca plugin validate . --json
orca plugin test . --json
```
