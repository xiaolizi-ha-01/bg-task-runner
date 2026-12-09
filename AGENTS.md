# AGENTS.md — bg-task-runner（项目后台任务）

## 项目定位

- Windows 本机 Orca 插件（插件 ID：`bg-task-runner`，运行级别：`trusted-worker`，Host API `1`，要求 `engines.orca >= 1.4.291`）。
- 目标：在独立 Node Worker 中静默运行当前项目的命令（不新建终端标签页、不抢占焦点），按项目自动识别命令并动态跟随当前 Git Worktree 路径，提供底部状态栏快捷入口、快捷键触发、正序自动滚底日志和看完销毁闭环。
- 公开仓库：`https://github.com/xiaolizi-ha-01/bg-task-runner`（MIT 协议）。

## 目录与模块职责

- `orca-plugin.json`：插件清单、4 项能力（`workspace:read`、`notifications:show`、`storage:own`、`settings:own`）、13 条命令、6 个快捷键（`Alt+Shift+1/2/3/R/X/L`）、8 个状态栏项（1 主入口 + 7 快捷按钮）、面板与设置定义。
- `src/protocol.ts`：Worker 与 HTML 面板之间的消息协议与共享类型。
- `src/project.ts`：活动工作区解析、多源命令发现（`.orca-bg.json`、`orca.yaml`、插件私有覆盖、固件/npm/脚本/VS Code tasks/常见构建文件）以及每项目底部按钮排序与隐藏恢复逻辑。
- `src/process.ts`：Windows 静默子进程启动（`windowsHide: true`）、系统环境变量补齐（`OS`、`NUMBER_OF_PROCESSORS` 等）、UTF-8 与 GBK/CP936 自动解码、`TaskLog` 环形缓冲与分页、`taskkill.exe` 进程树清理及动态 `pluginKey` 解析。
- `src/worker.ts`：每项目单任务并发与跨项目并行调度、底部状态栏实时同步、桌面通知、日志已阅/销毁/面板关闭自动清理以及 `deactivate()` 进程树回收。
- `src/panel.html` / `src/panel-app.ts` / `src/panel-logic.ts`：双视图右侧 HTML 面板（「运行」页快捷胶囊 + 全高正序跟底日志舞台；「管理」页新增/原地覆盖/固定排序/隐藏恢复）。
- `src/worker.test.ts` / `src/panel.test.ts`：基于 `orca/testing` 的单元测试。

## 开发约束

- **零运行时依赖**：`package.json` 仅保留开发期类型依赖（`typescript`、`@types/node`），不引入运行期第三方包。
- **不硬编码插件 Key**：打开面板等调用必须兼容开发版（`local.bg-task-runner`）与正式版（`<owner>.bg-task-runner`）。
- **权限与授权红线**：不要随意新增 `capabilities`、命令、快捷键或提升执行级别；需要 Orca `--approve` 时，必须先完整展示权限清单和指纹，等用户明确同意后再执行。
- **最小改动**：改动聚焦当前需求，不顺带重构无关模块；私有项目配置留在插件 `storage:own` 中，不污染目标业务仓库的 Git 状态。

## 开源与隐私红线

- 本仓库为公开开源仓库，**严禁**在源码、测试、文档或提交记录中写入本机真实用户目录、个人账号/邮箱、私有业务仓库名称或任何密钥。
- 本仓库本地 Git 提交应继续使用 GitHub 隐私代理邮箱（`git config --local user.email`）。

## 验证命令（每次修改必跑）

在仓库根目录执行：

```powershell
npx tsc -p .
orca plugin validate . --json
orca plugin test . --json
```

要求：`tsc` 退出码为 `0`，`validate` 返回 `valid: true` 且无报错，全部单元测试通过。若修改了面板 UI，建议再通过 `orca plugin shot` 核对实际渲染效果。

## 发版与迭代流程

1. 同步更新 `orca-plugin.json` 与 `package.json` 的 `version`（语义化版本，如 `0.2.1`），按需更新 `README.md`。
2. 跑完上方 3 项验证，确认 `git status` 和 `git diff` 干净无敏感信息。
3. 提交代码，打带注释的版本标签并推送到 GitHub：
   ```powershell
   git tag -a v<version> -m "v<version>"
   git push origin main
   git push origin v<version>
   ```
4. 推送后，已安装用户执行 `orca plugin update xiaolizi-ha-01.bg-task-runner`（或在 Orca 插件页点更新）即可升级；若未新增权限、命令或快捷键，更新沿用原授权，无需二次确认。
