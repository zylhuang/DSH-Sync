# DSH Workspace Sync 设计说明

## 1. 目标

在 DSH Desktop / Web profile 中实现：

1. 新会话的原生日志写入会话所属工作区内的 `.dsh/sessions`，仍然是 DSH 官方 JSONL 后端写出的原生 `session.v4.jsonl.zstd`，不是导出件或镜像。
2. 会话实际引用的附件同步保存在同一工作区的 `.dsh/attachments/v1` 中。
3. 工作区由 SeaFile 等文件同步工具在两台 Windows 电脑间同步；两边 Windows 用户名、盘符或目录前缀不同。两台电脑都安装本插件，且不同时运行 DSH。
4. 电脑 B 启动或运行中收到 A 的会话日志后，自动发现该会话，把会话 ID 挂接到 B 本机对应的工作区下。
5. B 打开 A 的会话时，不修改会话头，不改写历史记录；通过 DSH 正式的工作目录变更接口，把该会话的有效工作目录切到 B 本机的工作区目录，使文件、命令、检索工具在新电脑上正常工作。
6. 现有保存在 `~/.dsh/sessions` 的历史会话继续可读、可续写，不强制迁移；不在任何已注册工作区内的会话继续使用官方默认集中存储。

## 2. 已核实的 DSH 0.4.0-rc.2 行为

### 2.1 原生会话日志

- 当前桌面的 `sessionPersistence` 是官方 `@deepseek-ai/dsh-session-persistence-jsonl` 后端。
- 官方 base bundle 将它配置为 `root: dshHomePath('sessions')`，即单个 Host 共用一个根，本机默认为 `C:\Users\webber\.dsh\sessions`。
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
- 上传成功后、消息写入会话日志前，附件已经保存在本机集中附件库。浏览器上传和会话控制器最终都会以正常 `session/event` 把引用写进日志。
- 附件请求缓存位于本机 `cache/attachments/...`，属于可重建派生数据。

## 3. 架构

插件名为 `dsh-workspace-sync`，Host-only bundle，包含以下模块：

- `lib/core.js`：纯函数（路径匹配、cwd 映射、附件引用提取、路径推导、原子复制）。
- `lib/router.js`：会话持久化路由层。保留原集中后端服务实例作为 central，按工作区挂载额外的官方 JSONL 后端实例。
- `lib/attachments.js`：附件镜像与本机读取回退。
- `lib/input.js`：模块装载、日志、状态文件等辅助。
- `index.js`：Cordis 插件入口，等待所有依赖就绪后初始化并安装清理函数。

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
- `list(options)`：合并 central 与全部 workspace backend 的快照，同 id 时 workspace 快照优先。
- `flush()`：扇出到 central 与全部 workspace backend，并等待已排队的附件镜像落盘。
- `reserveDeletion(id)`：委托给拥有该会话的后端，删除后清掉 id 定位缓存。
- `drainFlushed()`：扇出到所有后端，保持派生索引的刷新通知。
- `capabilities()` 保持 official 结果（JSONL 支持删除）。

创建成功后把会话写入路由缓存；首次加载或同步后通过 `list/stat` 发现并缓存 id。后端挂载在 root 上下文并登记到全局 Symbol 注册表，防止插件热重载时销毁仍持有写句柄的后端实例。

### 3.3 同步会话发现与工作区挂接

插件启动完成首次扫描后：

1. 读取本机 `workspaceRegistry.list()`，对每个工作区的所有资源目录建立规范化路径索引；主目录决定 `.dsh` 位置。
2. 对已存在 `W/.dsh/sessions` 的工作区挂载 workspace backend。
3. 列举这些后端中的会话；对每个非子代理会话（`origin !== 'subagent'` 且 delegationDepth 不大于 0），若本机 `resolveBySession(id)` 为空，则调用该工作区实体的 `attachSession(id)`。
4. 固定间隔重扫（默认 5000 ms）。SeaFile 在 DSH 运行中同步来的新日志会在一轮扫描内被挂接。
5. 周期扫描只挂接尚未归属的顶层会话；已属于本机其他工作区的会话不移动。子代理由父会话按 lineage 显示，不单独挂为工作区顶层成员。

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

### 3.5 附件镜像与读取

写路径（发送附件的那台电脑）：

1. 浏览器上传仍先由官方附件服务保存到本机 `DSH_HOME/attachments/v1`，不阻断或改变官方上传 RPC。
2. `session/event` 提交后扫描消息事件中的附件引用（图片/文件引用按 `attachmentId` 形状识别去重）。
3. 根据会话 id 找到物理 workspace backend，将该引用对应的图片对象或文件对象/别名从本机集中附件库原子复制到工作区 `.dsh/attachments/v1` 的相对同构路径。
4. 复制采用临时文件 + rename，已存在即跳过；按目标根与对象去重。镜像任务加入待办集合，`sessionPersistence.flush()` 会等待待办完成，降低刚发送就同步时漏附件的窗口。
5. 官方集中附件库保留作本机暂存/缓存，不删除；跨机共享以工作区副本为准。

读路径（另一台电脑）：

1. 图片 `readImage` / `readImageRequest`、文件 `readFileStream` 先尝试官方集中库。
2. 若本机集中库缺失，则按内容寻址路径在所有已挂载工作区的 `.dsh/attachments/v1` 中查找同一对象；找到后原子复制到本机集中库作为缓存，再委托官方实现做原有完整性校验与请求变换。
3. `imageHostPath` / `fileHostPath` 同步方法在集中对象存在时返回原路径；否则返回已存在的工作区对象路径。
4. 本机请求图片缓存仍写到本机 `DSH_HOME/cache/attachments`，不进同步目录。

这样附件原始字节在发送时即进入同步工作区；B 上无需生成镜像、单独同步附件或修改会话引用，官方 UI 的图片/文件读取路径保持原样。

## 4. 安全、恢复与限制

- 只在官方持久化服务确认为 `SessionPersistence` + JSONL 实现时安装路由；类身份不符则不修改任何服务方法并记录错误。
- 安装/卸载通过 own-property patch + delete 恢复；额外后端挂载在 root scope，避免热重载中断正在写的 handle。
- 工作区日志/附件根不可写时：新会话可回退 central 并记警告，附件镜像失败会记录并在后续 flush 重试；不回滚会话内容。
- 旧集中会话不自动迁移。需要把旧会话同步到其他电脑时，应单独做离线迁移（本版本不执行）。
- 不并发运行是使用前提；内容寻址附件相同字节无冲突，但同一个追加式会话日志不能由两台电脑同时写。
- 相同 DSH 版本（0.4.0-rc.2）与相同插件版本部署在每台电脑；凭据、模型设置、插件配置、UI 缓存、投影缓存不随工作区同步。
- SeaFile 必须同步隐藏点目录 `.dsh`，并等待日志传输完成后再在另一台打开会话。
- header 和工具历史文本中的旧绝对路径字符不会改写；它们只是历史内容。运行时有效目录由 `workingDirectory` projection 决定。
- 仅重映射工作区主目录及可对应的子目录；工作区外的 Git worktree、外部绝对路径需自行保证两台电脑路径存在，或将 worktree 放在同步工作区内。
- 工作区归档、置顶、显示顺序是本地登记状态，不跨机同步。
- 依赖 DSH 0.4.0-rc.2 的官方服务接口与 JSONL 实现；声明 `engines.dsh: ^0.4.0-rc.2`，升级 DSH 后需重新验证。

## 5. 验证计划

1. `node:test` 纯函数测试：目录匹配、工作区归属、跨机 cwd 映射、附件引用扫描、摘要路径。
2. 路由/文件测试：模拟两个不同绝对路径的“A 电脑/ B 电脑”工作区目录，使用官方 JSONL 格式复制会话；验证 B 能读到 A header、按 id 打开、继续追加、列表包含，且 B 本地 cwd 由映射得到。
3. 附件测试：用官方附件库或同构对象写附件→镜像→删除 B 集中缓存→从工作区回填→官方读取/校验成功。
4. 安装到本机 desktop profile，用 `plugin_manager` 确认 `application: applied` 和 entry active；通过 `cordis_inspect`/状态文件确认各工作区 backend 挂载和会话挂接。
5. 在本机创建测试会话与附件，确认新文件实际出现在 `Desktop/.dsh`（或测试工作区）；验证旧 central 会话仍可见。

