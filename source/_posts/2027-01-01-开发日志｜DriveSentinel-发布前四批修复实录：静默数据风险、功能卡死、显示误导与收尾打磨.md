---
title: 开发日志｜DriveSentinel 发布前四批修复实录：静默数据风险、功能卡死、显示误导与收尾打磨
date: 2027-01-01 23:30:00
categories:
  - AI Agent
tags:
  - 开发日志
  - 代码审核
  - Spring Boot
  - FastAPI
  - Vue3
  - PostgreSQL
  - PowerShell
  - 并发控制
  - 数据迁移
  - 安全加固
---

昨天刚把 DriveSentinel 收口到 `v2.4-portable`（`main` 落在 `43095ba`，见[《DriveSentinel v2.4 收口：深度只读审计 7+1、合并后加固与实库 E2E 全绿闭环》](/2026/12/31/2026-12-31-开发日志｜DriveSentinel-v2.4收口：深度只读审计7+1、合并后加固与实库E2E全绿闭环/)）。今天我没有急着打 release 发版，而是把上线前最后一轮真机排查和代码走查翻出来的问题老老实实清了一遍。

这轮排查一共拉出 23 条线索（18 项真机体验与边界问题 + 5 项代码静态审查问题）。我逐条对照源码跑了一遍复现，确认其中 **22 个是真实存在的缺陷机制**，排除了 **1 处误报**（`VIEWER` 角色调 AI 接口时，后端 `SecurityConfig` 其实已经用 `POST /api/** -> hasAnyRole("ADMIN", "OPERATOR")` 拦成 403 了，真正缺的只是前端按钮禁用），另外还有 **1 项在线 AI 联机链路**今天没实测。按影响轻重，我把这 22 个问题拆成四批依次清理：**静默数据风险 → 功能卡死/打不开 → 显示误导 → 收尾打磨**。整个过程版本号先保持 `v2.4-portable` 不变，预测模型继续 `BLOCKED` 不出假概率，物理盘直扫默认关闭。

<!-- more -->

{% note info %}
**2027-01-01 修复进度总览（`VERSION` 保持 `v2.4-portable`）**
- **第一批（已合入 `main`）**：通过 PR #4 合入 `main`（merge commit `dc97609`，保留 `0e59507`、`abae856` 两笔提交），`main` 四端 CI 全绿。
- **第二至四批（长分支 `fix/prelaunch-batches`，暂未合并）**：当前 HEAD 为 `43540b0`，共 7 笔提交（`1456537` → `3ad78a8` → `1764cbc` → `d9e4df3` → `962b8d5` → `9086f5a` → `43540b0`），分支四端 CI（`web` / `backend` / `python` / `windows`）已全部变绿，等我再复核一轮后统一合回主线。
- **当前本地全量回归（`43540b0`）**：前端 `35 pass / 0 fail` + `format:check` + `vite build` 通过；Java `79 run / 0 fail`；Python `195 passed, 2 skipped`；PowerShell `24` 个脚本 `0` 语法错；凭据模式扫描 `PASS`。
{% endnote %}

---

## 一、节奏调整：第一批先合主线，后面攒在长分支里统一收口

第一批修的是最吓人的 4 项静默数据风险，我走独立分支开了 PR #4 先合进 `main`。合完之后我调整了下开发节奏：如果后面三批每修三四个问题就开一次 PR、合并删分支，既碎又容易把历史切得太散。

所以我从 `dc97609` 拉了一条长分支 `fix/prelaunch-batches`，把第二、三、四批全部攒在一条分支上按轮推进：
- 每修一项都先写回归测试把 bug 复现打红，再改代码跑绿，不靠目测猜“应该好了”；
- 每轮推上去等 GitHub Actions 四个 job 全绿，我自己再逐行复查一遍 diff，查出边角漏洞就直接在同分支补一笔提交，全部收完再统一合进 `main`；
- 这几轮只修 bug 不加新特性，所以 `VERSION` 和页面版本展示全程维持 `v2.4-portable` 不动。

---

## 二、第一批：4 项静默数据风险（已合入 `main` `dc97609` / PR #4）

这一批修的都是那种平时不报错、但悄悄破坏数据或污染环境的隐患（`0e59507`，以及我自己逐行 review 后追加的备份脚本加固 `abae856`）：

| 项 | 我复现出的根因 | 修复做法 | 验证结果 |
| :--- | :--- | :--- | :--- |
| **1. `mvn test` 污染生产授权根文件** | `IncrementalAndScheduleTest` 漏配了 `sentinel.disk-ops.roots-file` 和 HMAC 密钥路径，跑单测时会带着合法签名直接改写仓库根目录的 `var/authorized-roots.json`，导致数据库和文件静默失步 | 给所有 `@SpringBootTest` 补齐临时目录隔离，并在 `pom.xml` Surefire 配好默认隔离路径；同时调整 `AuthorizedRootService` 优先级，让显式 `sentinel.disk-ops.*` 属性优先于环境变量（避免本机配了环境变量把测试写入又拐回生产路径） | 全量 `mvn test` 跑前跑后，生产 `var/authorized-roots.json` 的 SHA-256 哈希完全不变 |
| **2. `>16 MiB` 大文件迁移误报校验通过** | 之前为了省 IO，提交前复核源只对 `<=16 MiB` 重算哈希，`>16 MiB` 只比元信息元组；但在 Windows 上 `st_ctime` 是创建时间，同大小改写文件再还原 `mtime` 就能绕过校验 | 在 `migration_engine.py` 补了 `_recheck_source_before_commit`，不管文件多大，提交前一律重读做全量流式 SHA-256 + 元信息复核 | 100 MiB 文件实测平均耗时从 `0.3047s` 涨到 `0.3862s`（strict 模式 `0.3130s → 0.3697s`），开销很小但彻底堵死了漏洞；篡改回归测试先红后绿 |
| **3. 旧库清理脚本可能误删同前缀普通库** | `cleanup-legacy-restore-dbs.ps1` 的名字匹配太宽（`^ds_restore_prev_[A-Za-z0-9_]+$`），像 `ds_restore_prev_archive` 这种同前缀普通库也会命中，而且确认删库前不打印清单 | 和 `restore-postgres.ps1` 一起收紧匹配规则，只认历史上真实的无标签格式（合法 UTC 时间戳 + 8 位十六进制或 32 位十六进制）；删之前强制先打印编号清单并要求手动输入 `DROP <N>`，默认仍然只列不删 | 沙盒回归确认 `ds_restore_prev_archive` 被排除，历史格式旧库仍可正常清理 |
| **4. 失败备份残件挤掉有效恢复点** | `backup-postgres.ps1` 让 `pg_dump` 直接写最终文件名，失败残件既没 manifest 也不清理，保留裁剪只数文件个数，连挂两次就能把好的备份挤删掉 | 改成先写 `.tmp`，校验通过并生成 manifest 后再原子改名发布，失败残件在 `finally` 清理；保留裁剪只数有效成对备份。随后在 `abae856` 又补了两处防护：给 `Test-ValidBackupPair` 全程包上 `try/catch` 防畸形 manifest 冒泡报错，以及删过期备份时如果 `.dump` 删不掉就保留 `.manifest.json` 并发警告 | 保留 2 份下的「好→失败→失败→好」序列测试先红后绿，删文件失败与畸形 manifest 边界均已覆盖 |

PR #4 合并进 `main`（`dc97609`）时保留了两笔提交没有 squash。合完跑 `main` CI 时遇到一次小插曲：`windows` job 在无关老用例 `tests/pipelines/test_data_jobs.py::test_cancel_resume_integrity_and_persistent_job_history` 撞上了 `WinError 5` 共享冲突；我没改代码，只重跑了失败 job 就一次过绿（`186 passed, 2 skipped`）。

---

## 三、第二批：4 项功能卡死与恢复页补洞（长分支 `1456537`、`3ad78a8`）

第二批（`1456537`）主要解决实际操作里会直接卡死流程的 4 个问题，复查时又在恢复页多揪出两个边界洞，顺手在 `3ad78a8` 一起补齐：

1. **配了 Key 但断网时工单确认卡死（P1-3）**：之前前后端只允许 `NOT_CONFIGURED` 走人工确认，如果配了 Key 但本机断网或上游超时（`CONNECTION_UNAVAILABLE` / `TIMEOUT` / `HTTP_ERROR` / `UNAVAILABLE`），界面和接口都拦死没法推进。我把这些 LLM 不可达状态也纳入确定性校验通过后的显式勾选通道，前端明确写出故障原因，后端在工单计划和审计里标注「LLM 不可达，未经 LLM 研判，人工确认」。
2. **便携包移动目录后 Python 启动报错（C4）**：启动脚本原来只用 `Test-Path` 判断 `.venv` 里的 `python.exe` 在不在，整目录搬家后 `pyvenv.cfg` 和 editable 路径还指着老目录，启动直接崩。我在 `scripts/project-env.ps1` 加了实际探活 `Test-DriveSentinelPythonHealth`（用 `python -I -c` 真正导入依赖并输出纯 ASCII JSON，顺手避开了中文路径在 GBK 控制台下的乱码问题）和自愈重建 `Ensure-DriveSentinelPythonVenv`（失效就清掉 `.venv` 重新 `uv sync --frozen`，断网时自动退回 `--offline`），实测把整个目录挪走后能自动重建拉起。
3. **管理员账号管理界面缺失（P2-2）**：后端改密码、改角色、启禁用的接口早就写好了，前端 `AccountAdmin.vue` 却只有一个建号表单，跟 README 写的功能对不上。我把完整的账号列表、改角色、重置密码、启禁用补齐了，顺手把后端“不能禁用自己、不能降级最后一个启用管理员”的规则在前端也做了提示和拦截。
4. **恢复页进场 404 红框（P1-1）与两处补洞（`3ad78a8`）**：
   - 第一版先解决了进场双发 `/files` 请求和零恢复 `FAILED` 任务返回 404 红框的问题；
   - 复查代码时我又发现两个隐蔽漏洞：一是 `PENDING` 任务在 `listFiles -> refreshJob` 查 Python 拿到 404 后会被改写成 `INTERRUPTED`，结果原本给 `PENDING` 写的空分页分支根本走不到，前端对零恢复 `INTERRUPTED` 又主动查了一次文件吃红框；二是 `FAILED` 且 `recoveredCount > 0` 的任务如果 Python 侧元数据丢了，返回 200 空分页反而会把元数据丢失掩盖掉。
   - 我在 `3ad78a8` 把前后端逻辑对齐：前端跳过零恢复的 `PENDING`/`FAILED`/`INTERRUPTED`，后端只在 `recoveredCount <= 0` 的这三种状态下回 200 空分页，`recoveredCount > 0` 遇 404 原样报错；顺手把 `startRecoveryJob` 与 `loadAll` 的重复请求也收敛成了一次。

---

## 四、第三批：4 项界面显示误导（长分支 `1764cbc`）

第三批一笔提交 `1764cbc` 处理了 4 个容易把人看迷糊的显示问题，推上去后四端 CI 一次全绿（`web` 27s / `backend` 1m24s / `python` 1m20s / `windows` 1m35s）：

1. **增量迁移完成后进度卡在 40%（P2-4）**：`calcJobProgressPct` 原来直接算 `doneFiles / totalFiles`，增量迁移 5 个文件里 2 个拷贝、3 个未变更跳过，任务明明已经 `COMPLETED`，进度条却停在 `40%`（全部未变更时甚至显示 `0%`）。我把 `COMPLETED` 统一结算为 `100%`，`COMPLETED_WITH_ISSUES` 把正常增量跳过计入已处理但保留冲突/失败的保守进度；文件明细列也把「未变更（已验证/快速跳过）」和「冲突/占用跳过（保守保留）」区分开来，并在页面与导出报告里加上统一的校验口径说明。
2. **WDC `WUH`/`WUS` 企业盘被判成 `UNKNOWN`（P1-4）**：前端 `smartDisplay.ts` 和 Python `model_registry.py` 的 HDD 型号正则都漏掉了西数 Ultrastar 的 `WUH`/`WUS` 以及不带 `WDC ` 前缀的裸 `WD40EFPX`。我把两端正则同步补全为 `(?:wdc\s+)?wd[0-9][0-9a-z]*` 和 `[hw]u[hs][0-9]{4,}[a-z0-9]*`，补上 `WUH721816ALE6L4`、`WUS721816ALE6L4`、`WD40EFPX` 的单测，并确认不误伤 `WD_BLACK SN850X`（NVMe）和 `WDS500G3B0A`；模型依然保持 `BLOCKED` 不出概率。
3. **操作成功后旧的错误红框不消失（P2-8）**：`App.vue` 里 `ticketCreated()` 和 `ticketChanged()` 直接写 `notice.value`，忘了清掉之前留下的 `error.value`。我抽出 `bannerState.ts` 统一封装 `showNotice` / `showError`，让成功提示和错误提示严格互斥。
4. **`VIEWER` 账号还能点 AI 按钮（P2-7 前端部分）**：共享组件 `AiInsightPanel.vue` 忘了引用 `canOperate`，导致只读账号点脱敏预览、自检、生成按钮后直接吃后端 403。我给组件补上了 `canOperate` 禁用控制、需 `ADMIN/OPERATOR` 权限的说明以及点击守卫。

---

## 五、第四批收尾与基线崩溃窗口补修（长分支 `d9e4df3`、`962b8d5`、`9086f5a`、`43540b0`）

最后一批东西比较碎，涵盖后端并发、Windows 编码、性能瓶颈和前端细节，我拆成了后端/Python/脚本（`d9e4df3`）和前端交互样式（`962b8d5`）两笔主提交，外加两次验证后补修（`9086f5a` 和 `43540b0`）：

| 项 | 提交号 | 问题与我的修法 |
| :--- | :--- | :--- |
| **SSE 并发异常（P2-3）** | `d9e4df3` | `EventStreamService` 原先 `subscribe()` 先入表再发 `ready`，会和 `@Scheduled dispatch()` 竞争同一个 `SseEmitter`，且 `catch` 里裸调 `complete()` 在连接已关闭时会继续抛 `IllegalStateException`。我给每个连接加了 `sendLock` 与 `closed` 标记，用快照迭代并在安全封装里吞掉二次关闭异常，补了多线程并发测试 `EventStreamConcurrencyTest`（2/2 通过） |
| **`schtasks` 中文输出乱码（P2-5）** | `d9e4df3`、`9086f5a` | `_run_schtasks` 原先写死 `encoding="utf-8"`，中文 Windows 下的 GBK 输出全变成 `\ufffd`。改成抓原始字节按 UTF-8 → 系统多字节代码页/`gb18030`/`cp936` → `oem` 回退解码。推到 CI 后发现英文 Windows runner 上单字节 `cp437` 会抢在 `gb18030` 前把 GBK 字节静默解成框线符，于是补了 `9086f5a` 调整回退顺序，两端测试全绿 |
| **隔离区占用与释放字节对不上（P3-4）** | `d9e4df3` | 之前查看占用算上了 `quarantine-manifest.json`，清理释放却只算隔离文件本身。现在统一以 `size_scope="INCLUDES_MANIFEST"` 口径按清理前后真实磁盘差统计 `freed_bytes`，同时保留纯文件大小字段，在前端界面把两个口径一起写清楚 |
| **小文件多时基线 O(n²) 重写（C5）与崩溃窗口收敛** | `d9e4df3`、`43540b0` | 原来每迁完 1 个文件就全量重写一次 baseline JSON 并 `fsync`，400 个小文件要重写 400 次（累计序列化 `34,050,645 B`）。我改成每累计 50 条或 5 秒批量刷盘，400 文件压到了 **8 次**（重写次数降 **98.0%**，总字节降到 `763,528 B`，降 **97.76%**）。随后复查时想到一个边界：如果进程骤死后用户不是 `resume` 原任务而是开了**新增量任务**，窗口里最多 50 个已落盘但没进基线的文件会被判成假冲突；而且 `finally` 刷盘失败之前被 `except Exception: pass` 吞掉了。我在 `43540b0` 做了补修：`_classify_incremental_file` 遇到无基线或基线滞后、但目标和源内容 SHA-256 完全一致时，自动采纳为未变更并补记基线（哈希不一致仍保守报冲突保留目标），`finally` 刷盘失败改为打 `WARNING` 日志留痕 |
| **脚本与残留清理** | `d9e4df3`、`962b8d5` | `.venv` 自愈删除前加了重解析点检查（`Remove-DriveSentinelVenvDir`），遇到 Junction/Symlink 只删链接本身绝不递归删目标目录，并用真实 Windows Junction 写了回归；删掉了 `_copy_single_file_streaming` 已经没用的死参数 `strict_verify`；把 `SmartctlImport @imported` 也统一改走 `showNotice`；删掉 `aiInsightLogic.ts` 未使用的重复函数 `canUseAiInsight` |
| **前端细节与窄屏问题（P2-1 / P2-6 / P3-1 / P3-2 / P3-5）** | `962b8d5` | 1) `CollectionStatus.vue` 的 `pattern` 改成 `/v` 模式合法的 `[A-Za-z0-9_.\-]{3,80}`，与后端一致；2) `ScheduleManager.vue` 编辑 `DAILY` 切 `WEEKLY` 时自动选原星期或周一，提交前校验非空；3) `DataTasks.vue` 改成仅在有活跃任务且页面可见时 2 秒轮询，空闲停轮询、切后台（`visibilitychange`）暂停；4) `RESOLVED` 告警禁用静默与再次解决按钮并提示需先恢复；5) 针对约 980px 窄屏修掉加载期空状态闪烁（加 `!loading` 判断）、给裸 `class="button"` 补默认样式、让 `.version` 保持单行不折行（不动 `>1150px` 桌面布局） |

`43540b0` 推上去后，分支 CI 首轮在 `python` 和 `windows` 两个 job 撞上了两处老测试的偶发波动（`test_migration_jobs.py` 挂全局 `os.replace` 偶发撞上后台线程、`test_data_jobs.py` 的 Windows 并发读 `PermissionError`），不改代码只重跑失败 job 后一次 **4/4 全绿**（`python` 1m11s / `windows` 1m46s / `backend` 1m14s / `web` 27s）。

---

## 六、还没做完和还没实测的部分

写日志还是坚持老习惯，没测过的绝不写“已通过”：

- **长分支待统一合并**：`fix/prelaunch-batches`（HEAD `43540b0`）目前还没合进 `main`，等再核一遍整体 diff 后统一合并；
- **在线 AI 联机链路未复测**：配置真实 Key 的在线 AI 解释调用今天没有跑真机复测，准备合进主线后再单独测；
- **真实跨物理盘恢复未演练**：目前恢复链路仍以镜像文件、跨卷门禁和自动化测试为主，真物理盘直扫继续保持默认关闭；
- **历史回放清理入口暂未实现（P3-3）**：涉及交互形态与清理策略，等我想清楚具体设计再单独做；
- **窄屏样式待真机目视复核（P3-5）**：前端单测、CSS 契约和生产构建都过了，回头再在真机浏览器里切 `980px` 和 `1440px` 实看一遍；
- **几处低优先级边角**：隔离区清理期间若外部同时写入文件带来的字节差近似、`.venv` 内部嵌套 junction、`schtasks` 非中文单字节代码页样本，先记在待办里，后面有空再细化。

> 上一篇：[2026-12-31｜v2.4 收口：深度只读审计 7+1、合并后加固与实库 E2E 全绿闭环](/2026/12/31/2026-12-31-开发日志｜DriveSentinel-v2.4收口：深度只读审计7+1、合并后加固与实库E2E全绿闭环/)
