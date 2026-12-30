# dsh-session-rehome

把 DSH 里的一条对话**原地搬到另一个工作区**：历史、标题、归档状态、**会话 id 全都不变**，不复制、不新建会话。

入口在侧栏对话行的「…」菜单里 —— **移动到其他工作区…** → 选目标 → 移动。

> DSH 没有一条"把会话搬到另一个工作区"的完整 API。这个插件做的是真搬家：搬日志 +
> 改写头部 `cwd` + 改工作区记账 + 让会话改跟自己目标工作区的环境。
> 详见下面的[它是怎么做到的](#它是怎么做到的)。

## 安装

```bash
dsh plugin --profile <profile> add dsh-session-rehome
```

在 DSH Desktop 里也可以走 **Plugins → 添加插件**，输入包名 `dsh-session-rehome`（或本仓库的本地路径）。

装完要**重启一次 DSH**：Host 半边是 Node 模块，不重启不会加载；之后刷新页面，菜单里才会出现这一项。

## 用起来

1. 鼠标移到侧栏里某个对话上，点 **…**；
2. 点 **移动到其他工作区…** —— 对话框只列出**别的**工作区（已经在里面的不会出现）；
3. 选一个、确认。列表立刻刷新，这条对话出现在目标工作区下面；
4. 打开它继续聊：它的 `cwd`、文件沙箱根、工具工作目录都已经在新目录里了，会话也会跟随目标
   工作区保存的环境（0.4）。

如果搬的正是屏幕上打开的那个对话，**刷新一次页面**再打开它 —— 浏览器手里那份是旧的。

## 连文件一起搬

对话干的活通常落在工作区目录里，而不在日志里。所以选好目标工作区后，对话框会同时向 Host 问一句
**这个对话改过哪些文件**，然后给你三个选择：

- **一起搬过去**（默认）—— 逐个复制到目标工作区，成功后再删除原文件；
- **复制过去** —— 原文件留在原地；
- **只搬对话，不带文件** —— 一个文件都不碰。

清单有两个来源，取并集：

1. **会话自己的日志**（主来源，持久）—— 每次 `write` / `edit` 这类工具调用都会把目标路径写进日志，
   对话**交付过**（`present`）的文件也按名字记在里面。所以一周前的对话和一分钟前的对话一样能列出来，
   重启也不影响——包括用 shell 脚本生成、但被交付过的文件。
2. **DSH 的逐轮变更记录**（`ctx.workspaceChanges`，补充）—— 每轮前后的 git 工作树快照 + 整文件
   副本，连 shell 命令改过的文件也抓得到。

两边都不猜。唯一的盲区是**用 shell 命令创建、又没交付过**的文件：它们只能靠来源 2，而那活在内存里，
只覆盖 DSH 本次启动之后的轮次。

Host 端强制执行的规矩：

| 情况 | 结果 |
|---|---|
| 文件在旧工作区之外（绝对路径、`..`、或符号链接指向别处） | 跳过 |
| 文件已经不在了 | 跳过 |
| 目标工作区里已有同一相对路径 | **跳过 —— 永远不覆盖目标文件** |
| 不是普通文件（目录、符号链接） | 跳过 |
| 单个超过 32 MiB，或超过 200 个 / 总计 256 MiB | 跳过 |
| 会话本身没搬成 | 文件一个都不动（先搬会话，再动文件） |

每个跳过都会带上原因；复制模式下源文件会保留到副本确认落盘为止。

文件搬完之后，插件对会话本身还做两件事：

- **改写会话里记录的路径** —— 只改那些**确实搬走/复制过去**的文件，被跳过的文件保留原路径（因为它
  确实还在原处，这才是诚实的）；
- **切换会话的工作目录**（0.4 走官方 `workspace-root/change` 事件，旧版本叫
  `working-directory/change`）—— 之后的相对路径、工具调用都落在新工作区，而不是继续往旧目录里写。
  只有已经起了 agent 的会话才有"目录"可切；只是打开着、还没跑过的会话，会在下次被加载时按新的
  header 初始化；
- **改随会话保存的环境**：如果日志里已有 `environment/change`，就把它改写成目标工作区的
  `defaultEnvironmentId`；活会话再通过 `session.append()` 追加一条新事件。从没记过环境的会话保持
  不动，由 DSH 在下一轮按目标工作区的默认环境自动记录。

屏幕上打开着的那个会话，内存里还是旧的历史：**重新打开它**（或刷新页面）才能看到改写后的路径；
但下一轮的工具调用已经用新目录了。

## 它会拒绝的情况

这些情况插件直接返回错误码，一个字节都不动：

| 情况 | 错误码 |
|---|---|
| 会话正在跑一轮（agent status = running） | `session-running` |
| 会话还没落盘（没发过消息） | `session-not-stored` |
| 子代理会话（`origin: subagent` 或 `delegationDepth > 0`） | `subagent-session` |
| 同一个 id 出现在多个项目目录下 | `duplicate-log` |
| 会话目录里有多份历史格式日志，或还有不认识的杂项文件 | `multiple-generations` / `session-dir-has-extras` |
| 目标工作区目录不存在 | `workspace-missing` |
| 写句柄里有没落盘的批次，刷盘失败 | `flush-failed` |

**正在跑一轮的会话宁可让你等一下，也不碰运行中的写链**：那一轮随时可能 append，搬家窗口里
挪目录会让事件写到一个不存在的路径。这是本插件和「正在回答也能搬」那类实现的核心取舍。

## 它是怎么做到的

DSH 0.4 把三件事分开了：

- 工作区的**主目录**在它的默认环境里（`environments[defaultEnvironmentId].resources[0].path`），
  工作区记录本身没有 `path`；
- 工作区**归属是显式的记账**（`workspace.sessionIds`），通过 `attachSession()` /
  `detachSession()` 改 —— 不再由 header `cwd` 推出；
- **会话日志的目录**仍由 `header.cwd` 推出（`projectKey`），而会话跟随哪个**环境**记在
  `environment/change` 事件里。

所以一次搬迁必须同时做这些事：

1. 日志从 `<sessions root>/<projectKey(旧cwd)>/<会话id>/` 搬到
   `<sessions root>/<projectKey(新cwd)>/<会话id>/`；
2. 日志第一帧里的 header `cwd` 改写成目标工作区的默认主目录 —— **只重压第一帧，后面所有事件帧
   逐字节原样保留**；
3. 改写日志里记录的随迁文件路径和已有的 `environment/change`（只改这些事件的 `data.id`，
   其余字段和无关帧保持逐字节不变）；活会话再追加一条指向目标环境的事件；
4. 目标工作区 `attachSession`、原工作区 `detachSession`；
5. 通过 `ctx.workingDirectory.set(agent, path)` 更新活 agent 的工作目录。

如果这条会话此刻正被 Host 持有（`ctx.sessions` 里有它，或有未关闭的写句柄），同时改写内存里
的 `header.cwd` 与写句柄的 header，让它之后继续往新位置写。

这些顺序不能颠倒：

- **搬文件前先 drain 并 flush 写句柄**。0.4 里活会话的 append 会先路由进 `handle.buffered`
  的短批量定时器；`handle.flush()` 只物化 header，**不会**排空这个缓冲。插件先调
  `handle.drainLive()`，再搬日志，最后再 flush 一次，让新的环境/工作目录事件落进新文件。
- **先 detach，再 attach**。反过来说这个 id 会同时记在两个工作区的记账表里，
  `validateStoredState` 会在下次启动时抛 `accounted by both`，**整个应用起不来**。
- **先改写已落盘的日志，再追加活事件**。原始日志改写不改变事件条数；之后追加
  `environment/change` 和 `workspace-root/change` 才是新事件。冷会话（没有活 Session/agent）
  只改已落盘的日志，下次打开时投影读到的就是新 header 和新环境。
- **改写 cwd 后重建注册表头部索引**。插件用 `replaceHeaderIndex(listStoredHeaders())` 刷新
  列表和后续归属操作用的缓存。（0.4 的 `attachSession` 本身已经不再校验 cwd。）
- **直接使用 WebServer 已经认证好的 Peer**。路由以 `auth: 'required'` 注册；0.4 的处理函数第三个
  参数就是已认证的 Peer，插件检查 `principal.kind === 'owner'`。**不要**再调用
  `ctx.connection.admit(request)`——它会访问关联服务 `connection:authentication`，调用方没有额外
  inject 时直接抛错，三个端点都会变成 500。

### 落盘是一个三步改名，不是一次 rename

1. 新日志以 `<生成名>.relocate-tmp` 写进目标目录 —— 这个名字不算 generation，后端看不见；
2. 源日志改名成 `<生成名>.relocate-old`；
3. `.relocate-tmp` 改名成规范名，然后删掉 `.relocate-old`、清掉空目录。

保证**任何时刻都不存在两份规范名日志**（后端发现同一 id 在两处会直接抛错，整个列表都读不出来）。

### 中断了怎么办

如果进程恰好在 2 与 3 之间挂掉，两边文件都还在：

- 新数据：`<目标目录>/session.v4.jsonl.zstd.relocate-tmp`
- 旧数据：`<源目录>/session.v4.jsonl.zstd.relocate-old`

把它们改名回 `session.v4.jsonl.zstd` 即可各自恢复。插件日志里有这对路径。

## 日志与端点

插件日志：`$DSH_HOME/logs/session-rehome.log`（默认 `~/.dsh/logs/session-rehome.log`），
一行一件事：挂载时的 client bundle 状态、每次搬迁的源/目标路径与字节数、每次拒绝的错误码。

同源、仅 owner。失败一律 `{"ok": false, "code": "...", "message": "..."}`。

| 端点 | 方法 | 入参 | 结果 |
|---|---|---|---|
| `/session-rehome/workspaces` | GET | — | `{ ok, workspaces: [{ id, title, path, environmentId, sessionIds }] }`（`path` 是默认环境的主目录） |
| `/session-rehome/move` | POST | `{ sessionId, workspaceId, files?: "none" \| "copy" \| "move" }` | `{ ok, sessionId, from, to, workspace, storage, memory, files, ... }` |
| `/session-rehome/file-plan` | POST | `{ sessionId, workspaceId }` | `{ ok, available, files, skipped, totalBytes, reason? }` —— 只预览，不改任何东西 |

## 自测

```bash
npm test    # rehome + files + environment + move
```

四个套件共 116 项检查，全部现场合成数据、不碰任何真实会话或工作区：

- `rehome.test.mjs`（27 项）：帧结构、字节守恒、header 封闭键集与键序、目录名与
  `projectKey(cwd)` 的一致性，以及各种拒绝条件；
- `files.test.mjs`（30 项）：路径越界（`..`、绝对路径、符号链接）、文件缺失、**不覆盖**目标已有
  文件、`copy` 保留源文件、`move` 只在复制落盘后才删源、嵌套目标目录、目录被跳过；
- `environment.test.mjs`（32 项）：从默认环境解析 0.4 工作区目录、只改写 `environment/change`
  事件、保留无关帧/字段、无事可做时保持逐字节不变，以及路由直接使用 WebServer 传入的 Peer、
  不再次调用 `connection.admit`；
- `move.test.mjs`（27 项）：用真实临时日志 + 假 Host 跑完整 `moveSession` —— 日志搬迁、归属
  互换、环境改写/追加、`drainLive` 顺序、attach-only 分支，以及拒绝没有可用目录的目标工作区。

## 已知限制

- **正在跑一轮的会话搬不了**，等它跑完再搬（这是刻意的安全取舍，见上）。
- **只用 shell 创建、且从未交付的文件是盲区**：它们只能通过内存摘要列出，也就是只覆盖 DSH 本次启动
  之后的轮次。交付（`present`）一次就能让它变成持久可查的。
- 一个会话同时只能属于一个工作区 —— 这是 DSH 的模型，不是插件的选择。
- 用的是几个包私有入口（`sessionPersistence.tracker.writers`、`workspaceRegistry.headers`、
  `replaceHeaderIndex`、写句柄的 `header` / `drainLive`）。每一处都做了 feature-detect：探测
  不到就退化或整体放弃，不会半途而废。DSH 换 rc 版本时这些可能变。
- **当前构建上验证过的是 DSH 0.4.0-rc.2**（Windows / Node 24.22.3）。本版本面向 v3 工作区存储和
  `environment/change`，`engines.dsh` 为 `^0.4.0-rc.2`。
- 需要 Node `^24.22.3 || >=26.13.1`（与 DSH 0.4 的要求一致，内置 zstd）。

## 同类插件

这个领域已经有两个成熟的实现，按需选：

- [`dsh-session-relocate`](https://www.npmjs.com/package/dsh-session-relocate) —— 能搬**正在回答**的
  对话，还带拖拽、批量、子对话级联。功能最全。
- [`dsh-move-to-workspace`](https://www.npmjs.com/package/dsh-move-to-workspace) —— 复制历史成新会话、
  归档原会话（**会话 id 会变**）。

`dsh-session-rehome` 的定位是最小实现：只做真移动，会话 id 不变，拒绝运行中的会话，
代码量小、可逐行审。

## License

MIT
