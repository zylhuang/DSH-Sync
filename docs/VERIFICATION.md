# 验证记录

验证时间：2027-01-01（Asia/Shanghai）

环境：Windows 为主（DSH Desktop `0.4.0-rc.2`，`desktop` profile），另在 Ubuntu 24.04 容器中只读检查了 npm 全局安装的 DSH Web profile；插件 `dsh-workspace-sync@0.3.1`（前几轮功能验证分别在 0.1.0/0.1.1/0.1.2/0.2.0/0.3.0 源码上完成）。

## 已通过

### 1. 语法与纯函数测试

- `index.js`、`lib/core.js`、`lib/migration.js`、`lib/official.js`、`lib/router.js`、`lib/attachments.js`、`lib/runtime.js`、`lib/office.js`、`lib/repair.js`、`lib/remap.js`、`lib/input.js`、`tools/migrate-session.mjs`、`tools/repair-session.mjs` 全部通过 `node --check`。
- `test/core.test.mjs`：7 项通过。覆盖工作区路径、spill 会话目录哈希、最长前缀匹配、跨机 cwd 映射、附件引用分类与非法文件名拒绝、官方内容寻址路径。
- `test/remap.test.mjs`：4 项通过。覆盖 `agent/created` 将缺失的异地 cwd 映射为本机工作区、保留存在的相对子目录、已有目录不修改、失败时明确拒绝。
- `test/runtime.test.mjs`：3 项通过。使用官方 `LocalSpillStore`、`LocalSubprocessRuntime`、`LocalAttachmentStore` 与 `OfficeKit` 验证工作区运行期文件、回退与恢复。
- `test/migration.test.mjs`：5 项通过。覆盖会话树（含后代）选择、官方附件对象路径识别、`attachmentId` 提取、共享/独占附件划分、迁移 CLI 参数与 dry-run 默认。
- `test/official.test.mjs`：2 项通过。覆盖从 `DSH_INSTALL_DIR`、启动脚本 `argv[1]` 及其真实路径构建官方模块解析锚点，以及通过符号链接启动路径解析嵌套官方包。

### 2. 官方组件集成测试

通过 DSH 自带 Electron 的 Node 模式运行 `test/integration.test.mjs`，使用 DSH 安装中真实的 `@deepseek-ai/cordis`、官方 JSONL 持久化后端、官方 `LocalAttachmentStore` 和官方共享 seam，不使用 mock 存储格式：

- 在模拟电脑 A 的工作区创建原生 JSONL 会话，验证只写到 `A工作区/.dsh/sessions/.../session.v4.jsonl.zstd`，新会话不是复制到 central。
- 将 A 的整个 `.dsh` 复制到路径不同的模拟电脑 B 工作区，并把 A 的原路径移走。
- B 能列出同步会话，header 中仍保留 A 的绝对 cwd（证明未改写 header），物理 location 在 B 工作区下。
- B 自动把同步会话挂接到 B 本地工作区。
- B 能读取 A 的日志并继续写入一个事件，重开后读到 2 个事件，格式仍是官方 v4 JSONL zstd。
- 删除路由到工作区后端；B 自己的旧集中历史仍可列出。

附件直接存储测试（同一集成用例内）：

- 挂载真实官方 `LocalAttachmentStore` 作为基础集中库，并在测试中挂载带上传入口的 `fileUploads` 服务。
- 在会话上下文中调用官方基础方法保存文件、图片、`admitEncodedFile`、`admitPromptContent`，以及通过 `fileUploads.upload`、`uploadStream`、`uploadImageStream` 上传，共 7 次写操作全部只进入 `工作区/.dsh/attachments/v1`。
- 验证文件别名、文件原始对象、图片对象都在工作区；`DSH_HOME/attachments/v1` 在全部写入后仍不存在，写计数为 `workspaceWrites >= 7, centralWrites = 0`。
- 模拟电脑 B 使用另一个全新的 `DSH_HOME` 和空附件库，只拿到同步工作区；`fileHostPath` / `imageHostPath` 返回工作区真实路径，`readFileStream` 和 `readImage` 直接通过官方工作区实例校验读取原文与图片。
- 读取后 B 的 `DSH_HOME/attachments/v1` 仍不存在，`workspaceReads >= 2, centralReads = 0`：没有向用户目录复制或回填附件对象。
- 以 8×8 PNG 调用基础服务 `readImageRequest`，目标 2×2：请求版本由工作区附件实例生成，文件只出现在 `工作区/.dsh/cache/attachments/request-images`；`DSH_HOME/cache/attachments` 不存在，`workspaceRequestImages = 1, centralRequestImages = 0`。

运行期文件（`test/runtime.test.mjs`）：

- 工具 spill：官方 `LocalSpillStore.saveText` 被覆盖后，`session-A` 的完整结果写入 `工作区/.dsh/spill/session-<官方哈希>/...`；旧中心会话仍写入其原临时根；恢复后 `saveText` 回到官方原型方法。
- 子进程输出：使用真实 PowerShell 子进程产生 6000 字节 stdout、内存上限 64 字节，完整输出写入 `工作区/.dsh/spill/session-<哈希>/dsh-subprocess-...-stdout.log`；服务 `internals` 在 spawn 后恢复为原值；旧中心会话仍写入预先配置的官方回退目录；恢复后 `spawn` 回到官方原型方法。
- Office 输出：挂载真实 `OfficeKit`（`OutputStore` 限制与保留期使用官方默认），保存 `session-A` 的输出只进入 `工作区/.dsh/office-kit/outputs/...`，中央输出根不存在；`release` 删除工作区输出；旧中心会话仍进入原 `outputDirectory`；恢复后 `officeKit.outputs` 是原官方 `OutputStore` 实例。

### 3. 真实运行中的 Desktop Host 冒烟测试

通过 `plugin_manager install_bundle` 安装到 `desktop` profile，结果为 `application: applied`，`workspaces` 列表中出现 `dsh-workspace-sync`。

在运行中的 Host 内执行一次临时冒烟测试（测试入口在提交前已移除）：

- `sessionPersistence.create(header)` 对 `Desktop` 工作区被路由到工作区后端，未落到集中根。
- 写入一个 `turn/start` 事件并 flush 后，文件实际物化在 `<用户目录>\Desktop\.dsh\sessions\--C-Users-<用户名>-Desktop--\session-workspace-sync-direct-.../session.v4.jsonl.zstd`。
- 该会话被 reconciliation 自动挂接到本机 `Desktop` 工作区。
- 在运行中的真实附件服务上执行一次会话上下文写入：会话专属的官方 `LocalAttachmentStore` 被挂载到 `<用户目录>\Desktop\.dsh\attachments\v1`。
- 写入结果：工作区 `files/.../native.txt` 与 `file-objects/...` 均存在；同一摘要对应的 `<用户目录>\.dsh\attachments\v1\files\...` 与 `file-objects\...` 均不存在。
- 附件计数：`workspaceWrites = 1, centralWrites = 0, workspaceStoresMounted = 1, mountFallbacks = 0`；`fileUploadsPatched = true`；路由器错误数为 0。
- 测试会话已通过路由的 `reserveDeletion` 删除；测试附件文件已清理；用户目录没有残留测试附件对象。

## 未能在本次自动验证中覆盖

- 没有第二台真实电脑和 SeaFile 服务可做真实双机同步；“A→B 不同绝对路径”的行为由两个独立工作区目录和独立 DSH_HOME 的官方组件集成测试模拟验证。两台电脑仍需安装相同版本并按 README 的前提使用。
- 没有通过浏览器点击上传按钮做完整 GUI 回归。真实官方 `fileUploads` 方法的上下文封装逻辑由同形状的 Cordis 服务集成测试覆盖，真实运行 Host 中的附件服务直接写入与“不写用户目录”由冒烟测试覆盖。
- Agent 工具通过 `agents.currentInitiator()` 归因到当前会话的分支没有由真实工具调用单独覆盖；代码在无会话上下文时保守回退旧集中库。
- 插件图标/描述详情页没有做可视截图核验（桌面自动化授权超时）。已检查 locale、SVG 尺寸/内容和清单导出；视觉渲染未验证。
- 没有真实打开一台来自另一台电脑的会话由真实 Agent 发消息。`agent/created` 重映射由单元测试覆盖；正式 `workingDirectory.set` 调用使用已激活的官方服务接口，仍建议首次双机使用时先发一条简单消息确认。

## 2027-01-01 实际双机同步样本修复

- 用户从另一台电脑同步到 `Hive\.dsh\sessions` 的会话 `session-f36f24d1-41db-461e-b680-1ea2a543e001` 加载报错：`SessionFormatError: tool/result does not match an open turn and step`。
- 只读解压分析：220 条事件 seq 0–219 连续、Zstandard 数据可完整解压，不存在位翻转或截断；但事件流在 seq 109–113 出现 `step/end(step 13)`、`turn/end { interrupted }`、无 `inherited` 的 `session/end-seed`，随后是未登记 `tool/call` 的 job settled 和 `tool/result`，之后同一 turn 1 的 step 14–25 继续执行并正常结束。
- 这是原生格式里的轮次/步骤关系损坏，不是 cwd 绝对路径或附件存储问题，也不是本插件的路由层追加的事件。其形状与“源端仍在写时另一写入者插入崩溃恢复收尾，原进程继续写迟到结果”的时序交叠一致。
- 离线修复计划：把 false closers 与孤立 job/result 共 5 个事件替换为惰性 `session/end-seed` 标记，所有真实事件保持；事件总数仍为 220，seq 不变。
- 先在临时目录用官方 `Cordis` + `dsh-session-persistence-jsonl` 打开验证：`STAT formatStatus=current`，`OPEN_OK events=220`。
- 随后 `tools/repair-session.mjs --apply` 备份原文件到本机 `~/.dsh/workspace-sync/repairs/` 并原子替换；对实际同步目录再次用官方后端打开：`STAT current`，`OPEN_OK events=220, first=permission/preset, last=turn/end, lastSeq=219`。
- 修复前的原始压缩文件备份 SHA-256：`7732b040e5deb0aa5df9d7330a691fb7ddad0e23ea33aa7beddfdb2f6b3d91c4`；修复后：`d0fbed084597b27f476571436c81eccd6500c296a29993333fd39e85f1448fdd`。
- 本次修复说明：孤立迟到工具结果没有对应的持久化 `tool/call`，无法作为合法工具结果展示，因此被替换为惰性标记；其余正文、后续步骤和最终 `turn/end` 保留。此实例验证了修复算法和官方后端可读性；真实桌面 UI 的人工点开确认仍需在刷新后查看，真实双机 SeaFile 回传也不在自动测试范围内。

## 2027-01-01 12:32 工作区运行时索引修复（0.1.2）

- 现象：`Hive` 的 `workspace.json` 成员记录已包含 2 个会话，官方 JSONL 后端 `list()` 能列出这两个会话、`open()` 也通过；但侧栏工作区为空白，且之前 Hive 会话出现得比其他会话慢。
- 只读核对 DSH 源码链路：`ApiSessionList.list()` → `sessionQuery.listSessions()` → `sessionPersistence.list()` 取出会话头；`WorkspaceRegistry` 在自身启动时一次性把该列表放入私有内存 `headers` 索引；`Workspace.sessionIds` getter 只返回同时存在于持久化成员记录和内存 `headers` 的 id。我们的插件晚于 WorkspaceRegistry 启动，因此启动索引时还没有项目后端，磁盘登记的 Hive 会话被运行时过滤掉。
- 另一根因：`Workspace.attachSession(id)` 仅在成员记录**不包含** id 时才调用 `readSessionHeader()`。对已经写入 `workspace.json` 但运行时未索引的同步会话，直接 attach 不会补索引，导致界面一直空白；此前偶尔能显示，是新建成员时意外走了这条索引刷新路径，所以表现不稳定且需等定时扫描。
- 修复：Router 在 `install()` 中 await 首次 reconciliation；发现“成员记录存在但 `workspace.sessionIds` 不包含”时，使用公开 API `detachSession` → `attachSession` 强制原生 `readSessionHeader()` 重建索引。首个会话会一次索引所有后端会话头；随后运行中同步的新会话直接 `attachSession` 触发索引。`list()` 并行读取项目后端，并在发现未索引项目会话时立即调度 reconciliation；status 增加 `visibleSessions`、`reindexedSessions`、`lastListMs`。
- 新增集成测试 `refreshes the workspace runtime header index for pre-accounted synced sessions`：模拟真实 WorkspaceRegistry 的持久成员记录/内存索引分离行为，修复前 `sessionIds=[]`，`SyncRouter.install()` 后变为 `[id]`，官方后端 list 也包含会话。当时全套共 16 项测试通过（core 6、repair 3、remap 4、integration 3）。
- 在正在运行的 Desktop Host 重载插件后实测日志：`reindexed synced session session-72591464-... in workspace "Hive"`、`attached synced session session-f36f24d1-... in workspace "Hive"`，`installed: 9 workspaces, 2 workspace session stores mounted`。状态：`reindexedSessions = 1`、`reconciledAttachments = 1`、`errors = 0`；Hive 的运行时 `visibleSessions = 2`，`listCalls = 1` 时 `lastListMs = 4 ms`（本机实测）。
- 已用真实运行态数据核对 Hive 两个日志均通过官方后端校验：空会话 3 个事件，修复后的会话 221 个事件、最后 `session/end-seed`。仍无法用桌面截图自动确认侧栏像素显示（CUA 授权限制）；运行时成员数、插件日志和官方列表均已确认。

## 2027-01-01 15:03 会话运行期文件审计与路由（0.2.0）

- 审计范围：本机 `%USERPROFILE%\.dsh`、`%TEMP%` 中所有 `dsh-*` 目录，以及官方 DSH 0.4.0-rc.2 包源码中 `dshHomePath`、`dshCachePath`、`tmpdir`、`mkdtemp`、`spillStore.saveText`、`subprocess.spawn`、`OfficeKit.outputs` 的写入点。
- 实测本机旧落点：`%TEMP%\dsh-spill-*`（超大工具结果）、`%TEMP%\dsh-subprocess-*`（完整子进程输出）、`%TEMP%\dsh-acl-skill-*`（沙箱诊断 skill 资源副本）、`%USERPROFILE%\.dsh\cache\attachments\request-images`（201 个请求图片缓存文件）、`%USERPROFILE%\.dsh\cache\session-search`（约 77 MB 的跨工作区 FTS 索引）、`%USERPROFILE%\.dsh\storages\session_projcache\sessions`（41 个投影检查点文件）。`office-kit\outputs` 当时为空，但源码确认其为按会话 owner 保存的转换输出缓存。
- 分类：工作区会话的日志、附件、工具 spill、子进程完整输出、请求图片缓存、Office 输出路由到 `<W>\.dsh`；旧中心会话数据、全局安装/凭据、跨工作区共享的搜索索引与投影检查点保持机器本地；调用结束即删除的引擎临时文件仍在系统临时目录。完整目录表见 `docs/RUNTIME-FILES.md`。
- 新增 `lib/runtime.js`：调用官方 `dsh-spill-local` 导出的 `saveTextFile` 写工作区 spill；包装官方 `LocalSubprocessRuntime.spawn`，在同一同步调用内设置并从 `finally` 还原 `internals.spillDir`。
- 新增 `lib/office.js`：将官方 OfficeKit 的 `outputs` 路由为每工作区一个官方 `OutputStore`，保留官方保留期、字节上限、owner 释放与 dispose 语义。
- 修正 `lib/attachments.js`：不再把工作区附件实例的 `cacheRoot` 指向集中缓存，并覆盖基础服务的 `readImageRequest`，按图片所属工作区分派到工作区实例；对热重载复用全局注册表中的旧实例，检测并迁移旧的集中 `cacheRoot`，新增 `repairedCacheRoots` 计数。
- 本机全套测试 **20 项通过**：core 7、repair 3、remap 4、runtime 3、integration 3。运行期测试使用 DSH 安装中的真实官方模块：`LocalSpillStore` 写入工作区与旧中心回退；真实 PowerShell 子进程生成 6000 字节输出并落盘到 `工作区/.dsh/spill/session-<哈希>/dsh-subprocess-...-stdout.log`；真实 OfficeKit 的 `OutputStore` 写入、释放与恢复；运行后官方原型方法与 `internals` 均已还原。
- 附件集成测试新增请求图缓存断言：写入/读取不触碰 `DSH_HOME/attachments`，8×8 PNG 的 2×2 请求版本只出现在 `工作区/.dsh/cache/attachments/request-images`，旧注册表缓存根在复用时被纠正，`DSH_HOME/cache/attachments` 不生成。
- 在正在运行的 Desktop Host 重载 0.2.0 后状态：`runtime.installed = true`、`runtime.spillStorePatched = true`、`runtime.subprocessPatched = true`、`officeOutputs.installed = true`，三组错误计数均为 0，`router.installed = true`、`router.errors = 0`；Hive `visibleSessions = 2`、Desktop `visibleSessions = 11`。插件日志仅出现正常的 unload/install、Hive 会话重新挂接，无运行时路由警告。
- 未在真实工作区会话中故意制造超大工具输出或 Office 转换来留下测试文件；这条路径由真实官方组件集成测试和运行 Host 的补丁安装状态共同验证。没有第二台真实电脑，跨机真实 SeaFile 传输仍沿用既有前提。

## 2027-01-01 16:06 显式迁移旧会话到工作区（0.3.0）

- 目标：工作区标题为“中医院无线”的两个有标题且未归档的会话：“OLT、核心交换机配置”（`session-2708…`，17,698 个事件，20,341,515 字节）和“ONU、设备配置”（`session-6df…`，46,105 个事件，39,492,658 字节）。同工作区另有 3 个成员未迁移：一个 396 字节空占位会话和两个已归档会话。
- 在线检查：迁移前 `workspace-sync` 状态（新增 `liveSessions` 字段）显示 Host 活跃会话为当前会话和两个 Hive 会话；两个目标均 `live=false`。中央后端 `list` 与工作区日志核对确认目标没有后代子会话。
- 附件范围：两个日志共引用 143 个附件哈希，全部位于中央 `attachments/v1/objects`（共 33,760,136 字节）。扫描其他 39 个会话日志（中央 36、Hive 2、Desktop 1）无失败；唯一共享者是同工作区的归档会话 `session-3ea3…`，它引用其中 19 个。因此 19 个共享附件保留中央库，124 个独占附件迁移。
- 工具隔离 smoke test：在临时 DSH_HOME 中复制真实 20,341,515 字节日志和 33 张附件（其中 19 张与归档会话共享），跑完整 `--offline --apply` 流程。第一次发现 Windows 源附件带只读属性，复制后 `r+` fsync 打开报 EPERM，工具自动回滚且真实数据未受影响；改为复制后 `chmod 0600`，重跑后隔离迁移成功（工作区 33 张、中央保留 19 张、独占 14 张和日志进入备份、staging 已删除）。
- 实际 dry-run 计划与执行：使用 [tools/migrate-session.mjs](../tools/migrate-session.mjs) 默认在线模式。dry-run 显示 2 个日志、143 个附件、19 个共享、124 个独占、39 个其他日志全部扫描成功。`--apply` 先把副本写入 `~/.dsh/workspace-sync/migrations/2027-01-01T08-01-31-005Z/staging` 并用官方 JSONL 后端验证；等插件状态在准备之后再次更新并确认目标仍非 live，再把 2 个中央日志和 124 个附件移入同一迁移目录的 `central` 备份，随后安装工作区副本。最终 manifest 状态 `applied`，staging 已删除。
- 迁移结果：工作区 `.dsh\sessions` 有 2 个官方日志；`.dsh\attachments\v1\objects` 有 143 个附件对象（33,760,136 字节）。中央官方后端 `list` 从 38 降至 36，中央日志文件从 37 降至 35，中央附件对象从 433 降至 309。共享的 19 个附件仍在中央，同时目标工作区也保留迁移会话需要的副本。
- 独立验证：工作区 JSONL 后端 `list()` 返回 2 个会话，两者 `formatStatus=current`；`open(..., 'read')` 成功并分别读回 17,698 和 46,105 个事件；两个工作区日志的 SHA-256 与备份中的原日志一致；143 个工作区附件的内容 SHA-256 全部与文件名中的摘要一致。中央后端仍列出该工作区保留的 3 个中央会话。
- 插件自动挂载：迁移后未重启和未重载插件，约 9 秒内 `status.json` 中目标工作区变为 `mounted=true`，`mountedStores` 出现该工作区 root 且 `knownSessions=2`，`visibleSessions=5`（2 个工作区会话 + 3 个保留中央的会话），`router.errors=0`。`liveSessions` 仍为当前会话和两个 Hive 会话，目标从未被激活。
- 最终重载：升级到 0.3.0 后通过 `plugin_manager` 重新启用 `include:workspace-sync`，状态报告 `version=0.3.0`、`router.installed=true`、`router.errors=0`；插件日志显示已挂载 3 个工作区会话存储，目标工作区仍为 `mounted=true`、`knownSessions=2`、`visibleSessions=5`，`liveSessions` 仍不包含两个迁移目标。
- 未在桌面 UI 中实际点开这两个迁移后的会话，以免把 cold 会话转为 live；UI 打开验证留给实际使用。服务层官方后端打开、哈希校验、插件挂载计数已完成。该工作区的 3 个未迁移会话仍使用中央存储。
- 当前全套测试 **25 项通过**：core 7、repair 3、remap 4、migration 5、runtime 3、integration 3。迁移备份保留在 `~/.dsh/workspace-sync/migrations/2027-01-01T08-01-31-005Z`；确认无误后可自行清理。

## 2027-01-01 20:09 npm 安装的 Linux DSH 模块解析修复（0.3.1）

- 环境：Ubuntu 24.04 容器、内核 6.12.85，DSH `0.4.0-rc.2` 通过 npm 全局安装在 `/usr/local/lib/node_modules/@deepseek-ai/dsh`，Node `v24.24.0`；运行的是 `dsh web --no-open --port 3080 ...`，profile 为 `web`。
- 只读核对安装：`web` profile 通过插件管理器从 GitHub 安装了 `dsh-workspace-sync@0.3.0`；锁文件解析为提交 `4777f1d9f849499e0972ebe75e28b336d04a185a`，安装目录、包清单和 `cordis.patch.yml` 均存在。插件声明的 `engines.dsh: ^0.4.0-rc.2` 与运行中的 `0.4.0-rc.2` 兼容。
- 重启提示：UI 中的“已安装，请重启 DSH 加载它……解析到了另一个目录……”对应插件管理器的 `installDoneRestart` + `restartReasonPackageMoved`，属于 `restart-required` 提示，不是安装失败或平台不兼容。当前 DSH 进程启动于 2026-12-14，早于本次安装，且尚无本机 `workspace-sync/status.json`，说明插件尚未被运行中的 Host 加载；未重启/重载该 DSH 进程。
- 发现的兼容问题：npm 安装的 DSH CLI 进程环境没有 `DSH_INSTALL_DIR`，`process.argv[1]` 是符号链接 `/usr/local/bin/dsh`。原 `packageUrl()` 从该链接路径调用 `createRequire().resolve()`，只能看到 `/usr/local/bin` 及其祖先，不能看到包内嵌套的 `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/*`。用捕获的 argv/env 只读调用已安装插件的 `apply` 时，实际记录到 `cannot load the official JSONL backend modules: ... cannot resolve @deepseek-ai/dsh-session-persistence from the running DSH installation`；因此只重启不修复时，插件仍不会启用存储路由。
- 修复：新增 `lib/official.js`，在 `DSH_INSTALL_DIR` 之外，将 `argv[1]`、`argv[0]` 及其 realpath 加入官方模块解析锚点；`index.js` 改用它。`/usr/local/bin/dsh` 的 realpath 为包内 `lib/bin.js`，从该真实路径已核对能解析 `dsh-session-persistence`、`dsh-session-persistence-jsonl`、`dsh-attachment-local`、`dsh-spill-local` 四个官方模块。
- 本地验证：新增 `test/official.test.mjs` 2 项，覆盖锚点顺序/真实路径，以及从符号链接启动路径解析嵌套包；13 个源文件通过 `node --check`；全套测试 **27 项通过**：core 7、repair 3、remap 4、migration 5、official 2、runtime 3、integration 3。
- 限制：只对 Linux 服务器做了只读检查和模块解析验证；没有修改该服务器的 DSH profile、运行进程、会话或其他 DSH 数据，也没有重启 DSH。0.3.1 的完整 Host 加载和 Linux 端到端行为需在更新安装并重启后确认；跨 Windows/Linux 的双机同步尚未做真实 SeaFile 验证。
