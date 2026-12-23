---
description: "面向部署方与维护者的随产品交付 JSONL 会话持久化后端说明，用于选择、配置或排查带可选 Zstandard 压缩的逐会话持久日志。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-jsonl

[English](README.md) | 中文

## 概述

`dsh-session-persistence-jsonl` 把每个会话存为当前的仅追加 JSONL 日志，并保留不可变的历史格式 generation——默认以带校验和的 Zstandard 帧存储，禁用压缩时以换行分隔的原始文本行存储。它通过持久化句柄提供当前逻辑 `SessionEvent` 流，因此格式迁移、压缩、历史解码与崩溃恢复仍是存储内部细节。当消费方需要按会话的磁盘文件时选择它；选择 `compression: 'none'` 后日志可作为纯文本按行读取。根目录是唯一必填配置；持久性、延迟实体化、[受支持的历史格式迁移](../session-format-catalog/README.zh.md)与撕裂尾部崩溃恢复都随后端提供。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当组合需要由按会话文件支撑的持久会话时挂载此后端。常用路径是显式的：加载会话服务、挂载后端，然后给出根目录。

### 何时选择

当消费方受益于每会话一份产物——导航、外部工具或可逐行读取的原始日志——时选择此后端。内置 profile 默认使用此提供者。[SQLite 提供者](../session-persistence-sqlite/README.zh.md) 是独立插件，在首次打开时导入现有 JSONL 历史。后端把会话保存在部署控制的根下：项目本地、共享、临时或集中式。

### 最小配置

```yaml
- name: '@deepseek-ai/dsh-session-store'
- name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: /absolute/path/to/session-logs
```

`root` 必填且无默认值：`process.cwd()` 默认值会随进程 cwd 变更而分散会话文件。现有根必须是可读目录；缺失根在第一次实体化时创建。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `root` | 必填 | 所有会话文件的根目录 |
| `compression` | `'zstd'` | 物理编码：`'zstd'` 带校验和帧，或 `'none'` 换行分隔 UTF-8 文本 |
| `listConcurrency` | `3` | 同时进行的目录、header 与 stat 读取上限，由该后端所有并发的列举共用 |

JSONL fork 创建先等待本进程中的父写者存储其已接受的事件（加入正在进行的关闭，或排空并 flush 打开的写者），再读取父会话的已存储日志，把其前 `endSeq` 个事件及其后的 continuation 写入子文件，然后返回写句柄。排空失败、父会话不存在、父会话日志无法读取，以及前缀超过父会话已存储事件数量，都会拒绝创建且不留下子会话。flush 一个由本进程创建且尚未物化的打开父会话会存储其 header。读取打开会等待本进程中正在关闭的写者排空后，再读取该会话历史；排空失败会停止打开。

实时事件的写入批处理不是配置：批处理窗口是该 seam 在每个写句柄内部的调度策略。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-session-persistence-jsonl)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 磁盘布局

每个会话在可读项目目录下获得一个会话自有目录。每个规范 generation 都以版本与文件名一致的物理 header 开始。当前格式为每个持久事件存储一行；冻结的 v0 与 v1 reader 也能理解其历史 packed Assistant delta 行。当前格式在 header 中存储 `isSeeded`，并从最后一个带标记的 `session/end-seed` 推导 inherited cut；历史 codec 则转换其数字 `seedLength`。格式 catalog 会在句柄暴露当前逻辑值之前完成该转换。当前存储记录使用下文所述的无损来源序列表示：

```text
<root>/
  .relocate.<sha256-of-id>.json  # relocation in progress; removed once it settles
  .relocate.<sha256-of-id>.json.<token>.tmp  # unpublished intent; removed at the next start once no relocation of that session runs
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.jsonl.zstd         # released v0, compressed root
      session.v1.jsonl.zstd      # released v1, compressed root
      session.v2.jsonl.zstd      # released v2, compressed root
      session.v3.jsonl.zstd      # released v3/current, compressed root
      session.jsonl              # released v0, raw root
      session.v1.jsonl           # released v1, raw root
      session.v2.jsonl           # released v2, raw root
      session.v3.jsonl           # released v3/current, raw root; later versions use vN
```

会话 id 在使用前被单射转义为一个安全路径段（无遍历、无冲突）。规范化 cwd 让项目目录保持可读、便于导航；规范化相同的 cwd 字符串共享项目目录，而会话 id 仍选择不同会话目录。运行时操作选择数值最高的规范 generation，格式拒绝诊断会点名该绝对路径，让操作者能找到构建拒绝解读的原始日志。

### 持久性与崩溃语义

会话延迟实体化：`create(header)` 不写入任何内容并返回持有的写句柄，句柄的第一次 `append` 通过无覆盖发布写入并 `fsync` 编码后的 header 与第一批——因此已创建但从未 append 的会话不留下任何磁盘内容，除非其所有者调用 `handle.flush()`，以无事件的单个 header 帧发布它。后续每个批次追加行或一个压缩帧，并在 append 完成前 `fsync`；捕获到写入或同步失败时把文件回滚到之前的字节长度。已提交事件绝不重写。relocate 只重新编码当前 header 记录；其后的事件记录逐字节保留，唯一例外是从撕裂尾部恢复出的完整记录，它们按写路径的方式重新编码。崩溃后，已存储日志保留被中断的最终轮次——已提交前缀中的每条记录都保留下来，由执行恢复的读方通过其写句柄追加合成 closer。不完整的最终原始行会被丢弃。撕裂的最终 Zstandard 帧只贡献其中完整解码出的 JSONL 记录；写句柄会截掉撕裂字节，并在第一次新批次之前持久重写这些恢复出的记录。完整已提交帧中的校验和、解压或结构失败以损坏拒绝。

当前代际扫描器在处理可恢复尾部之前，执行当前编解码器所有者的结构准入检查。已退役的必需 PTC 标签与 `request/header.header.system` 即使出现在较早的畸形行之后也会导致文件被拒绝；恢复绝不将它们作为普通损坏尾部数据截断。

卸载后端时，会先等待经由 `sessionPersistence` 注入所触发的消费者卸载，再移除实时事件监听器、排空并关闭剩余句柄。消费者必须在该注入作用域中注册清理；无依赖关系的作用域，以及显式关闭的 Session 或句柄，各自遵循其生命周期。通过代码挂载时，使用插件命名空间（`import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'`）调用 `ctx.plugin`，并通过 `ctx.sessionPersistence` 访问存储。

### 删除会话

`capabilities()` 报告 `delete: true`。`reserveDeletion(id)` 先登记一个进程内写认领，拒绝本进程对该 id 的写模式打开与创建，再获取 `session.lock`；没有目录的会话只取得认领。`reservation.delete()` 在项目目录内把会话目录重命名为 `<encoded-id>~deleting-<token>`，一步就让会话从所有查找中消失；随后释放锁与认领，并删除重命名后的目录及其中所有代际文件和临时文件。编码后的 id 绝不包含 `~deleting-`，所以列表会跳过并删除这类残留；删除失败只记日志，由之后的列表重试，崩溃发生在重命名之后留下的残留也按同样方式删除。取得锁后，`reserveDeletion` 读取所选日志的 header，若其中记录的是另一个会话就拒绝删除——大小写不敏感的文件系统会把这样的 id 解析到同一目录；header 无法读取时仍然允许删除，因为移除正是修复损坏日志的途径。删除不读取任何事件，因此删除历史格式的父会话绝不会迁移其子会话，fork 也保留复制的历史。

### 读取日志

已实体化的 `stat` 与 `list` 快照在转换后的逻辑 `header` 之外，通过 `formatStatus` 保留格式 catalog 的头部分类。它们还包含选中物理 generation 的 `location: { kind: 'jsonl', path }`。只读准备不会改变所选历史版本；发布后继之后，状态才变为 `current`。尚未实体化的待定 Session 省略 `formatStatus` 与 `location`。

`open(id, 'read'|'write')` 选择最高规范 generation。当前格式输入走普通快速路径。对于历史输入，只读 open 会单遍解码并迁移源、校验当前逻辑结果，然后在不发布后继的情况下返回。写 open 会在可用时复用按 revision 为键的 preparation，否则执行同一套 preparation，再按有界分片编码同目录临时文件、在 Worker Thread 中校验、复查源修订，并在返回前以不覆盖方式发布当前后继。源保持逐字节不变。如果源在 preparation 后发生变化，该次写 open 会失败，已经返回给读方的逻辑历史不会被替换；后续写 open 会针对新的 revision 重新执行 preparation。后端在 memo 化前冻结已解码的 event graph，并在此时将其标记为 `shared-frozen`；每个嵌套对象和数组都会冻结，句柄读取和 slice 即使为空也保留该状态。只有尚未实体化的 pending 空日志报告 `detached`。`stat(id)` 与 `list()` 只选择并转换最高 generation 的 header，不读取事件行，也不启动迁移；快照携带所选文件的 `sizeBytes` 与尽力而为的修订号。当前格式修订号标识该文件；历史格式修订号还包含持久化根目录中所选文件的指纹，因此子日志变化会使缓存的逻辑事件失效。指纹只读取文件系统元数据；无关变化也会保守地使历史修订号失效。一次 `list()` 为其历史条目共用一个全库指纹，并基于同一批 stat 结果计算该指纹。后续 `list()` 在文件修订号未变时复用上一次完整列举的 header，因此只读取已变化日志的 header。选择 `compression: 'none'` 后，日志是外部读取方可直接消费的换行分隔文本；压缩默认值必须经后端读取。

打包后的校验器向 Worker 传入绝对路径字符串，由单文件运行时通过内嵌文件系统解析。校验只有在 Worker 自然以退出码 0 结束后，才接受其成功响应。并发配额一直保留到该次退出；取消或 Worker 错误会先终止并等待 Worker 退出，再使校验失败。

历史正文准备通过 [V3→V4](../session-format-v3-to-v4/README.zh.md) 补齐父目录：从 header 找到候选直属子 Session，通过历史编解码器逐个读取其自身 descriptor，保留紧凑证据与来源修订。此过程不准备子目录，也不发布子后继。不可读或不支持的 header（包括损坏的 Zstandard header 帧）不参与发现，也不出现在 `list()` 中。直接访问损坏的压缩 header 仍会失败；header 的 I/O 错误与取消错误继续传播。子日志解码或 descriptor 字段失败会产生带子路径的警告；父目录没有完整条目时，通过 `subagent/catalog` 保留 header 身份信息。健康子项和已有父目录项仍可使用。打开损坏子 Session 时仍报告该子会话的错误。缺失、不支持或多个 descriptor 同样生成模式未知的目录项，不编造标签。已发布的未知条目仍可浏览；读取子历史时会重试实际日志，并从有效 descriptor 确定模式。准备返回、复用与发布前会重新检查成员集合及已检查来源的修订，也包括读取失败的子日志，使修复后的子日志能够使旧准备缓存失效。来源变化时只读打开重试一次，写打开拒绝发布。取消仍会中止操作。当前 V4 打开跳过发现，并在暴露事件前校验目录字段、唯一性及当前投递归属。

历史格式的 `stat` 与 `list` 修订号需要与根目录 Session 数量成正比的元数据工作。首次正文准备扫描所有所选 header 并解码直属子正文；复用准备缓存仍扫描成员集合并检查修订。只读访问从不发布升级，因此冷进程与被淘汰的准备缓存会重复这些工作。当前 V4 正文读取和修订号避开历史全库扫描。见[实测成本与诊断命令](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md#catalog-scan-measurements)。

<a id="relocating-a-session"></a>
### 迁移会话位置

`relocate(id, cwd)` 把已存会话移到 `sessionDir(root, cwd, id)`，并替换其 header cwd。它取得进程内写认领以及源、目标两个目录的写锁，因此任何进程中的写入方都会让它以 `SessionAlreadyOwnedError` 拒绝，读句柄则可以保持打开。活着的 Agent 在其宿主停止前一直持有会话的写句柄，所以本进程写句柄造成的拒绝会说明：重启宿主，并在任何东西恢复该会话之前搬迁。最高一代是历史格式的会话在读取日志之前就以 `Error` 拒绝：会话第一次写 open 时发布当前格式后继，所以消息说明先打开一次会话，再重启宿主，并在任何东西恢复它之前搬迁。随后后端在目标位置旁写出改写后的当前 generation——新的 header 记录、源文件旧 header 之后的已提交字节，以及从撕裂尾部恢复出的记录——并在 Worker Thread 中校验；Worker 判定副本不合格时以 `SessionPersistenceCorruptionError` 拒绝搬迁，Worker 未作判定就失败时以点名暂存副本的错误拒绝。保留的前几代以隐藏名移入目标目录，源当前 generation 被隐藏，发布新的当前 generation 即为提交点；此后前几代恢复原名，源目录被删除，只有含不认识文件的目录会保留并报告。源与目标位于不同文件系统、目标已含已存日志、或目标项目目录或会话目录是发现过程不列出的符号链接时，在移动任何会话文件之前拒绝；拒绝时删除本次搬迁建出的目标会话目录，而本次建出的目标项目目录保留。目标 cwd 规范化后的项目目录与源相同时，原地改写当前 generation。

除非其他写入方在此期间以同一 id 存下会话（见下文），每一步都对所有读方保持两条事实，包括不支持 relocate 的构建：至多一个目录含该会话的规范 generation，且最高一代的 header cwd 指向该目录。在隐藏源与发布目标之间会话不存在：`stat` 报告会话不存在，`list` 不列出它，`open` 以 `SessionPersistenceNotFoundError` 拒绝。在源被隐藏前一刻已定位到源的 `open` 或句柄读取会重新定位会话，在新位置读取它；会话不存在时以 `SessionPersistenceNotFoundError` 拒绝。根目录下的 `.relocate.<sha256>.json` 意图记录点名两个目录，直到搬迁落定。只有持有意图所点名两个目录之锁的一方才会恢复或删除意图，并在持锁后再读一次意图。relocate 先取得会话所在目录的锁，再落定该会话遗留的意图，发布自己的意图时不替换已有意图，因此在它取锁之前退出的搬迁留下的意图会被落定，而不会被覆盖。后端的第一次操作会恢复已退出进程留下的每条意图：目标当前 generation 不存在时回滚；存在且是被搬日志的延续时补完，即暂存副本还在时它以暂存副本开头，否则它的 header 记录除 cwd 外与被隐藏的源当前 generation 的逐字段相同，且它 header 之后的字节以该 generation 在 header 之后的已提交字节（意图里记录的长度）开头；与存储矛盾、或其目录被其他持有者占用的意图会保留并报告。任何恢复都不发事件：后端第一次操作时的恢复不发，relocate 落定意图时也不发。搬迁成功后，释放锁之后用 `ctx.parallel` 分发 `session-persistence/relocated`，等所有监听器结束后才返回；抛错或拒绝的监听器不影响其他监听器，搬迁仍然成功，每个失败的监听器记一条警告。目标发布之后搬迁即生效：之后失败的清理步骤或对已搬会话快照的读取只记警告，快照读取失败时返回搬迁后的 header 与一个任何 `stat` 都不会返回的 revision。

在隐藏源与发布目标之间退出的搬迁，会让会话保持不存在，直到某个后端恢复它：在某个进程的第一次操作时，或在对该会话的 relocate 落定意图时。已经跑过恢复的进程会一直看到会话不存在，而把不存在的会话当作新会话的调用方——Session Controller 的 adopt 与 agent loop 的配置会话启动都是——会以同一 id 存下新会话。因此后端在发布目标或恢复被隐藏的源之前，会在其他每个项目目录中查找该 id 的规范 generation；恢复还会识别位于目标处的新会话（其当前 generation 不是被搬日志的延续）与位于源处的新会话（恢复被隐藏的源会替换它）。任一情况下，搬迁停下，意图与隐藏文件保留原处，一条警告点名该意图，对该 id 的 relocate 以点名该意图的 `SessionPersistenceCorruptionError` 拒绝。在发布意图之前退出的搬迁会留下意图临时文件，以及只含锁文件的目标会话目录；另外，在 relocate 删除源目录时，取锁的一方可能重建源目录的锁文件。后端的第一次操作会在持有该会话各目录之锁时删掉这些残留，意图仍在、或目录被其他持有者占用的会话跳过。只含锁文件的目录只在同一会话存在于另一目录、或有意图临时文件点名该会话时才算残留，因此尚未存下第一个事件的 create 的目录会保留。这一清理也可能在 relocate 建好目标目录、尚未取锁时把它删掉；relocate 随后重建并再取一次锁，目录再次消失时以 `SessionAlreadyOwnedError` 拒绝。

停下的搬迁以非规范名保留原会话，其中 `<token>` 是意图的 `token` 字段：源会话目录中当前 generation 名为 `session.v4.jsonl[.zstd].relocating-<token>`，目标会话目录中每个前几代 `<name>` 名为 `<name>.relocating-<token>`，改写后的暂存副本名为 `session.v4.jsonl[.zstd].relocate-<token>.tmp`。这些文件与意图都要保留：被隐藏的当前 generation 与暂存副本各自含全部事件（暂存副本带新 header），被隐藏的前几代别处没有副本，意图被删后没有任何步骤再恢复被隐藏的文件，它们会无告警地一直留下。要恢复原会话，删掉新会话的 generation 文件——没有其他后缀的 `session.v4.jsonl[.zstd]`，位于 `list()` 报告的 cwd 对应的 `sessionDir(root, cwd, id)`——或把它移出根目录以保留其内容，然后重启进程或对该 id 调 relocate；恢复会回滚搬迁，原会话逐字节回到原处。新会话位于目标目录时只删这个文件，不要删整个目录：该目录还保存着被隐藏的前几代。

relocate 删除源目录时连同其持有的锁文件一起删除，因此写 open 在取锁后会再次解析会话，在建锁文件时发现目录消失也会再次解析（macOS APFS 上这一竞争以 EINVAL 失败，锁把它报告为该目录的 ENOENT）；若会话在此期间已被移走，该次 open 丢弃它重建的目录并重试一次。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节说明物理编码与写入路径；可观察约定已在[使用本包](#use-this-package)中说明。

### 设计理念

该后端拥有自己完整的存储运行时（`src/storage.ts`）：`JsonlSessionHandle` 承载逐句柄修改链、带固定批处理窗口与 single-flight 排空的已路由实时事件缓冲、单调读取与幂等 close；一个 tracker 持有进程内单写者认领、teardown 清扫所遍历的打开句柄集合，以及后端自己的会话监听器所路由进的已创建但未实体化待定会话。历史正文读取共享每个 Session 唯一的一次 Decode/Migrate preparation，按 revision 为键的有界 memo 让紧接的观察到恢复交接复用该解析；backend 在 memo 化前只对每个 event graph 深度冻结一次，因此后续 handle read 无需复制或再次冻结。只有写 open 才发布准备好的后继。本包暴露插件导出与配置类型——具体类是私有的，因此消费方只耦合 `ctx.sessionPersistence`，其可观察行为由共享 seam 测试套件（`runPersistenceContract`/`runLiveWritePathContract`）钉住。物理修订号组合 device、inode、size 与纳秒时间戳，供准备缓存、稳定读取重试及发布检查使用。历史格式的公开修订号还加入所选路径排序后及其物理修订号的 SHA-256 指纹；锁文件与保留但未被选中的代际不参与计算。

### 物理编码

默认产物是独立 Zstandard 帧 的标准拼接：一个仅包含 header 行的带校验和帧，后跟每个持久 append 批次一个带校验和帧，使用 Node 内置 Zstandard API 的默认压缩级别（无级别开关）。当前格式为每个事件写一行；`sourceEventSeqs` 使用无损存储形式：至少包含三个序列号的连续段会变成 `[start, end]` 区间对，其他列表原样保留；读取时会展开回精确的内存数组。历史迁移会复用一个 Zstandard decoder，让已解析行流经有状态格式 Stage，并通过一个压缩 context 以约 1 MiB 主线程分片流式写入当前记录，同时只保留最终当前事件、有界 decoder 状态与必需的序号重映射表。列表只读取并验证 header 帧。`compression: 'none'` 保留相同的存储形式逻辑行，但不使用帧压缩。一个根只属于一种编码：启动发现与定向查找会拒绝使用另一后缀的 generation；格式迁移保留已配置编码，而压缩转换、混合根回退与双写仍不受支持。冻结的 v0 与 v1 codec 仅为历史 generation 保留 packed-row decoder。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config` schema、后端服务类与文件存储原语 |
| [`src/storage.ts`](src/storage.ts) | JSONL 句柄、已路由实时事件缓冲、进程内写入者记账、监听器、teardown |
| [`src/format.ts`](src/format.ts) | 日志路径派生、header 编码与当前记录扫描 |
| [`src/generation.ts`](src/generation.ts) | 单遍历史还原、有界 stage 编码、源 revision 检查与排他后继发布 |
| [`src/migration-verifier.ts`](src/migration-verifier.ts) | stage 与竞争 generation 校验的 Worker 生命周期 |
| [`src/zstd.ts`](src/zstd.ts) | Zstandard 帧压缩、解码与帧扫描 |
| [`src/relocation.ts`](src/relocation.ts) | relocate 步骤、意图记录与崩溃恢复 |
| [`src/win32.ts`](src/win32.ts) | Windows write-through 发布、原地替换与目录创建 |
| [`src/deletion.ts`](src/deletion.ts) | 删除预留：重命名为残留、释放与残留删除 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享持久化模型逐步进入同级后端与物理格式决策。

- [会话持久化子系统](../../../docs/subsystems/persistence.zh.md)——后端无关的服务语义与提供方关系。
- [会话持久化 seam](../session-persistence/README.zh.md)——本后端实现的服务约定。
- [已发布 Session 格式迁移](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md)——不可变 generation、相邻迁移边与发布规则。

-----

<a id="model-experience"></a>
## 模型体验

### 恢复的对话历史

#### 模型看到什么

JSONL 存储不会向实时请求提供提示词或 schema。加载会恢复已存储的表层历史，并保留之前的请求 header 用于重建；新 loop 组合当前 envelope。恢复会用 `TOOL_NOT_STARTED` 平衡没有持久调用的 assistant 请求；持久调用无结果时则变为 `TOOL_OUTCOME_UNKNOWN`，它要求模型只重试只读或幂等工作，并验证可能的副作用或询问用户。嵌入式 Assistant stream 与仅日志 attempt 不会重复生成消息。

#### Token 影响

实时请求不新增 token。恢复后的 agent（智能体）会因保留的历史、当前 envelope，以及每个中断调用中以引用形式加入的修复结果文本而消耗 token。

#### KV Cache 影响

JSONL 存储不修改实时请求前缀。只有重建历史、当前 envelope 与模型路由匹配时，恢复 loop 才能重用提供方缓存；崩溃修复结果仅追加。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明本后端何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是任务积压。

- **格式迁移保留已配置编码，且只支持 catalog 中的链**——本 build 把受支持的历史代迁移到当前格式；更改压缩需要独立根，保留的旧版本不提供自动 fallback 或 downgrade 支持。
- **平铺文件存储布局不加载**——加载前使用独立根，或将预发布产物移入项目/会话目录布局。
- **压缩文件不能直接按行读取**——使用后端加载；或在写入新根前选择 `compression: 'none'`，供外部行读取方使用。
- **只有显式删除或 relocate 才会移除会话文件**——日志在 `root` 下累积，直到调用方通过 `reserveDeletion` 删除会话，或 `relocate` 在目标持久后删除源副本；不会按时间或大小剪枝。搬到另一个项目目录后，源项目目录留在原处，没有其他内容时为空。
- **搬迁后的前几代保留旧 header cwd**——只要当前 generation 存在，它们就不会被读取；手工删除当前 generation 会选中 header 指向另一目录的前一代，此后列出根目录会失败。搬迁期间会话短暂占用两倍空间。
- **relocate 只搬当前格式的会话**——最高一代是历史格式的会话要先打开一次，由此发布当前格式后继；打开它的宿主在停止前一直以写模式持有它，所以搬迁之前要重启宿主。
- **恢复分不清没有事件的被搬会话与 `createdAt` 相同的同 id 会话**——搬迁在源被隐藏、暂存副本已不在时停下后，恢复接受这样的目标当前 generation：其 header 记录除 cwd 外与被隐藏的源逐字段相同，且其后的字节以源的已提交字节开头。没有事件的会话没有可比较的字节，所以在目标处存下、header 只有 cwd 不同（`createdAt` 精确到毫秒也相同）的同 id 会话会被当作被搬会话：恢复把搬迁补完到它上面，并删除被隐藏的源。
- **看到搬迁中的会话不存在的 create 仍可能存下第二份**——`create` 在调用时检查 id，在第一次 append 时才存储。看到会话不存在、而第一次 append 发生在后端查找同 id 会话之后（这次查找先于发布目标或恢复源）的 create，会让该 id 出现在两个目录，此后列出根目录会失败，与两个进程在不同 cwd 下用同一 id 创建时相同。
- **每会话一个活动写入方**——写句柄认领在所属后端实例内排除第二个写入方，内核锁（`session.lock` 上的非阻塞 `flock(2)`；Windows 上为由该路径派生的命名内核信号量，零文件系统足迹）排除其他所有实例与进程；锁在以写模式打开既有产物时立即获取，新建会话则仅在首次实体化写入之前获取，因此未实体化的会话不留任何文件系统足迹。崩溃持有者的锁随其进程消亡，会话立即可再写入，而活着但卡死的持有者会阻塞写入方直到其进程退出（POSIX 上删除锁文件即放弃该排他；释放本身从不删除它，只有锁的持有者会删除它，且是连同它正在删除的会话目录一起删除）。发生过 relocate 之后，该排他还要求写入该根目录的每个进程都运行在取锁后再次解析会话的构建：没有这一检查的构建可能锁住 relocate 已删除的目录，并在新位置的写入方旁边追加。咨询式 `flock` 在部分网络文件系统（NFSv3）上不可靠，Windows 信号量名按登录会话隔离。
- **根作用域的并发卸载不保证顺序**——Cordis 可能在提供者等待消费者清理前，已将正在卸载的消费者移出注册表。此处的依赖顺序仅覆盖移除该提供者所触发的消费者卸载。
- **POSIX 实体化需要硬链接支持**——第一次 append 使用 `link()`，使同 id 竞态失败而不覆盖已提交日志；Windows 使用无替换 write-through rename。
- **POSIX 写入需要匹配的预编译系统 addon**——[`node-addon-system`](../../../native/system/README.zh.md) 提供异步 flock，无须在用户侧编译。addon 缺失时拒绝写入所有权；Windows 保留其信号量实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
