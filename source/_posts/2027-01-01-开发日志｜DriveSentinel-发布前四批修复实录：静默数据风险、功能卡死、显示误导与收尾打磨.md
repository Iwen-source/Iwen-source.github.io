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

前一天刚把 DriveSentinel 收口到 `v2.4-portable`（`main` 基线 `43095ba`，见[《DriveSentinel v2.4 收口：深度只读审计 7+1、合并后加固与实库 E2E 全绿闭环》](/2026/12/31/2026-12-31-开发日志｜DriveSentinel-v2.4收口：深度只读审计7+1、合并后加固与实库E2E全绿闭环/)）。今天没有急着发版，而是先把发布前真机 QA 与代码审查翻出来的缺陷老老实实清了一遍。

本轮输入来自两份独立排查：**反重力真机 QA 18 项 + Codex 代码审查 5 项**，再由 Muse 对照仓库代码逐项验真，最终确认 **22 个真实缺陷机制**、排除 **1 处误报**（`VIEWER` 后端 403 门禁其实已在 `SecurityConfig` 中对 `POST /api/**` 生效，缺的是前端按钮禁用），另有 **1 项未测**（在线 AI 解释层）。按严重程度和影响面，这批缺陷拆成四批依次推进：**静默数据风险 → 功能卡死/打不开 → 显示误导 → 收尾打磨**。全天保持 `VERSION = v2.4-portable` 不迭代，所有红线（预测模型保持 `BLOCKED` 不输出假概率、物理盘直扫默认关闭、仓库保持私有、密钥不进仓库与日志）原封不动。

<!-- more -->

{% note info %}
**2027-01-01 当前状态总览（版本维持 `v2.4-portable`）**
- **第一批（已合并 `main`）**：通过 PR #4 合并至 `main`（merge commit `dc97609`，保留 `0e59507`、`abae856` 两笔提交），`main` 四 job CI 全绿。
- **第二至四批（长分支 `fix/prelaunch-batches`，尚未开 PR、尚未合并）**：最新 HEAD 为 `43540b0`，累计 7 笔提交（`1456537` → `3ad78a8` → `1764cbc` → `d9e4df3` → `962b8d5` → `9086f5a` → `43540b0`），分支四 job CI（`web` / `backend` / `python` / `windows`）已全部绿灯，待最终验收后统一合并。
- **本地全量回归基线（`43540b0`）**：Web `35 pass / 0 fail` + `format:check` + `vite build` 通过；Java `79 run / 0 fail`；Python `195 passed, 2 skipped`；PowerShell `24` 个脚本 `0` 语法错；凭据扫描 `PASS`。
{% endnote %}

---

## 一、流程调整：从逐批合并改为长分支攒批

第一批修的是最危险的 4 项静默数据风险，采用标准单批 PR（PR #4）先合入 `main`。从第二批开始调整了协作节奏：

- 不再每修完一小批就反复开 PR 和合入主线，而是从 `main`（`dc97609`）切出单条长分支 `fix/prelaunch-batches`，后续二、三、四批全部在这条分支上按轮提交。
- 每项修复强制「先写回归测试复现红灯 → 再改实现转绿灯」，每轮推送等分支四 job CI 全绿后停下交 Muse 逐项验收，发现遗漏立即在同分支补修，全部收口后再由统一指令合入 `main`。
- 整轮只修 bug，不递增版本号，前端展示与验收索引保持 `v2.4-portable` 不变。

---

## 二、第一批：4 项静默数据风险（已合并 `main` `dc97609` / PR #4）

第一批两笔提交（`0e59507` + 逐行审核加固 `abae856`）针对最隐蔽的数据损坏与环境污染问题：

| 项 | 复现根因 | 修复方式 | 验收结果 |
| :--- | :--- | :--- | :--- |
| **1. `mvn test` 污染生产授权根注册表** | `IncrementalAndScheduleTest` 未覆盖 `sentinel.disk-ops.roots-file` 与 HMAC 密钥路径，跑测试会以合法签名回写仓库根目录的 `var/authorized-roots.json`，造成 DB 与文件静默失步 | 隔离全部 `@SpringBootTest` 测试类并配置 Surefire 默认测试隔离目录；调整 `AuthorizedRootService` 优先级使显式属性 `sentinel.disk-ops.*` 优先于环境变量（同时在 PR 说明属性与环境变量不得指向不同路径）；加回归断言校验生产文件未被改写 | 跑全量 `mvn test` 前后生产 `var/authorized-roots.json` SHA-256 哈希完全不变 |
| **2. `>16 MiB` 大文件迁移误报校验通过** | 提交前源复核对 `<=16 MiB` 重算内容哈希，对 `>16 MiB` 仅比对元信息元组；Windows 上 `st_ctime` 为创建时间，同大小改写后恢复 `mtime` 可绕过检查 | 在 `migration_engine.py` 新增 `_recheck_source_before_commit`，对所有大小文件统一执行提交前全量流式 SHA-256 + 元信息复核 | 100 MiB 文件实测平均耗时 `0.3047s → 0.3862s`（strict 模式 `0.3130s → 0.3697s`）；同大小篡改 + 恢复 `mtime` 回归测试先红后绿 |
| **3. 旧库清理脚本可能误删同前缀普通库** | `cleanup-legacy-restore-dbs.ps1` 仅校验 `^ds_restore_prev_[A-Za-z0-9_]+$`，会把普通库 `ds_restore_prev_archive` 划入可删列表，且确认执行不先列清单与二次确认 | 与 `restore-postgres.ps1` 同步收紧为仅匹配历史无标签精确格式（合法 UTC 时间戳 + 8 位十六进制或 32 位十六进制）；删除前必须先打印编号清单并要求精确输入 `DROP <N>`，默认干跑只列不删保留 | 沙盒回归确认 `ds_restore_prev_archive` 被排除，历史格式旧库可正常清理 |
| **4. 失败备份残件挤掉有效恢复点** | `backup-postgres.ps1` 让 `pg_dump` 直写最终文件名且不清理失败残件，保留裁剪按文件数计数不校验 manifest，两次失败会挤掉好备份 | 改为先写 `.tmp` 临时文件，生成并校验 manifest 通过后原子发布，失败在 `finally` 清理；保留裁剪只统计有效成对备份 | `好→失败→失败→好` 保留 2 份序列测试先红后绿；PR 审核后在 `abae856` 补齐 `Test-ValidBackupPair` 整体 `try/catch` 保护与 `.dump` 删除失败时保留 `.manifest.json` 并发警告的回归测试 |

PR #4 以非 squash 方式合并至 `main`（`dc97609`）并清理了临时分支。合并后 `main` CI 首次运行时，`windows` job 在无关历史用例 `tests/pipelines/test_data_jobs.py::test_cancel_resume_integrity_and_persistent_job_history` 命中一次 `WinError 5` 共享冲突；未改代码仅重跑失败 job 后一次转绿（`186 passed, 2 skipped`），确认 `main` 四 job 全绿。

---

## 三、第二批：4 项功能卡死与恢复页补洞（长分支 `1456537`、`3ad78a8`）

第二批主提交 `1456537` 解决 4 个会导致页面打不开或流程卡死的问题，经 Muse 验收放行 3 项后，在 `3ad78a8` 补齐恢复页发现的两处边界漏洞与双发问题：

1. **配 Key 断网工单确认死锁（P1-3）**：前后端原先只对 `NOT_CONFIGURED` 放行无 LLM 人工确认，断网或上游超时产生 `CONNECTION_UNAVAILABLE` / `TIMEOUT` / `HTTP_ERROR` / `UNAVAILABLE` 时直接卡死。修复后在确定性校验通过的前提下，前后端同步开放显式勾选的人工确认通道，前端清晰提示故障原因，后端在工单计划与审计日志落盘「LLM 不可达，未经 LLM 研判，人工确认」。
2. **便携包移动目录后 Python 启动失败（C4）**：启动脚本原先只做 `Test-Path` 判断文件存在，整目录移动后旧 `.venv` 的 `pyvenv.cfg` 与 editable 路径映射失效导致启动报错。修复后在 `scripts/project-env.ps1` 增加 `Test-DriveSentinelPythonHealth`（通过 `python -I -c` 探活关键模块并输出纯 ASCII JSON 避免中文路径编码乱码）与 `Ensure-DriveSentinelPythonVenv`（探活失败自动清理 `.venv` 并执行 `uv sync --frozen`，联机失败回退 `--offline`），经隔离目录真实移动验证自愈通过。
3. **管理员账号管理 UI 缺失（P2-2）**：后端改密、改角色、启禁用接口早已齐全，前端 `AccountAdmin.vue` 只有建号表单。本轮补齐完整管理界面与单测，覆盖账号列表、修改角色、重置密码、启用/禁用，并同步后端防禁用自己与防降级最后一个启用管理员的前端提示。
4. **恢复页进场 404 红框（P1-1）及验收补洞（`3ad78a8`）**：
   - 初版提交修复了进场双发 `/files` 与零恢复 `FAILED` 任务 404 问题；
   - 验收指出两处隐患：`PENDING` 任务在 `listFiles -> refreshJob` 查 Python 404 后会被改写为 `INTERRUPTED`，原空分页分支变成死代码，且前端对零恢复 `INTERRUPTED` 仍主动发请求吃红框；另外 `FAILED` 且 `recoveredCount > 0` 时遇 404 被空分页吞掉会掩盖元数据丢失。
   - `3ad78a8` 同步收口：前端 `shouldLoadRecoveryFiles` 对零恢复 `INTERRUPTED` 同样跳过查文件，后端 `isZeroRecoveryEmptyEligible` 严格限定仅 `recoveredCount <= 0` 的 `FAILED/PENDING/INTERRUPTED` 返回 200 空分页（`recoveredCount > 0` 遇 404 原样抛错），顺手收敛 `startRecoveryJob` 与 `loadAll` 的双发请求。

---

## 四、第三批：4 项显示误导（长分支 `1764cbc`）

第三批一笔提交 `1764cbc` 全部一次通过验收，分支 CI 四 job 全绿（`web` 27s / `backend` 1m24s / `python` 1m20s / `windows` 1m35s）：

1. **增量迁移完成显示 40%（P2-4）**：`calcJobProgressPct` 仅用 `doneFiles / totalFiles` 结算，增量 5 个文件里 2 个拷贝完成、3 个未变更跳过时进度停在 `40%`（全未变甚至显示 `0%`）。修复后 `COMPLETED` 固定显示 `100%`，`COMPLETED_WITH_ISSUES` 计入正常增量跳过同时保留冲突/失败的保守进度；文件状态细分「未变更（已验证/快速跳过）」与「冲突/占用跳过（保守保留）」，并在页面与导出 Markdown 统一展示校验口径摘要。
2. **WDC `WUH`/`WUS` 企业盘误判 `UNKNOWN`（P1-4）**：前端 `smartDisplay.ts` 与 Python `model_registry.py` 的 HDD 型号正则都漏了 `WUH`/`WUS` 与裸 `WD40EFPX`。两端同步扩展为 `(?:wdc\s+)?wd[0-9][0-9a-z]*` 与 `[hw]u[hs][0-9]{4,}[a-z0-9]*`，补充 `WUH721816ALE6L4`、`WUS721816ALE6L4`、`WD40EFPX` 及防误伤 `WD_BLACK SN850X` / `WDS500G3B0A` 用例；模型仍保持 `BLOCKED`，不输出概率。
3. **成功不清除旧红框（P2-8）**：`App.vue` 的 `ticketCreated()` 与 `ticketChanged()` 直接写 `notice.value` 而未清 `error.value`。抽离纯逻辑 `bannerState.ts` 统一 `showNotice` / `showError`，避免成功绿框与过期错误红框并存。
4. **`VIEWER` 可点 AI 按钮（P2-7 前端半）**：共享组件 `AiInsightPanel.vue` 未引入 `canOperate`，导致只读账号点击预览、自检、生成按钮后吃后端 403。修复后统一按 `canOperate` 禁用全部 AI 按钮与确认复选框、展示需 `ADMIN/OPERATOR` 权限提示，并在点击处理器加角色守卫。

---

## 五、第四批收尾与崩溃窗口补修（长分支 `d9e4df3`、`962b8d5`、`9086f5a`、`43540b0`）

第四批拆为后端/Python/脚本稳健性（`d9e4df3`）、前端交互样式与残留清理（`962b8d5`）、英文 Windows CI 解码修正（`9086f5a`）以及验收后基线崩溃窗口语义补修（`43540b0`）：

| 类别 | 提交号 | 关键修复与量化/测试证据 |
| :--- | :--- | :--- |
| **SSE 并发推送加固（P2-3）** | `d9e4df3` | `EventStreamService` 给每个连接加 `sendLock` 与 `closed` 标志，`subscribe()` 在锁内完成入表与发送 `ready`，回调及时移除，`dispatch()`/`closeAll()` 快照迭代且吞并已关闭 emitter 二次 `complete()` 异常；`EventStreamConcurrencyTest` 2/2 先红后绿 |
| **`schtasks` 中文乱码（P2-5）** | `d9e4df3`、`9086f5a` | `_run_schtasks` 改抓原始字节经 `_decode_cmd_output` 解码：优先 UTF-8，遇非 UTF-8 字节按系统多字节代码页 → `gb18030`/`cp936` → `oem` 回退；`9086f5a` 修正英文 Windows CI 上单字节 `cp437` 抢先吃掉 GBK 字节成框线乱码的问题，双平台测试全过 |
| **隔离区占用/释放口径（P3-4）** | `d9e4df3` | `inspect_quarantine` 与 `prune_quarantine` 统一 `size_scope="INCLUDES_MANIFEST"`，按清理前后真实磁盘差统计 `freed_bytes`（含同步删减的 manifest 字节），同时保留 `freed_file_bytes`/`manifested_bytes` 并在前端双口径标注 |
| **基线批量刷盘（C5）与崩溃窗口收敛** | `d9e4df3`、`43540b0` | 由每完成 1 文件全量重写 JSON 改为每 50 条或 5 秒节流刷盘，400 小文件实测重写次数 `400 → 8`（**下降 98.0%**）、序列化总字节 `34,050,645 B → 763,528 B`（**下降 97.76%**）；`43540b0` 按方案 1 补齐进程骤死后开新增量任务的收敛语义：无基线或基线滞后但目标与源 SHA-256 一致自动采纳为 `UNCHANGED` 并补记基线，哈希不一致仍保守报冲突保留目标；`finally` 刷盘失败改为 `logger.warning` 留痕不再静默吞错 |
| **脚本与代码清理** | `d9e4df3`、`962b8d5` | `.venv` 清理前检查 `ReparsePoint`/Junction，仅删链接本身不递归删目标（Windows 真实 Junction 测试验证）；删除 `_copy_single_file_streaming` 死参数 `strict_verify`；`App.vue` `SmartctlImport @imported` 改走 `showNotice`；移除未使用的重复角色函数 `canUseAiInsight` |
| **前端交互与窄屏修复（P2-1/P2-6/P3-1/P3-2/P3-5）** | `962b8d5` | `CollectionStatus.vue` `pattern` 改为 `/v` 模式合法的 `[A-Za-z0-9_.\-]{3,80}` 对齐后端；`ScheduleManager.vue` 从 `DAILY` 切 `WEEKLY` 自动补原星期或周一并加校验；`DataTasks.vue` 空闲停轮询、页面隐藏（`visibilitychange`）暂停；`RESOLVED` 告警禁用静默并提示先恢复；窄屏（约 980px）修复空状态 `!loading` 闪烁、裸 `.button` 默认样式与 `.version` 单行不折行（桌面 `>1150px` 布局不变） |

最新提交 `43540b0` 推送后，分支 CI 首次运行在 `python` 与 `windows` 两个 job 命中两处既有历史偶发测试（`test_migration_jobs.py` 全局 `os.replace` 偶发撞上后台 daemon 线程、`test_data_jobs.py` Windows 并发读 `PermissionError`），未改代码仅重跑失败 job 后一次 **4/4 全绿**（`python` 1m11s / `windows` 1m46s / `backend` 1m14s / `web` 27s）。

---

## 六、如实记录：当前尚未完成与未验证项

- **长分支待统一合并**：`fix/prelaunch-batches`（HEAD `43540b0`）尚未开 PR、尚未合并进 `main`，等最终验收与合并指令后统一合入。
- **在线 AI 解释层未复测**：真实 Key 联机调用链路尚未做真机复测，计划在合并主线后另行安排。
- **真实跨物理盘恢复未测**：流式恢复仍以隔离镜像与单测/跨卷门禁验证为主，未做真实跨物理盘演练。
- **历史回放清理入口未做（P3-3）**：属于产品功能缺口而非单纯 bug，待产品决策后再排期。
- **窄屏视觉待真机对照（P3-5）**：前端单测、样式契约与构建已全部通过，约 `980px` 与 `1440px` 视口对比尚待在真机浏览器里目视复核。
- **低风险后续跟踪项**：隔离区清理期间若外部并发写入导致的字节差近似、`.venv` 内部嵌套 junction 场景、`schtasks` 非中文单字节代码页边界样本，已记入后续事项，不在本轮扩大改动。
