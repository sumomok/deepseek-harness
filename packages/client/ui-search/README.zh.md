---
description: "⌘F 消息搜索浮层：流式读回 Host 全文检索结果，以可定位命中的形式呈现，带高亮片段与键盘导航。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-search

[English](README.md) | 中文

## 概述

`dsh-client-ui-search` 在工作区的所有会话之上放一个搜索框。输入即通过 `session/searchStream`（由 `ctx.sessionSearch` 提供）流式读回 Host 排序后的全文检索结果，并为每条命中渲染标题与高亮摘要。回车在存在事件位置时直接定位到命中消息，Esc 关闭浮层。面板对按键做防抖、取消被取代的流、在加载更多或索引构建重试期间保留已读页面，并实时同步归档可见性。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用本包

在桌面窗口中任意位置按 ⌘F（Windows / Linux 为 Ctrl+F）。Web 端用 ⌘⌥F，因为那里 ⌘F 与 ⌘⇧F 分别属于浏览器的查找栏和既有的会话搜索；两个入口是同一个命令 `search.messages`，改键位即同时生效。在 CodeMirror 编辑器（`.cm-editor`）内，未修改的默认 Mod+F 会放行给编辑器，而自定义改键与菜单触发仍会打开本面板。

浮层只持有查询词、已累积的命中结果、键盘选中项以及当前的流覆盖状态。它不持有传输状态——每次读取都走 `ctx.sessions.searchStream`，先流式接收 `matches` 批次，最后以 `done` 帧获知 `hasMore`、`available`、`complete` 及可选的索引 `progress.state`。

<a id="understand-the-implementation"></a>
## 实现说明

`src/client/index.ts` 是插件本体：注册字典、快捷键与 `shell.overlay` 条目，并管理防抖后的流生命周期。查询词在发送前会做清洗（移除 NUL 字符并在不劈开代理对的前提下截断到 500 个 UTF-16 码元）。序号与流计数器会丢弃被取代的旧流帧，同时把已冻结的前序页（`before`）与当前活跃窗口（`windowItems`）分开保存，因此索引准备期的有界指数退避重试永远不会覆盖已加载的页，也不会导致列表闪空。

`src/client/state.ts` 定义面板状态 `SearchPanelState`、`SearchResultRow` 以及派生自 `SessionSearchItem` 的字段与高亮类型。`src/client/SearchPanel.tsx` 是纯展示层：状态快照与回调经插槽的 inject 面传入，它自己不持有任何服务。

续读跟随 Host 的 `done.hasMore` 标志：点击加载更多或滚到底部时把已读命中冻结进 `before`，并发起 `{ expanded: true, seen, continuation: true }` 请求；若 `hasMore` 为假或扩展窗口未带来新命中则停止续读。归档会话会在客户端立即隐藏对应结果而无需往返 Host；取消归档会触发一次重新检索，使恢复的会话能够出现。

<a id="further-exploration"></a>
## 延伸阅读

- [会话检索](../../session-search/session-search/README.zh.md) 定义独立全文检索服务 `ctx.sessionSearch` 与流式帧结构。
- [会话控制器](../../api/session-controller/README.zh.md) 持有 `session/searchStream` Remote 及其客户端 `ctx.sessions.searchStream` 方法。
- [Web 客户端](../../../docs/subsystems/web-client.zh.md) 说明本包遵循的插槽与 inject 约定。

<a id="model-experience"></a>
## 模型体验

无。本包只为人渲染搜索结果，不触碰提示词、消息、模式、流或工具结果；它展示的已索引内容本就存在于模型已经读到的会话记录中。

#### KV Cache 影响

无；本包从不组装或发送模型请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 内容命中会携带 `revealSeq`，打开会话后滚动定位到命中事件；标题命中不含 `seq`，直接打开对应会话。
- 面板读取的是 Host 当前的索引状态。当 `available` 为 `false` 时展示不可用提示；当 `complete` 为 `false` 且索引仍在构建时，会按上限自动重试，之后再提示结果可能不全。
- 结果是平铺的，没有按会话分组；分组方案已出图，暂缓。
- 归档的会话默认排除在结果之外，与侧栏一致；暂无「包含已归档」选项。
- `tool-call` 摘要在重映射高亮偏移时会解码 JSON 转义序列；其余字段折叠连续空白并保留字面标点。

<a id="dev-note"></a>
### 开发备注

所有可见文案由字典持有，面板内没有字面文案。行内高亮基于 Host 返回的 `[start, end)` UTF-16 区间，经过合法性校验、可读文本重映射、代理对边界对齐、重叠区间合并与首命中前缀裁剪后直接渲染，不会二次检索摘要。
