# 验证记录

验证时间：2027-01-01（Asia/Shanghai）

环境：Windows，DSH Desktop `0.4.0-rc.2`，`desktop` profile，插件 `dsh-workspace-sync@0.1.0`。

## 已通过

### 1. 语法与纯函数测试

- `index.js`、`lib/core.js`、`lib/router.js`、`lib/attachments.js`、`lib/remap.js`、`lib/input.js` 全部通过 `node --check`。
- `test/core.test.mjs`：6 项通过。覆盖工作区路径、最长前缀匹配、跨机 cwd 映射、附件引用分类与非法文件名拒绝、官方内容寻址路径。
- `test/remap.test.mjs`：4 项通过。覆盖 `agent/created` 将缺失的异地 cwd 映射为本机工作区、保留存在的相对子目录、已有目录不修改、失败时明确拒绝。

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

### 3. 真实运行中的 Desktop Host 冒烟测试

通过 `plugin_manager install_bundle` 安装到 `desktop` profile，结果为 `application: applied`，`workspaces` 列表中出现 `dsh-workspace-sync`。

在运行中的 Host 内执行一次临时冒烟测试（测试入口在提交前已移除）：

- `sessionPersistence.create(header)` 对 `Desktop` 工作区被路由到工作区后端，未落到集中根。
- 写入一个 `turn/start` 事件并 flush 后，文件实际物化在 `C:\Users\webber\Desktop\.dsh\sessions\--C-Users-webber-Desktop--\session-workspace-sync-direct-.../session.v4.jsonl.zstd`。
- 该会话被 reconciliation 自动挂接到本机 `Desktop` 工作区。
- 在运行中的真实附件服务上执行一次会话上下文写入：会话专属的官方 `LocalAttachmentStore` 被挂载到 `C:\Users\webber\Desktop\.dsh\attachments\v1`。
- 写入结果：工作区 `files/.../native.txt` 与 `file-objects/...` 均存在；同一摘要对应的 `C:\Users\webber\.dsh\attachments\v1\files\...` 与 `file-objects\...` 均不存在。
- 附件计数：`workspaceWrites = 1, centralWrites = 0, workspaceStoresMounted = 1, mountFallbacks = 0`；`fileUploadsPatched = true`；路由器错误数为 0。
- 测试会话已通过路由的 `reserveDeletion` 删除；测试附件文件已清理；用户目录没有残留测试附件对象。

## 未能在本次自动验证中覆盖

- 没有第二台真实电脑和 SeaFile 服务可做真实双机同步；“A→B 不同绝对路径”的行为由两个独立工作区目录和独立 DSH_HOME 的官方组件集成测试模拟验证。两台电脑仍需安装相同版本并按 README 的前提使用。
- 没有通过浏览器点击上传按钮做完整 GUI 回归。真实官方 `fileUploads` 方法的上下文封装逻辑由同形状的 Cordis 服务集成测试覆盖，真实运行 Host 中的附件服务直接写入与“不写用户目录”由冒烟测试覆盖。
- Agent 工具通过 `agents.currentInitiator()` 归因到当前会话的分支没有由真实工具调用单独覆盖；代码在无会话上下文时保守回退旧集中库。
- 插件图标/描述详情页没有做可视截图核验（桌面自动化授权超时）。已检查 locale、SVG 尺寸/内容和清单导出；视觉渲染未验证。
- 没有真实打开一台来自另一台电脑的会话由真实 Agent 发消息。`agent/created` 重映射由单元测试覆盖；正式 `workingDirectory.set` 调用使用已激活的官方服务接口，仍建议首次双机使用时先发一条简单消息确认。
