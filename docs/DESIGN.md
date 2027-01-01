# DSH Workspace Sync 设计说明

## 1. 目标

在 DSH Desktop / Web profile 中实现：

1. 新会话的原生日志写入会话所属工作区内的 `.dsh/sessions`，仍然是 DSH 官方 JSONL 后端写出的原生 `session.v4.jsonl.zstd`，不是导出件或镜像。
2. 会话实际引用的附件同步保存在同一工作区的 `.dsh/attachments/v1` 中。
3. 工作区由 SeaFile 等文件同步工具在两台路径不同的电脑间同步；两边用户名、盘符或目录前缀可以不同。两台电脑都安装本插件，且不同时运行 DSH。当前自动化端到端验证以 Windows 为主，Linux 的验证状态见 `docs/VERIFICATION.md`。
4. 电脑 B 启动或运行中收到 A 的会话日志后，自动发现该会话，把会话 ID 挂接到 B 本机对应的工作区下。
5. B 打开 A 的会话时，不修改会话头，不改写历史记录；通过 DSH 正式的工作目录变更接口，把该会话的有效工作目录切到 B 本机的工作区目录，使文件、命令、检索工具在新电脑上正常工作。
6. 工作区会话运行期自动产生的工具 spill、子进程完整输出、图片请求缓存与 Office 转换输出也落在所属工作区的 `.dsh`，不散落在 `%TEMP%` 或用户目录。
7. 现有保存在 `~/.dsh/sessions` 的历史会话继续可读、可续写，不强制迁移；不在任何已注册工作区内的会话继续使用官方默认集中存储。

## 2. 已核实的 DSH 0.4.0-rc.2 行为

### 2.1 原生会话日志

- 当前桌面的 `sessionPersistence` 是官方 `@deepseek-ai/dsh-session-persistence-jsonl` 后端。
- 官方 base bundle 将它配置为 `root: dshHomePath('sessions')`，即单个 Host 共用一个根，本机默认为 `%USERPROFILE%\.dsh\sessions`。
- 磁盘布局为 `<root>/<按 header.cwd 编码的项目目录>/<会话目录>/session.v4.jsonl.zstd`。
- `SessionHeader.cwd` 是会话创建时的绝对工作目录，属于不可变会话头；后续有效工作目录由 `workspace-root/change` 事件和 `workingDirectory` projection 表达。
- 官方后端按 id 查日志、按 header.cwd 和 id 推导写入路径。只要物理文件位于当前挂载后端的 root 下，header.cwd 来自另一台电脑也仍可读取和追加；文件里的 `cwd` 字符串不会影响格式解码。
- 后端原生支持 `create/open/stat/list/flush/reserveDeletion`；会话创建可延迟落盘，首次 append 或 flush 才产生文件。

### 2.2 侧栏工作区与 cwd 不是一回事

- 工作区登记保存在本机 `~/.dsh/storages/workspace.json`，包含工作区 ID、标题、默认环境、目录资源列表、会话 ID 成员关系。
- 侧栏按工作区 ID 的成员关系显示会话；会话存储目录名只由 header.cwd 推导。
- 工作区首次初始化会根据当时可见的会话头按 cwd 自动建组，且只做一次；之后同步进来的新日志不会自动成为某个已有工作区的成员。
- 会话日志只通过 `environment/change` 记录环境 ID；环境目录和 ID 的对应关系只在原机器的工作区登记中。换机后该 ID 在 B 上通常未知。
- 因此只有日志文件并不足以让 B 的侧栏自动出现正确归属：插件必须把同步来的会话 ID 挂接到 B 本机工作区。

### 2.3 恢复会话时的目录验证

- `workingDirectory.get(session)` 读取有效目录 projection；缺失时客户端可回退到会话头的原始 cwd。
- `workingDirectory.ensure/set` 会验证目录；当前目录和原始目录都不存在时，靠官方自动恢复无法回到另一台电脑的目录。
- `workingDirectory.set(agent, path)` 是官方写入 `workspace-root/change` 的入口，会追加正常的事件并给模型一条目录变更通知。已有进程不会自动改变 cwd。
- `agent/created` 是串行且被 await 的事件，在 Agent 接受输入前触发，适合在这里完成换机目录重映射。

### 2.4 附件

- 官方 `@deepseek-ai/dsh-attachment-local` 是单例服务，所有对象写在 `<DSH_HOME>/attachments/v1`；它的方法与配置没有 session 或 workspace 参数。
- 图片对象路径：`objects/<sha256 前两位>/<sha256>`。
- 通用文件原始对象：`file-objects/<sha256 前两位>/<sha256>`；按显示名读取的别名路径：`files/<sha256 前两位>/<sha256>/<安全文件名>`。
- 图片和文件均按内容寻址；引用只保存内容摘要和元数据，不保存机器路径。
- 在原生组合中，上传成功后、消息写入会话日志前，附件会先保存到单例的集中附件库。这正是本插件需要改掉的写入点：项目会话的附件必须在第一次落盘时直接进入该工作区的附件库。
- 图片请求用的缩放/转码版本是可重建缓存，官方默认位于本机 `cache/attachments/...`。工作区会话的请求缓存改由该工作区的官方附件实例生成，进入 `<W>/.dsh/cache/attachments/request-images`；它不是附件原始对象，可删除并重建。

## 3. 架构

插件名为 `dsh-workspace-sync`，Host-only bundle，包含以下模块：

- `lib/core.js`：纯函数（路径匹配、cwd 映射、附件引用识别、官方内容寻址路径推导）。
- `lib/router.js`：会话持久化路由层。保留原集中后端服务实例作为 central，按工作区挂载额外的官方 JSONL 后端实例。
- `lib/attachments.js`：附件原生存储路由。按工作区挂载独立的官方 LocalAttachmentStore 实例，写入前选择目标库，读取时直接定位所属库。
- `lib/runtime.js`：工具 spill 与子进程完整输出的工作区路由。复用官方 `dsh-spill-local` 写入器，并在同步 `spawn()` 期间为官方 `dsh-subprocess-local` 选择该会话的 spill 目录。
- `lib/office.js`：把官方 OfficeKit 的 `outputs` 路由为每工作区一个官方 `OutputStore`，保留官方保留期、字节预算、会话释放与卸载清理语义。
- `lib/migration.js`：迁移的纯函数辅助（会话树选择、附件引用识别与共享/独占划分）。
- `lib/official.js`：从运行中的 DSH 安装解析官方模块；除 `DSH_INSTALL_DIR` 外，也尝试启动脚本 `argv[1]`/`argv[0]` 的真实路径，以支持 npm 全局安装的 CLI。
- `lib/input.js`：日志、状态文件等辅助。
- `index.js`：Cordis 插件入口，等待所有依赖就绪后初始化并安装清理函数。
- `tools/migrate-session.mjs`：显式迁移旧中心会话到工作区存储的工具（默认 dry-run）。
- `tools/repair-session.mjs`：已知 false-interrupted-closer 损坏的离线修复工具（默认 dry-run）。

### 3.1 工作区级会话存储

对每个已注册工作区 W：

```text
W/
  .dsh/
    sessions/
      --<原机器 header.cwd 的规范化名>--/
        <session-id>/
          session.v4.jsonl.zstd
    attachments/
      v1/
        objects/...
        file-objects/...
        files/...
    spill/
      session-<sha256(sessionId) 前12位>/
        <随机前缀>-<工具结果名称>
        dsh-subprocess-<pid>-<序号>-<随机>-stdout.log
        dsh-subprocess-<pid>-<序号>-<随机>-stderr.log
    cache/
      attachments/
        request-images/...
    office-kit/
      outputs/
        session-<sha256(owner) 前24位>/<uuid>/<文件名>
```

- 该工作区的会话存储后端 root = `W/.dsh/sessions`，它仍是官方 `dsh-session-persistence-jsonl` 的实现、配置、压缩和格式。
- 首个 `.dsh` 放在工作区主目录下。工作区若有多个目录资源，属于该工作区任一资源目录内的请求仍落到主目录的 `.dsh`，避免同一工作区出现多套仓库。
- 路由优先级：若创建的是 fork（`parentSource.sessionId`）或带 `header.parentSession`，优先使用父会话当前所在的物理后端；否则用 `header.cwd` 找最具体的已注册工作区（最长目录前缀）；找不到工作区就回退原集中后端。
- 工作区目录必须已在本机 DSH 注册；不自动把任意磁盘路径变成工作区。
- 不修改任何人已有的目录名或 header；A 的 `--C-Users-Alice-...--` 目录同步到 B 后仍在 B 的 `.dsh/sessions` 内，只是成为该工作区内的一个原生项目桶。

### 3.2 路由层对官方服务接口的完整覆盖

在已激活的原 `ctx.sessionPersistence` 实例上临时覆盖实例方法，卸载时恢复：

- `create(header, options)`：路由到 workspace backend 或 central；记录 id→backend。发生与已有会话冲突或 DSH 语义错误时原样抛出；工作区后端不可创建时才回退 central 并记录警告。
- `open(id, access, options)`：在已挂载后端中按 id 定位。读取/写入、fork 继承、恢复均走原后端真实 handle。
- `stat(id, options)`：定位并返回原后端 snapshot。
- `list(options)`：并行读取 central 与全部 workspace backend 的后端列表，再合并快照，同 id 时 workspace 快照优先。列表调用中发现项目会话存在但本机工作区运行时不可见时，会立即排入一次 reconciliation，而不是只等下一次定时扫描。
- `flush()`：扇出到 central 与全部 workspace backend。
- `reserveDeletion(id)`：委托给拥有该会话的后端，删除后清掉 id 定位缓存。
- `drainFlushed()`：扇出到所有后端，保持派生索引的刷新通知。
- `capabilities()` 保持 official 结果（JSONL 支持删除）。

创建成功后把会话写入路由缓存；首次加载或同步后通过 `list/stat` 发现并缓存 id。后端挂载在 root 上下文并登记到全局 Symbol 注册表，防止插件热重载时销毁仍持有写句柄的后端实例。

### 3.3 同步会话发现与工作区挂接

插件启动完成首次扫描后：

1. 读取本机 `workspaceRegistry.list()`，对每个工作区的所有资源目录建立规范化路径索引；主目录决定 `.dsh` 位置。
2. 对已存在 `W/.dsh/sessions` 的工作区挂载 workspace backend。
3. 列举这些后端中的会话；对每个非子代理会话（`origin !== 'subagent'` 且 delegationDepth 不大于 0），若本机 `resolveBySession(id)` 为空，则调用该工作区实体的 `attachSession(id)`。
4. **刷新 DSH 的运行时 header index**：DSH 的侧栏不是直接读取 `workspace.json`，而是只显示“持久化成员登记存在 **且** WorkspaceRegistry 内存 `headers` 索引包含该会话头”的 id。WorkspaceRegistry 只在自身启动时调用 `sessionPersistence.list()` 建一次内存索引；本插件在它之后才接管工作区后端，所以启动后第一次扫描时，已登记的同步会话可能只有磁盘成员记录、没有内存索引。此时 `workspace.sessionIds` 看不见它们，且直接 `attachSession(id)` 会因记录已包含 id 而跳过 `readSessionHeader()`。插件检测到这种差异后，对不可见但已登记的会话用公开 API `detachSession(id)` → `attachSession(id)`：第二次调用走过原生 `readSessionHeader()`，它会重新列举持久化并一次补全所有项目会话头，然后再把该会话放回工作区。第一个会话触发全量补索引后，其余同批会话立即可见，不再需要逐个重挂。
5. 初次 reconciliation 在插件 `install()` 完成前被 await，随后才把附件路由和 cwd 重映射注册为可用；运行中固定间隔重扫（默认 5000 ms）。SeaFile 同步来的新会话由 `attachSession` 触发原生索引并挂接；如果 UI 的 session list 先发现它不可见，`list()` 会立刻调度同一 reconciliation。
6. 周期扫描只挂接尚未归属的顶层会话；已属于本机其他工作区的会话不移动。子代理由父会话按 lineage 显示，不单独挂为工作区顶层成员。

`workspaceRegistry` 的成员关系和归档/置顶状态是每台机器的本地状态，不写入同步目录。不同机器可以各自归档或置顶，不会互相覆盖。

### 3.4 跨电脑 cwd 重映射

在 `agent/created` 串行监听器中（Agent 接受输入前）：

1. 通过路由找到该会话的物理 workspace backend，得到其本机工作区主目录 `localDir`。若会话在 central，则不做任何事。
2. 计算当前有效目录 `current = workingDirectory.get(agent.session)`，缺失时用 `agent.session.header.cwd`。
3. 若 `current` 在本机存在且是目录，不修改。
4. 若 `header.cwd` 在本机存在，交由官方逻辑处理，不修改。
5. 否则说明会话来自另一台路径不同的电脑。计算目标目录：
   - 若 `current` 位于 `header.cwd` 的子路径，保留相对后缀，拼到 `localDir`；该子目录存在时优先。
   - 否则使用 `localDir`。
6. 目标是现存的绝对目录时，调用 `ctx.workingDirectory.set(agent, target, signal)`。官方服务会追加 `workspace-root/change` 并排队目录变更通知，后续工具与模型上下文都获得本机路径。

切换回原电脑时，同一逻辑反向运行：日志里上次写入的 B 路径在 A 上不存在，A 插件再切回 A 的本地目录。会话头永远不改，日志保持追加式历史；每跨机切换一次通常只多一条官方工作目录变更事件。

### 3.5 附件原生存储位置切换

附件不做镜像、不做工作区副本、不回填用户目录。每个工作区挂载一个独立的**官方 `LocalAttachmentStore` 实例**，其 `dshHome` 指向 `<W>/.dsh`，因此官方实现计算出的持久对象根就是 `<W>/.dsh/attachments/v1`：

- 图片对象：`<W>/.dsh/attachments/v1/objects/...`
- 文件原始对象：`<W>/.dsh/attachments/v1/file-objects/...`
- 文件按显示名读取的别名：`<W>/.dsh/attachments/v1/files/...`

写入路径：

1. 插件在已激活的原 `ctx.attachments` 实例上覆盖四个原始写入方法：`saveImage`、`saveImages`、`saveFile`、`saveFileStream`。高层 `admitEncodedFile`、`admitPromptContent` 最终会调用这些原始方法，所以一并被路由。
2. `fileUploads` 的三个上传入口（`upload`、`uploadStream`、`uploadImageStream`）自带 sessionId / Agent，插件在入口处把会话 ID 放入 `AsyncLocalStorage`。
3. Agent 工具等直接调用附件服务的路径，通过 `agents.currentInitiator().id` 取得当前会话。
4. 由会话 ID 找到它所属的物理 workspace backend；首次使用时挂载该工作区的官方附件实例，然后把这次保存**直接交给该实例**。字节只写一次，目标就是工作区附件库。
5. 只有找不到会话或会话本身使用 central 历史存储时才使用原集中附件库；不会把同一附件另写一份到用户目录。

读取路径：

1. `readImage`、`readImageRequest`、`readFileStream` 按引用的 `attachmentId` 摘要和显示名，在所有已知工作区的附件根中定位对象；找到哪个工作区后，直接调用那个工作区官方实例的读取/校验实现。`readImageRequest` 是在基础服务上单独覆盖的：图片属于工作区时交给工作区实例，使其派生缓存进入该工作区的 `cache/attachments`；旧中心附件仍用原实例。
2. `imageHostPath` / `fileHostPath` 返回工作区中的真实对象路径；只有工作区不存在该对象时才回退原集中库，以兼容旧历史会话。
3. 不把工作区对象复制或回填到 `DSH_HOME/attachments`。工作区会话的模型请求缩略/转码缓存由工作区实例写入 `<W>/.dsh/cache/attachments/request-images`；旧中心会话仍在 `DSH_HOME/cache/attachments`。

这样附件对象从产生时就只存在于同步工作区；B 上读取的是同一份工作区字节，由官方附件实现完成摘要、字节数和图片头校验。

### 3.6 会话运行期文件路由

DSH 官方还有三个按会话自动写文件的运行期组件，插件在它们正式的服务接口上接入工作区路由，不复制文件、不改写会话事件：

- **工具 spilled text**：`ctx.spillStore.saveText(input)` 由官方 `LocalSpillStore` 实现。插件覆盖该实例的方法；有 `input.owner.sessionId` 时解析工作区并调用官方导出的 `saveTextFile({ root: <W>/.dsh/spill, sessionId, suggestedName, content })`。文件名随机性、只读权限、防路径穿越的名称编码、session 子目录哈希均沿用官方实现。无法解析工作区（旧中心或未知会话）或写入失败时调用原方法回退官方临时根。
- **子进程完整输出**：`ctx.subprocess.spawn(spec)` 由官方 `LocalSubprocessRuntime` 实现，其 spill 目录来自实例字段 `internals.spillDir`，每次 spawn 同步复制。插件包装 `spawn()`：通过 `agents.currentInitiator().id` 与路由缓存同步取得当前会话工作区，创建 `<W>/.dsh/spill/session-<哈希>`，在本次同步 spawn 期间设置 `internals.spillDir`，随后在 `finally` 中还原。`spawn()` 是同步接口，恢复发生在启动返回前，不会影响并发启动；终端 spawn 不使用该 spill 目录，因此不改。无工作区会话时保留官方默认行为。
- **Office 转换/重算输出**：官方 `OfficeKit` 持有一个 `OutputStore`，按 owner 会话分目录保存转换结果，供 `document_convert` / `document_recalculate` 返回路径。插件把实例的 `outputs` 换成路由对象，`save(owner, name, data)` 按 owner 找到工作区后使用该工作区的官方 `OutputStore`；`release(owner)` 扇出到原库和该 owner 用过的所有工作区库；OfficeKit 服务卸载时 `dispose()` 清理所有工作区库和原库。插件自身卸载时恢复原 `OutputStore`；已创建的工作区输出留在原处，由各自保留期定时器清理，不因插件重载而删除刚返回给文档工具的路径。官方 `outputDirectory` 公开字段保持原值，不影响文档工具的本地执行世界检查。

这些文件属于工作区会话的运行内容，因此随 `.dsh` 同步；工作区 spill 不自动删除，避免删掉会话历史仍引用的完整输出。跨所有工作区共享的 `cache/session-search`、`storages/session_projcache` 与账号级 `llm-deepseek/files-v3.json` 仍是机器本地/全局缓存，保持在用户目录。

### 3.7 旧中心会话的显式迁移

`tools/migrate-session.mjs --workspace <W> --session <id>... [--apply]` 用于把指定中心会话迁入工作区 `.dsh`。默认 dry-run；在线模式从 `status.json` 的 `liveSessions` 读取当前活跃会话，发现目标已 live 或状态过期就拒绝执行。也可以 `--offline`，但使用前必须确认 DSH 已完全退出。

迁移范围是选定会话及其已存在的后代子会话。工具先扫描这些日志的附件引用，并扫描其他所有中央/工作区会话日志判断共享关系：被其他会话引用的集中附件保留在中央库，同时在目标工作区保存迁移会话需要的副本；独占附件才从中央库移走。目标工作区始终得到全部被迁移会话引用的附件副本。

执行时先在 `~/.dsh/workspace-sync/migrations/<timestamp>/staging` 写副本并验证；在真正移动源文件前，要求插件状态在准备工作**之后**有新写入并再次确认所有目标会话仍非 live。随后把中央日志和独占附件移入同一迁移目录的 `central` 作为回滚备份，安装 staging 文件到工作区，再用官方 JSONL 后端打开最终位置并复核附件内容哈希。失败时尽力把已移动源文件还原并删除已安装目标；成功时删除 staging，保留 `central` 与 `manifest.json`。迁移不会改写事件或附件引用，也不会迁移全局搜索/投影缓存或历史中已不存在的临时 spill/Office 文件。

## 4. 安全、恢复与限制

- 只在官方持久化服务确认为 `SessionPersistence` + JSONL 实现时安装路由；类身份不符则不修改任何服务方法并记录错误。
- 安装/卸载通过 own-property patch + delete 恢复；额外后端挂载在 root scope，避免热重载中断正在写的 handle。
- 工作区日志/附件根不可写时：新会话可回退 central 并记警告；附件挂载/写入在工作区失败时，默认回退 central 并告警（`fallbackToCentral: false` 可改为直接报错）。
- 旧集中会话不自动迁移。需要迁移指定会话时使用 `tools/migrate-session.mjs`；它检查 live 状态、准备回滚备份并保留共享附件。
- 不并发运行是使用前提；内容寻址附件相同字节无冲突，但同一个追加式会话日志不能由两台电脑同时写。
- 切换电脑前必须完全退出源端 DSH 并等待同步完成。若源端仍在运行，SeaFile 可能把半途日志送到另一台；在另一台恢复会写入崩溃恢复收尾事件，而源进程继续写入迟到结果，形成 `interrupted` 收尾插在继续执行的 turn 中间的损坏事件流。这类源端日志结构损坏需用仓库的 `tools/repair-session.mjs` 在双端停机后离线修复；它不改写路径，也不是路径重映射能造成的。
- 相同 DSH 版本（0.4.0-rc.2）与相同插件版本部署在每台电脑；凭据、模型设置、插件配置、UI 缓存、跨工作区的搜索索引与投影缓存不随工作区同步。
- SeaFile 必须同步隐藏点目录 `.dsh`，并等待日志传输完成后再在另一台打开会话。
- header 和工具历史文本中的旧绝对路径字符不会改写；它们只是历史内容。运行时有效目录由 `workingDirectory` projection 决定。
- 仅重映射工作区主目录及可对应的子目录；工作区外的 Git worktree、外部绝对路径需自行保证两台电脑路径存在，或将 worktree 放在同步工作区内。
- 工作区归档、置顶、显示顺序是本地登记状态，不跨机同步。
- 依赖 DSH 0.4.0-rc.2 的官方服务接口、JSONL 与 LocalAttachmentStore 实现；声明 `engines.dsh: ^0.4.0-rc.2`，升级 DSH 后需重新验证。

## 5. 验证计划

1. `node:test` 纯函数测试：目录匹配、工作区归属、跨机 cwd 映射、附件引用扫描、摘要路径。
2. 路由/文件测试：模拟两个不同绝对路径的“A 电脑/ B 电脑”工作区目录，使用官方 JSONL 格式复制会话；验证 B 能读到 A header、按 id 打开、继续追加、列表包含，且 B 本地 cwd 由映射得到。
3. 附件测试：通过官方附件库实例写入文件/图片/流，验证对象只出现在工作区且 `DSH_HOME/attachments` 不生成对象；在另一台模拟电脑的干净 DSH_HOME 下直接读取工作区对象并验证，确认读取后仍不生成任何集中附件副本。
4. 运行期文件测试：使用官方 `LocalSpillStore`、`LocalSubprocessRuntime`、`LocalAttachmentStore`、`OfficeKit` 实例，验证工作区会话的 spill、完整子进程输出、请求图片缓存与 Office 输出进入工作区 `.dsh`；旧中心会话继续走原位置，恢复后官方原型方法保持不变。
5. 迁移测试：在隔离 DSH_HOME 中用真实会话日志和附件做端到端迁移，核对日志哈希、事件数、附件共享/独占计数与备份；再对实际目标工作区做 dry-run、迁移和官方后端验证。
6. 安装到本机 desktop profile，用 `plugin_manager` 确认 `application: applied` 和 entry active；通过状态文件确认各工作区 backend 挂载、会话挂接，以及 `runtime`、`officeOutputs` 路由补丁已安装且计数正常。
7. 在本机创建测试会话与附件，确认新文件实际出现在 `Desktop/.dsh`（或测试工作区）；验证旧 central 会话仍可见。
