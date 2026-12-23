# Changelog

版本号与 GitHub Release 一一对应；`git tag vX.Y.Z` 会触发 CI 发布到 npm 并自动建 Release。

## v0.7.0

适配 DSH 0.3（0.3.0-rc.4）：
- `engines.dsh: ^0.3.0-rc.4`：显式声明支持的 DSH 版本（之前不声明 = 任何版本都加载）
- 协作取消：7 个工具把 `exec.signal` 传进 `waitFor`，调用被取消/超时时立刻结束等待（不杀 worker）
- `presentCall`：7 个工具都有 Web UI 卡片标题（派活 → opencode @ target 等）
- `isConcurrencySafe`：只读工具（花名册 list / 看进度 / 笔记查重）允许并行调用
- 自测 79 → 81 项

## v0.6.0

- 新增 `fleet_pipeline`：recon → verify → report → submit 阶段化编排，阶段间用交战笔记交接
- 硬门禁：`recon` 需 ≥1 条 http 事实才进 `verify`；`verify` 需 ≥1 条 exposure 事实才进 `report`
- `report` 阶段从事实渲染 finding 草稿到 `engagements/<target>/findings/<slug>.md`
- `submit` 阶段只返回 checklist 与重复项，**插件没有任何提交能力**
- 自测 67 → 79 项

## v0.5.1

- CI：推 tag 时自动创建 GitHub Release（标题带版本号，正文含 npm 链接与本版提交列表）

## v0.5.0

- 新增 `fleet_facts` 工具：engagement 交战笔记（列出已知事实 / 提交前查重 / 手工补一条）
- `fleet_dispatch` 接受 `target`：把该目标的已知事实注入简报，避免重复探测
- `fleet_result` 收工归档：从 handoff、部分输出与全文中抽事实落库，并回报重复项
- 抽取只认可人工复核的模式（URL + 状态码、组件版本、暴露面结论）；解析不到就写 `null`
- 自测 57 → 67 项

## v0.4.0

- 截止时间改成三段式：`0.85×T` 收尾窗口 / `0.95×T` SIGTERM 落盘 / `1.0×T` 硬截止
- 被收尾掐断的 run 记 `timeout`（不再算 worker 失败），保留 `handoff` 与 `partialTail`
- 简报加入 handoff 约定（边做边写、收到 SIGTERM 立刻落盘）
- `usageOf()` 采集 token 用量；`summary()` 聚合 token 与 handoff 统计
- 自测 48 → 57 项

## v0.3.2

- README 默认英文，中文移到 `README.zh.md`
- 注明「指挥官 / 军团 / 看门狗」借鉴自 sapper-v2
- 发布改走 GitHub Actions + Trusted Publishing（OIDC），无需 token；重推 tag 幂等跳过

## v0.3.1

- 中英 README 补充安装章节（Web UI / CLI / npm）

## v0.3.0

- README 重写：去掉外部出处与本机 agent 清单
- 新增「实战校准」8 条（代理假失败、退出码不可信、远端 done≠交付、交互式界面边界、成本闸、目录约定、复现命令先自测、热更边界）
- 系统提示词中性化；`agents.local.json` 承接本机覆盖

## v0.2.1

- HTTP 驱动任务完成后回读平台 transcript，`done` 才代表有交付

## v0.2.0

- 新增 `mcp`（批次型平台）与 `http`（任务型平台）协议驱动
- 运维日志落地 `fleet.log`（2MiB 轮转）

## v0.1.0

- 首个版本：五个工具、队列与槽位、截止、重试、磁盘状态与重启接管、简报三段式交付
