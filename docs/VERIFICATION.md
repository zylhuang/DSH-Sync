# 验证记录

验证时间：2027-01-01（Asia/Shanghai）

环境：Windows，DSH Desktop `0.4.0-rc.2`，`desktop` profile，插件 `dsh-workspace-sync@0.1.0`。

## 已通过

### 1. 语法与纯函数测试

- `index.js`、`lib/core.js`、`lib/router.js`、`lib/attachments.js`、`lib/remap.js`、`lib/input.js` 全部通过 `node --check`。
- `test/core.test.mjs`：7 项通过。覆盖工作区路径、最长前缀匹配、跨机 cwd 映射、附件引用提取/去重、官方内容寻址路径和原子复制。
- `test/remap.test.mjs`：4 项通过。覆盖 `agent/created` 将缺失的异地 cwd 映射为本机工作区、保留存在的相对子目录、已有目录不修改、失败时明确拒绝。

### 2. 官方组件集成测试

通过 DSH 自带 Electron 的 Node 模式运行 `test/integration.test.mjs`，使用 DSH 安装中真实的 `@deepseek-ai/cordis`、官方 JSONL 持久化后端、官方本地附件库和官方共享 seam，不使用 mock 存储格式：

- 在模拟电脑 A 的工作区创建原生 JSONL 会话，验证只写到 `A工作区/.dsh/sessions/.../session.v4.jsonl.zstd`。
- 将 A 的整个 `.dsh` 复制到路径不同的模拟电脑 B 工作区，并把 A 的原路径移走。
- B 能列出同步会话，header 中仍保留 A 的绝对 cwd（证明未改写 header），物理 location 在 B 工作区下。
- B 自动把同步会话挂接到 B 本地工作区。
- B 能读取 A 的日志并继续写入一个事件，重开后读到 2 个事件，格式仍是官方 v4 JSONL zstd。
- 删除路由到工作区后端；B 自己的旧集中历史仍可列出。
- 文件附件：A 从官方附件库保存并镜像到工作区，B 在空的集中附件库下能通过官方 `fileHostPath` / `readFileStream` 找到工作区副本、回填本机缓存并校验读取原文。
- 图片附件：用真实 PNG 经官方校验/规范化/存储，镜像到工作区；B 在集中库为空时通过官方 `imageHostPath` / `readImage` 回填并完成官方校验。

### 3. 真实运行中的 Desktop Host 冒烟测试

通过 `plugin_manager install_bundle` 安装到 `desktop` profile，结果为 `application: applied`，`workspaces` 列表中出现 `dsh-workspace-sync`。

在运行中的 Host 内执行一次临时冒烟测试（测试入口与测试附件在提交前已移除）：

- `sessionPersistence.create(header)` 对 `Desktop` 工作区被路由到工作区后端，未落到集中根。
- 写入一个 `turn/start` 事件并 flush 后，文件实际物化在 `C:\Users\webber\Desktop\.dsh\sessions\--C-Users-webber-Desktop--\session-workspace-sync-smoke-.../session.v4.jsonl.zstd`。
- 该会话被 reconciliation 自动挂接到本机 `Desktop` 工作区。
- 通过官方附件库保存的文件引用被镜像到 `Desktop\.dsh\attachments\v1\files\...` 与 `file-objects\...`，两个文件均存在。
- 路由器错误数为 0；插件状态记录 `createdInWorkspace=1, createdCentral=0`。
- 测试会话已通过路由的 `reserveDeletion` 删除；测试文件已清理。工作区只留下空的 `.dsh/sessions/...` 目录骨架和最近空目录，属于正常目录结构。

## 未能在本次自动验证中覆盖

- 没有第二台真实电脑和 SeaFile 服务可做真实双机同步；“A→B 不同绝对路径”的行为由两个独立工作区目录和独立 DSH_HOME 的官方组件集成测试模拟验证。两台电脑仍需安装相同版本并按 README 的前提使用。
- 没有完整体验浏览器上传按钮 → 会话事件 → 自动镜像的整条 GUI 路径。镜像函数和事件中附件引用提取分别通过了真实 Host 冒烟与单元测试；该串接逻辑只由代码审查覆盖。
- 插件的图标/描述详情页没有做可视截图核验（本会话的桌面自动化授权超时）。已检查 locale、SVG 尺寸/内容和清单导出；视觉渲染未验证。
- 没有真实打开一台来自另一台电脑的会话由真实 Agent 发消息。`agent/created` 的重映射由单元测试覆盖；真实的 `workingDirectory.set` 调用使用官方文档中已激活的服务接口，但仍建议首次双机使用时先发一条简单消息确认。
