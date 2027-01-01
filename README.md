# DSH Workspace Sync

DSH `0.4.0-rc.2` 的 Host-only 插件：把**原生会话日志**和**会话引用的附件**保存在各自工作区的 `.dsh` 中，并支持通过 SeaFile 等在两台路径不同的 Windows 电脑之间同步、挂接与续聊。

## 功能

- 新会话的官方 JSONL 日志写入 `<工作区>\.dsh\sessions`，不是导出文件或 Markdown 镜像。
- 会话的图片/文件附件从写入起就直接保存到该会话所属工作区的 `.dsh\attachments\v1`，不是先写用户目录再复制；其他电脑直接读取同一份工作区对象，不回填用户目录。
- B 电脑自动发现同步来的会话，并挂接到 B 本机同名/对应的工作区。
- B 电脑打开 A 的会话时，使用官方工作目录接口把有效 cwd 切换到 B 本机目录，不改会话头与历史。
- 原有 `~/.dsh/sessions` 下的历史会话继续可读、可续写；工作区之外的会话仍走官方集中存储。

## 安装

在 DSH 的 Plugins 页面添加本地插件目录（把下面的占位路径替换为本仓库在本机的绝对路径）：

```text
<本仓库所在目录>\DSH-Sync
```

或让代理调用 `plugin_manager install_bundle`，目标为同一绝对路径。本包是纯 JavaScript ESM，无构建步骤、无额外 npm 依赖；官方 `@deepseek-ai/*` 包从正在运行的 DSH 安装中解析。

安装后确认插件 `workspace-sync` 启用。每台需要共享会话的电脑都安装本插件。

## 同步前提

1. 两端 DSH 版本相同（本版针对 `0.4.0-rc.2`），插件版本相同。
2. 两端都已在本机 DSH 注册各自的工作区目录；B 的目录可以位于不同的用户名、盘符或路径。
3. SeaFile 同步完整工作区，包括 `.dsh`。
4. 不同时在两端运行 DSH；切换到另一台前等待日志/附件传输完成。

## 配置

插件行默认配置：

```yaml
- id: workspace-sync
  name: dsh-workspace-sync
  config:
    scanIntervalMs: 5000       # 扫描同步日志并挂接新会话的间隔
    fallbackToCentral: true    # 工作区后端写失败时回退到官方集中存储
    routeAttachments: true     # 按会话所属工作区直接路由附件存储
    remapWorkingDirectory: true
```

## 诊断与恢复

- 本机状态：`~/.dsh/workspace-sync/status.json`，包含已挂载工作区、根目录、挂接会话计数和最近错误。
- 本机日志：`~/.dsh/workspace-sync/plugin.log`。
- 停用插件后新会话回到官方集中存储；已经写入工作区的文件不会被删除，但需重新启用插件才能在 DSH 中继续列出它们。
- 不要手动移动正在写入的会话日志。迁移旧会话请先退出 DSH，并另行备份。

## 限制

只重映射工作区主目录及可对应的子目录；历史文本中的旧绝对路径不会改写。工作区归档/置顶等本地显示状态不跨机同步。旧集中历史不自动迁移。详细行为与架构见 [docs/DESIGN.md](docs/DESIGN.md)，本次测试覆盖与未验证项见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 开发与测试

纯函数测试位于 `test/`，使用 Node 内置测试运行器。当前开发环境通过 DSH 自带的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "$env:DSH_NODE_EXECUTABLE" .\test\core.test.mjs
```
