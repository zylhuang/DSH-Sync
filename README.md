# DSH Workspace Sync

DSH `0.4.0-rc.2` 的 Host-only 插件：把**原生会话日志**、**会话引用的附件**和**会话运行期自动产生的文件**保存在各自工作区的 `.dsh` 中，并支持通过 SeaFile 等在多台路径不同的电脑之间同步、挂接与续聊。当前自动化端到端验证以 Windows 为主，Linux 的 npm CLI 模块解析及待验证项见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 功能

- 新会话的官方 JSONL 日志写入 `<工作区>\.dsh\sessions`，不是导出文件或 Markdown 镜像。
- 会话的图片/文件附件从写入起就直接保存到该会话所属工作区的 `.dsh\attachments\v1`，不是先写用户目录再复制；其他电脑直接读取同一份工作区对象，不回填用户目录。
- 会话运行期的超大工具结果 spill、bash/pwsh 子进程完整 stdout/stderr、模型请求用的图片转码缓存，以及 `document_convert` / `document_recalculate` 的 Office 输出，也按会话所属工作区写入该工作区的 `.dsh`，不再落在 `%TEMP%` 或用户的 `.dsh`。
- B 电脑自动发现同步来的会话，并挂接到 B 本机同名/对应的工作区。
- B 电脑打开 A 的会话时，使用官方工作目录接口把有效 cwd 切换到 B 本机目录，不改会话头与历史。
- 原有 `~/.dsh/sessions` 下的历史会话继续可读、可续写；工作区之外的会话仍走官方集中存储。
- 旧的中心会话不会自动搬动；可用显式的迁移工具按会话迁移到工作区 `.dsh`，工具会检查活跃会话、备份原文件并保留被其他会话共享的附件。

## 安装

在 DSH 的 Plugins 页面添加本地插件目录（把下面的占位路径替换为本仓库在本机的绝对路径）：

```text
<本仓库所在目录>\DSH-Sync
```

或让代理调用 `plugin_manager install_bundle`，目标为同一绝对路径。本包是纯 JavaScript ESM，无构建步骤、无额外 npm 依赖；官方 `@deepseek-ai/*` 包从正在运行的 DSH 安装中解析。

本包适用于 DSH Desktop，也适用于通过 npm 全局安装的 CLI/Web 版（包括 Linux）。0.3.1 起，即使 CLI 的启动脚本是符号链接（如 `/usr/local/bin/dsh`），也会通过它的真实路径找到 DSH 安装中的官方模块；插件运行逻辑不依赖 Electron。

安装后确认插件 `workspace-sync` 启用。每台需要共享会话的电脑都安装本插件。

## 同步前提

1. 两端 DSH 版本相同（本版针对 `0.4.0-rc.2`），插件版本相同。
2. 两端都已在本机 DSH 注册各自的工作区目录；B 的目录可以位于不同的用户名、盘符或路径。
3. SeaFile 同步完整工作区，包括 `.dsh`。
4. 不同时在两端运行 DSH；切换到另一台前**完全退出**源电脑的 DSH（关闭窗口不等于退出，检查托盘/进程），等待 SeaFile 显示同步完成后再在另一台打开会话。不要在源会话仍有工具/命令在运行时切换电脑。

## 配置

插件行默认配置：

```yaml
- id: workspace-sync
  name: dsh-workspace-sync
  config:
    scanIntervalMs: 5000       # 扫描同步日志并挂接新会话的间隔
    fallbackToCentral: true    # 工作区后端写失败时回退到官方集中存储
    routeAttachments: true     # 按会话所属工作区直接路由附件存储
    routeRuntimeFiles: true    # 路由工具 spill、子进程完整输出和 Office 转换输出
    remapWorkingDirectory: true
```

## 运行期文件放在哪里

对由插件存入工作区 `.dsh\sessions` 的会话，运行期文件布局为：

```text
<工作区>\.dsh\
  sessions\...                             原生 JSONL 会话日志
  attachments\v1\...                       图片/文件附件原始对象
  spill\session-<哈希>\...                 超大工具结果、子进程完整输出
  cache\attachments\request-images\...     图片请求缓存（可重建）
  office-kit\outputs\session-<哈希>\...    Office 转换/重算输出缓存
```

旧的中心存储会话仍保持官方旧位置：日志与会话附件在 `%USERPROFILE%\.dsh`，无法明确归属工作区的会话，其运行期文件回退到官方默认位置。凭据、profile、运行时安装，以及一个 Host 内跨所有工作区共享、可重建的搜索索引（`cache\session-search`）和投影检查点（`storages\session_projcache`）不会放进同步工作区。完整审计、每个目录的产生方与保留策略见 [docs/RUNTIME-FILES.md](docs/RUNTIME-FILES.md)。

## 迁移旧会话到工作区存储

本插件不会自动迁移旧的中心会话，但提供显式迁移工具。先 dry-run 查看计划（默认不改文件）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "$env:DSH_NODE_EXECUTABLE" .\tools\migrate-session.mjs `
  --workspace "<工作区的绝对路径>" `
  --session "<session-id>" --session "<另一个 session-id>"
```

确认计划无误后加 `--apply` 执行：

```powershell
& "$env:DSH_NODE_EXECUTABLE" .\tools\migrate-session.mjs `
  --workspace "<工作区的绝对路径>" `
  --session "<session-id>" --session "<另一个 session-id>" --apply
```

- 默认在线模式从 `workspace-sync` 的 `status.json` 读取实时 `liveSessions`，目标会话只要在 DSH 中处于打开/激活状态就拒绝迁移；DSH 已完全退出时才用 `--offline`（使用前必须确认没有 DSH 正在运行）。
- 迁移会把会话日志及它们引用的附件对象复制到该工作区的 `.dsh\sessions` 和 `.dsh\attachments\v1`。仍被其他会话引用的集中附件保留在集中库，同时在迁移工作区保留一份；只被这些会话引用的集中附件在迁移成功后移入本机备份。
- 目标会话的后代会话日志会一并迁移。会话日志的事件内容、seq、cwd 和附件引用不会被改写。
- 工具先在 `~/.dsh/workspace-sync/migrations/<时间戳>/staging` 写入副本，用官方 JSONL 后端验证后，再把原始日志和独占附件移入同一迁移目录的 `central` 下作为回滚备份，最后安装到工作区。备份会一直保留，确认迁移结果后可自行清理。
- 成功后插件会在下一次扫描中自动挂载新的工作区存储；如果侧栏没有立即刷新，刷新页面或重启 DSH 即可。
- 全局的投影检查点、搜索索引仍由 DSH 在本机继续使用/重建；历史消息里已经不存在的老临时 spill/Office 文件不会被迁移。迁移后新产生的运行期文件按当前版本进入工作区 `.dsh`。
- 无法扫描全部其他会话日志时，可加 `--keep-central-attachments`：日志仍迁移、附件仍复制到工作区，但集中库中的附件全部保留，不删除任何集中附件。

## 诊断与恢复

- 本机状态：`~/.dsh/workspace-sync/status.json`，包含已挂载工作区、根目录、`visibleSessions`（DSH 运行时实际可见的成员数）、`liveSessions`（当前 Host 中活跃的会话 ID）、挂接/补索引计数、最近 `list` 耗时，以及 `attachments`、`runtime`、`officeOutputs` 各自的路由、回退计数和最近错误。
- 本机日志：`~/.dsh/workspace-sync/plugin.log`。
- 停用插件后新会话回到官方集中存储；已经写入工作区的文件不会被删除，但需重新启用插件才能在 DSH 中继续列出它们。
- 不要手动移动正在写入的会话日志。旧会话请使用上面的迁移工具；它会检查活跃会话并备份源文件。

### 修复“false interrupted closer”损坏日志

如果打开同步来的会话时报错类似：

```text
stored log is corrupt: SessionFormatError: tool/result does not match an open turn and step
```

并且该日志是在源端仍运行时就开始同步/恢复，可能发生了两个写入时序交叠：DSH 的崩溃恢复把 `interrupted` 收尾事件插入到一个仍在继续执行的 turn 中间，随后迟到的 job/result 又落入了关闭后的 turn。这是日志事件流自身的结构损坏，不是路径映射失败。

本仓库提供离线修复工具，仅识别这种特定模式，其它损坏会拒绝处理。先完全退出两台电脑上的 DSH 并等 SeaFile 同步稳定，然后在拥有该文件的电脑上运行：

```powershell
# 默认 dry-run：只读取、生成临时修复副本并用官方后端验证，不改原文件
$env:ELECTRON_RUN_AS_NODE = '1'
& "$env:DSH_NODE_EXECUTABLE" .\tools\repair-session.mjs "<会话的绝对路径>\session.v4.jsonl.zstd"

# 验证通过后应用；会先备份到 ~/.dsh/workspace-sync/repairs/
& "$env:DSH_NODE_EXECUTABLE" .\tools\repair-session.mjs "<会话的绝对路径>\session.v4.jsonl.zstd" --apply
```

工具把错误的恢复收尾、无来源的孤立 job/result 替换为不参与轮次结构的惰性 `session/end-seed` 标记；所有真实消息、已登记工具调用与后续步骤保持原样，事件总数和 seq 不变，最终由官方 JSONL 后端重新打开验证。被替换的孤立工具结果本身没有对应的持久化 `tool/call`，无法成为合法工具结果，原文件完整保存在本机备份目录供回滚。修复后的文件会被 SeaFile 同步回另一台电脑；如果源电脑上的旧 DSH 仍在写，先不要启动它。

## 限制

只重映射工作区主目录及可对应的子目录；历史文本中的旧绝对路径不会改写。工作区归档/置顶等本地显示状态不跨机同步。旧集中历史及其附件、运行期文件不自动迁移，可用 `tools/migrate-session.mjs` 按会话显式迁移；跨工作区共享的搜索/投影缓存仍留在本机用户目录。详细行为与架构见 [docs/DESIGN.md](docs/DESIGN.md)，运行期文件审计见 [docs/RUNTIME-FILES.md](docs/RUNTIME-FILES.md)，测试覆盖与未验证项见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 开发与测试

纯函数测试位于 `test/`，使用 Node 内置测试运行器。当前开发环境通过 DSH 自带的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "$env:DSH_NODE_EXECUTABLE" .\test\core.test.mjs
```
