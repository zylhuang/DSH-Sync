# DSH 会话运行期文件审计

审计对象：DSH `0.4.0-rc.2`（Windows Desktop `desktop` profile，以及通过 npm 安装的 Linux CLI/Web），以及本插件 `dsh-workspace-sync@0.3.1`（0.3.0 增加显式迁移工具和 `liveSessions` 诊断，0.3.1 修复 npm 安装 CLI 的官方模块解析；运行期文件布局未变）。

判断标准：

- **会话自己的文件**：会话日志、附件，以及运行时为这个会话生成、被会话内容引用或明显按会话归属的文件，写入该会话所属工作区的 `<工作区>\.dsh`。
- **机器级配置/安装**：凭据、profile、插件、运行时安装，留在用户目录。
- **跨会话共享、可重建的机器缓存**：搜索引擎索引、投影检查点等，留在 `%USERPROFILE%\.dsh`；它们不是某一个会话的数据，重建即可。
- **只在调用期间存在、由官方代码立即删除的临时文件**：留在操作系统临时目录。
- **旧的中心存储会话**：日志和附件原本在 `%USERPROFILE%\.dsh`，插件不会自动迁移；未通过迁移工具显式迁移的会话，其后续运行期文件仍按官方旧位置落盘，不把同一个会话拆到两个地方。迁移后的会话按工作区会话处理。

## 1. 工作区会话：全部进入 `<工作区>\.dsh`

以下路径只在一个真实的**工作区存储会话**中产生（新会话，或此前已由插件写入工作区 `.dsh\sessions` 的同步会话）。目录均按需创建。

| 工作区内路径 | 内容 | 写入方与插件接入点 |
|---|---|---|
| `.dsh\sessions\...\session.v4.jsonl.zstd` | 原生会话日志，权威数据 | 官方 `dsh-session-persistence-jsonl`；插件为工作区挂载独立的官方后端，根为 `<W>/.dsh/sessions`。 |
| `.dsh\attachments\v1\objects\...`、`file-objects\...`、`files\...` | 会话引用的图片和文件原始对象，权威数据 | 官方 `LocalAttachmentStore`；插件为工作区挂载 `dshHome=<W>/.dsh` 的官方实例，写入前按会话选择工作区库。 |
| `.dsh\spill\session-<12位哈希>\<随机前缀>-<名称>` | 超大工具结果的完整文本、被引用会话的完整投影快照 | 官方 `dsh-spill-local` 的 `saveTextFile()`；插件覆盖 `ctx.spillStore.saveText()`，按 `input.owner.sessionId` 找到工作区，再调用官方写入函数。目录名仍由官方 `sessionDir()` 的 `sha256(sessionId)` 规则生成。 |
| `.dsh\spill\session-<12位哈希>\dsh-subprocess-<pid>-<序号>-<随机>-stdout.log`（以及 `stderr.log`） | bash/pwsh 等子进程完整 stdout/stderr。超过内存保留上限时写出，供完整输出恢复 | 官方 `dsh-subprocess-local` 的 `OutputCollector`。插件包装官方服务的 `spawn()`，在**同步** spawn 期间把 `internals.spillDir` 临时设为该会话目录，启动后立即还原。会话来自 `agents.currentInitiator().id`。 |
| `.dsh\cache\attachments\request-images\<前缀>\<哈希>` | 模型请求用的图片缩放/转码版本，派生物，可删除并重建 | 官方 `LocalAttachmentStore` 的 `readImageRequest()`。插件把基础服务上的这个调用按图片所属工作区分派给该工作区的官方实例；实例的 `cacheRoot` 由其 `dshHome` 自然推导为 `<W>/.dsh/cache/attachments`。 |
| `.dsh\office-kit\outputs\session-<24位哈希>\<输出UUID>\<文件名>` | `document_convert` / `document_recalculate` 的转换/重算输出缓存 | 官方 `dsh-office-kit` 的 `OutputStore`。插件把 `officeKit.outputs` 换成小路由：按输出 owner（根会话 ID）选择该工作区的官方 `OutputStore`；仍使用官方保留期、字节上限、会话释放与清理逻辑。 |

补充：

- 工作区 `spill` 文件不会被本插件自动删除。它们可能仍被历史消息中的路径引用，而且会随工作区同步到另一台电脑；需要释放磁盘时应由用户确认旧会话不再引用后手动清理。
- Office 输出仍是官方定义的临时缓存：默认保留 24 小时、单工作区有独立字节上限，并在会话释放/provider 卸载时按官方逻辑清理。`officeKit.outputDirectory` 这个公开字段保持原值，以免改变文档工具对执行主机可访问性的检查；实际保存路径由路由后的 `outputs` 决定。
- 请求图片缓存不属于附件原始对象，删掉只会让下一次模型请求重新生成。它进入工作区后也会随工作区同步，但不会回填 `~/.dsh/attachments`。

## 2. 仍留在 `%USERPROFILE%\.dsh` 的内容

### 2.1 旧中心存储的会话数据

- `sessions\`：本插件启用前就存在的官方集中会话日志，以及工作区之外的会话。新工作区会话不再写到这里。
- `attachments\v1\`：与上述旧中心会话对应的附件对象。新工作区会话不再写到这里。
- `cache\attachments\request-images\`：旧中心会话的图片请求缓存。新工作区会话不再写到这里。
- `office-kit\outputs\`：旧中心会话或旧插件版本留下的 Office 输出缓存。新工作区会话改写到各自 `<W>/.dsh/office-kit/outputs`。

### 2.2 跨会话共享、机器本地、可重建的缓存

| 路径 | 为什么仍在用户目录 |
|---|---|
| `cache\session-search\<哈希>.sqlite`、`-wal`、`-shm` | 一个 Host 内只有一个 `sessionSearch` 服务，一个 SQLite FTS 数据库覆盖**所有工作区**的会话，文件键由会话存储的 `persistenceId` 决定。它是可重建的全局搜索索引，不是某个会话的权威文件；放进任一工作区都会把其他工作区的数据带进该同步目录。 |
| `storages\session_projcache\sessions\<sessionId>.json` | DSH 的持久投影检查点。虽然文件名按会话划分，但由全局 `storage-domain`/`storage-json` 服务持有，用于加速列表与冷会话折叠；会话日志始终是权威，缓存损坏/缺失会自动回退重建。它会在运行中频繁更新，保持机器本地可避免每次投影更新都触发文件同步。 |

### 2.3 应用配置、账号与安装数据

- `storages\workspace.json`、`storages\schedule.json`、`storages\cua_permissions_<哈希>.json`、`storages\remote_config\`、`storages\session_projcache\`：工作区登记、定时任务、权限、远程配置等机器/配置状态；工作区成员与归档、置顶等显示状态仍按原设计不跨机同步。
- `llm-deepseek\files-v3.json`：按账号/端点作用域保存的附件上传映射（本地附件摘要到远端文件 ID）。它跨会话共享，是可重新上传的远程 API 缓存，不是会话内容。
- `profiles\desktop\`：profile、插件安装（包括本插件）与插件管理日志；每台电脑的全局安装。
- `dsh-runtimes\`：安装的运行时/引擎。
- `.credentials.yaml`、`.anonymous-user-id`：登录与遥测标识，绝不应进入同步工作区。
- `workspace-sync\`：本插件自己的 `status.json`、`plugin.log`、离线修复备份与显式迁移备份；它们是机器诊断/恢复数据，不是会话运行内容。离线修复的原始日志备份在 `workspace-sync\repairs\`，`tools/migrate-session.mjs` 的源文件备份在 `workspace-sync\migrations\<时间戳>\central\`，需要回滚时使用。

## 3. 操作系统临时目录

`%TEMP%`（通常为 `C:\Users\<用户>\AppData\Local\Temp`）中的 DSH 目录分为两类：

| 目录 | 产生方 | 归属 |
|---|---|---|
| `dsh-spill-<6位随机>` | 官方 `dsh-spill-local` 的默认私有根 | 仅工作区会话无法解析（旧中心会话、未知会话）时使用；新工作区会话的工具结果 spill 改写进 `<W>/.dsh/spill`。官方启动时按默认 30 天清理该根中的旧文件。 |
| `dsh-subprocess-<6位随机>` | 官方 `dsh-subprocess-local` 的默认私有根 | 仅无活动工作区会话时使用；有工作区会话的子进程完整输出改写进 `<W>/.dsh/spill`。完整输出文件不会自动删除，只有空目录会在进程退出时尝试移除。 |
| `dsh-acl-skill-<6位随机>` | `dsh-sandbox-windows-acl` | 内置诊断 skill 的私有资源副本（`SKILL.md` 与 PowerShell 脚本），由 provider 持有并在卸载时删除；不是会话数据。 |
| `dsh-office-kit-<6位随机>` | `dsh-office-kit` | LibreOffice 转换的输入/输出临时目录，转换结束时在 `finally` 中删除；只有进程被强杀时可能残留。 |
| `dsh-open-in-app-<6位随机>`、`dsh-native-command-<6位随机>` | 打开方式/图标提取 | 调用结束即删除的临时图标或关联脚本。 |
| `dsh-deepseek-chat-import\` | 聊天记录导入 | 导入流程的暂存归档，不是会话运行期输出；由导入功能管理。 |
| `dsh-hmr-clock-<6位随机>` | 开发模式 HMR | 模块热更新临时文件。 |
| `liveshare-worker-<随机>` | 实验性 LiveShare | 隧道进程日志，非本地会话数据。 |
| `dsh-cua-system-clipboard` | 电脑控制 | 剪贴板互斥锁，不是内容文件。 |

另外，Electron/Chromium 的界面缓存和安装器数据位于 `%APPDATA%\@deepseek-ai\dsh-desktop`、`%LOCALAPPDATA%\@deepseek-ai\dsh-desktop-updater` 等目录；CUA 着色器缓存在 `%LOCALAPPDATA%\DeepSeekHarness\cua\shaders`；Excel MCP 生命周期日志在 `%LOCALAPPDATA%\dsh-excelcli`。这些是全局应用/工具状态，不是会话文件。

## 4. 路由失败与兼容性

- 无法确定工作区（会话是旧中心会话、工作区之外，或插件尚未知道该会话）时，spill、子进程输出与 Office 输出都回退官方原实现，不会把旧会话的文件硬塞进某个工作区。
- 工作区 spill 目录准备失败时，该次 spill 回退到官方默认根并记录警告；子进程输出同理。Office 输出在工作区保存失败时回退官方 `OutputStore`。
- `routeRuntimeFiles: false` 可以关闭工具 spill、子进程输出和 Office 输出的工作区路由；`routeAttachments: false` 同时关闭附件写入/读取路由和图片请求缓存路由。
- 以上计数、回退次数与最近错误都写入 `~/.dsh/workspace-sync/status.json` 的 `runtime`、`officeOutputs` 和 `attachments` 字段，便于确认实际是否生效。

审计结论：对工作区存储的会话，DSH 自动生成的会话日志、附件、工具 spill、子进程完整输出、图片请求派生缓存、Office 转换输出都落在该工作区的 `.dsh` 内；其余留在用户目录或系统临时目录的文件属于旧中心会话、全局安装/配置、跨会话共享的可重建缓存，或调用期临时文件。
