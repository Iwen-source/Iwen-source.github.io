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

这轮排查一共拉出 23 条线索（18 项真机体验与边界问题 + 5 项静态代码问题）。我逐条对照源码写复现、跑验证，确认其中 **22 个是真实存在的缺陷机制**，排除了 **1 处误报**（`VIEWER` 角色调 AI 接口时，后端 `SecurityConfig` 其实已经用 `POST /api/** -> hasAnyRole("ADMIN", "OPERATOR")` 拦成 403 了，真正缺的只是前端按钮禁用），另外还有 **1 项在线 AI 联机链路**今天没做真机复测。按影响轻重，我把这 22 个问题拆成四批依次清理：**静默数据风险 → 功能卡死/打不开 → 显示误导 → 收尾打磨**。整个过程版本号保持 `v2.4-portable` 不变，预测模型继续 `BLOCKED` 不出假概率，物理盘直扫默认关闭。

<!-- more -->

{% note info %}
**2027-01-01 修复进度总览（`VERSION` 保持 `v2.4-portable`）**
- **第一批（已合入 `main`）**：通过 PR #4 合入 `main`（merge commit `dc97609`，保留 `0e59507`、`abae856` 两笔提交），`main` 四端 CI 全绿。
- **第二至四批（长分支 `fix/prelaunch-batches`，暂未合并）**：当前 HEAD 为 `43540b0`，累计 7 笔提交（`1456537` → `3ad78a8` → `1764cbc` → `d9e4df3` → `962b8d5` → `9086f5a` → `43540b0`），分支四端 CI（`web` / `backend` / `python` / `windows`）已全部变绿，等我再复核一轮整体 diff 后统一合回主线。
- **当前本地全量回归（`43540b0`）**：前端 `35 pass / 0 fail` + `format:check` + `vite build` 通过；Java `79 run / 0 fail`；Python `195 passed, 2 skipped`；PowerShell `24` 个脚本 `0` 语法错；凭据模式扫描 `PASS`。
{% endnote %}

---

## 一、节奏调整：第一批先合主线，后面攒在长分支里统一收口

第一批修的是最危险的 4 项静默数据风险，我走独立分支开了 PR #4 先合进 `main`。合完之后我改了一下推进方式：后面三批如果每修三四个问题就开一次 PR、合并删分支，既碎又容易把主线历史切得太散。

所以我从 `dc97609` 拉了一条长分支 `fix/prelaunch-batches`，把第二、三、四批全部攒在一条分支上按轮提交：
- 每修一项都先写回归测试把 bug 复现打红，再改代码跑绿，不靠目测猜“应该没问题”；
- 每轮推上去等 GitHub Actions 四个 job 全绿，我自己再逐行复查一遍 diff，查出边角漏洞就直接在同分支补一笔提交，全部收完再统一合进 `main`；
- 这几轮只修 bug 不加新特性，所以 `VERSION` 和页面版本展示全程维持 `v2.4-portable` 不动。

---

## 二、第一批：4 项静默数据风险（已合入 `main` `dc97609` / PR #4）

第一批（`0e59507` + 逐行 review 追加加固 `abae856`）针对的是平时不报错、但会悄悄破坏数据或污染环境的 4 个坑。

| 项 | 我复现出的根因 | 修复做法 | 验证结果 |
| :--- | :--- | :--- | :--- |
| **1. `mvn test` 污染生产授权根文件** | `IncrementalAndScheduleTest` 漏配了 `sentinel.disk-ops.roots-file` 和 HMAC 密钥路径，跑测试会以合法签名回写仓库根目录 `var/authorized-roots.json`，造成 DB 与文件静默失步 | 隔离全部 `@SpringBootTest` 测试类并配置 Surefire 默认隔离路径；调整 `AuthorizedRootService` 优先级使显式 `sentinel.disk-ops.*` 属性优先于环境变量（避免本机环境变量把测试写入拐回生产路径） | 全量 `mvn test` 跑前跑后，生产 `var/authorized-roots.json` 的 SHA-256 哈希完全不变 |
| **2. `>16 MiB` 大文件迁移误报校验通过** | 提交前源复核对 `<=16 MiB` 重算内容哈希，`>16 MiB` 只比元信息元组；Windows 上 `st_ctime` 是创建时间，同大小改写后还原 `mtime` 可绕过检查 | 新增 `_recheck_source_before_commit`，无论文件大小一律提交前全量流式 SHA-256 + `fstat` 修订元组双重复核 | 100 MiB 文件平均耗时 `0.3047s → 0.3862s`（strict `0.3130s → 0.3697s`），同大小篡改还原 `mtime` 回归先红后绿 |
| **3. 旧库清理脚本可能误删同前缀普通库** | `cleanup-legacy-restore-dbs.ps1` 只校验 `^ds_restore_prev_[A-Za-z0-9_]+$`，同前缀普通库 `ds_restore_prev_archive` 也会命中，且删除前不先列清单和二次确认 | 收紧为仅匹配历史无标签精确格式（合法 UTC 时间戳 + 8 位 hex 或 32 位 hex）；删除前强制打印编号清单并要求手动输入 `DROP <N>` | 沙盒回归确认 `ds_restore_prev_archive` 被排除，历史格式旧库仍可正常清理 |
| **4. 失败备份残件挤掉有效恢复点** | `backup-postgres.ps1` 让 `pg_dump` 直写最终文件名且不清理失败残件，保留裁剪不校验 manifest，连挂两次会把有效恢复点挤删掉 | 先写 `.tmp`，校验并生成 manifest 后原子发布，失败在 `finally` 清理；保留裁剪仅统计 `Test-ValidBackupPair` 通过的成对备份；`abae856` 补充异常保护与 `.dump` 删除失败时保留 `.manifest.json` 并发警告 | 保留 2 份下的「好→失败→失败→好」序列及畸形 manifest、删文件失败边界全部先红后绿 |

### 2.1 核心代码：`>16 MiB` 大文件提交前全量流式复核（`migration_engine.py`）

之前为了少读一遍磁盘，对超过 `16 MiB` 的文件在目标回读校验窗口里只比对了 `_source_revision(os.fstat(...))`。在 Linux 上改写文件会刷新 `ctime`，但在 Windows 上 `st_ctime` 是文件**创建时间**——同大小覆盖文件内容后再 `os.utime` 把 `mtime` 还原回去，整个 stat 元组纹丝不动，源盘和目标盘内容已经不一致却照样报校验通过。

我干脆抽了 `_recheck_source_before_commit`，保持 `O(chunk_size)` 恒定内存，不管文件多大、也不管开没开 `strict_verify`，提交前一律重读一遍源文件校验完整 SHA-256 再核 `fstat`：

```python
# services/prediction/app/migration_engine.py（0e59507：全量流式提交前源复核）
def _recheck_source_before_commit(
    current: Any,
    *,
    expected_size: int,
    expected_sha256: str,
    expected_revision: tuple[int, ...],
    chunk_size: int,
) -> None:
    """提交目标前对源文件执行全量流式 SHA-256 与 stat 修订元组双重复核。

    无论文件是否超过 16 MiB、也无论 strict_verify 是否开启，均执行全量内容复核
    （恒定 O(chunk_size) 内存，不降级为仅比元数据或抽样），防止 Windows 上 st_ctime
    为创建时间导致同大小改写并还原 mtime 后误报校验通过。
    """
    read_chunk = max(int(chunk_size or DEFAULT_CHUNK_BYTES), MIN_CHUNK_BYTES)
    hasher = hashlib.sha256()
    total_read = 0
    while True:
        buf = current.read(read_chunk)
        if not buf:
            break
        total_read += len(buf)
        if total_read > expected_size:
            raise SourceChangedError("源文件在目标校验期间大小已变化，请重新迁移")
        hasher.update(buf)
    if total_read != expected_size or hasher.hexdigest() != expected_sha256:
        raise SourceChangedError("源文件在目标校验期间内容已变化，请重新迁移")
    if _source_revision(os.fstat(current.fileno())) != expected_revision:
        raise SourceChangedError("源文件在目标校验期间已变化，请重新迁移")
```

拿 `100 MiB` 文件实测了性能开销：普通模式均耗时 `0.3047s → 0.3862s`，strict 模式 `0.3130s → 0.3697s`，多花不到 90 毫秒换来彻底杜绝静默错判，完全值。

### 2.2 核心代码：备份有效成对校验与异常隔离（`backup-postgres.ps1`）

第一版修完临时文件原子发布后，我逐行复查 PR #4 diff 时又抓出两处细微漏洞：一是 `Test-ValidBackupPair` 里只有 `ConvertFrom-Json` 包了 `try/catch`，如果历史 manifest 里 `size_bytes` 是畸形字符串或者旧 dump 被锁，强转 `[int64]` 和 `Get-FileHash` 会直接抛异常，导致**新备份明明已经发布成功，脚本却以失败退出**；二是裁剪旧备份时用 `-ErrorAction SilentlyContinue` 先删 `.dump` 再删 `.manifest.json`，万一 `.dump` 被占用删不掉但 `.manifest.json` 删掉了，反而把一份好备份降级成了无 manifest 的残件。

我在 `abae856` 把整段校验包进 `try/catch` + `[int64]::TryParse`，并在裁剪删除时改为先检查 `.dump` 是否真的删掉，没删掉就保留 `.manifest.json` 并输出警告：

```powershell
# scripts/backup-postgres.ps1（0e59507 + abae856：有效成对备份校验）
function Test-ValidBackupPair {
    param(
        [Parameter(Mandatory = $true)][System.IO.FileInfo]$DumpFile,
        [Parameter(Mandatory = $true)][string]$DatabaseName
    )
    try {
        if (-not (Test-Path -LiteralPath $DumpFile.FullName -PathType Leaf)) { return $false }
        if ($DumpFile.Length -le 0) { return $false }
        $mfPath = $DumpFile.FullName + '.manifest.json'
        if (-not (Test-Path -LiteralPath $mfPath -PathType Leaf)) { return $false }
        $mf = Get-Content -LiteralPath $mfPath -Raw -Encoding utf8 -ErrorAction Stop |
            ConvertFrom-Json -ErrorAction Stop
        if ($null -eq $mf -or $mf.archive_verified -ne $true -or $null -eq $mf.table_counts) { return $false }
        if ($mf.database -and ([string]$mf.database -ne $DatabaseName)) { return $false }
        if ($null -ne $mf.size_bytes) {
            $parsedSize = [int64]0
            if (-not [int64]::TryParse([string]$mf.size_bytes, [ref]$parsedSize)) { return $false }
            if ($parsedSize -ne $DumpFile.Length) { return $false }
        }
        $expectedSha = ([string]$mf.sha256).Trim().ToLowerInvariant()
        if ($expectedSha -notmatch '^[0-9a-f]{64}$') { return $false }
        $actualSha = (Get-FileHash -LiteralPath $DumpFile.FullName -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
        return ($actualSha -eq $expectedSha)
    } catch {
        return $false
    }
}
```

PR #4 以非 squash 方式合入 `main`（`dc97609`）后，`main` CI 首次跑 `windows` job 在无关老用例 `test_data_jobs.py::test_cancel_resume_integrity_and_persistent_job_history` 命中了一次 `WinError 5` 共享冲突；我没改代码，只重跑失败 job 就一次过绿（`186 passed, 2 skipped`）。

---

## 三、第二批：4 项功能卡死与恢复页补洞（长分支 `1456537`、`3ad78a8`）

第二批（`1456537`）修的是会让页面打不开或主流程直接死锁的 4 个问题，复查时我又在恢复页多揪出两个边界洞，顺手在 `3ad78a8` 一起补齐：

1. **配了 Key 但断网时工单确认卡死（P1-3）**：之前前后端只对 `NOT_CONFIGURED` 放行无 LLM 人工确认，断网或上游超时产生 `CONNECTION_UNAVAILABLE` / `TIMEOUT` / `HTTP_ERROR` / `UNAVAILABLE` 时前后端直接拦死。我把这些不可达状态纳入确定性校验通过后的显式勾选通道，前端明确展示故障原因，后端在工单计划与审计日志落盘「LLM 不可达，未经 LLM 研判，人工确认」。
2. **便携包移动目录后 Python 启动失败（C4）**：启动脚本原来只用 `Test-Path` 判断 `.venv/Scripts/python.exe` 在不在，整目录搬家后 `pyvenv.cfg` 和 editable 路径映射还指着老目录，启动直接崩。
3. **管理员账号管理 UI 缺失（P2-2）**：后端改密、改角色、启禁用接口早就写好了，前端 `AccountAdmin.vue` 却只有一个建号表单。我补齐了完整管理界面和单测，并同步了后端防禁用自己、防降级最后一个启用管理员的前端拦截提示。
4. **恢复页进场 404 红框（P1-1）与两处补洞（`3ad78a8`）**：
   - 第一版解决了进场双发 `/files` 和零恢复 `FAILED` 任务 404 红框；
   - 复查代码时我又发现了两个隐蔽漏洞：一是 DB 里的 `PENDING` 任务在 `listFiles -> refreshJob` 查 Python 拿到 404 后会被改写为 `INTERRUPTED`，结果原空分页判断条件 `FAILED || PENDING` 根本命不中，前端对零恢复 `INTERRUPTED` 又主动查文件吃红框；二是 `FAILED` 且 `recoveredCount > 0` 的任务如果 Python 侧元数据丢失返回 404，被空分页吞掉反而会掩盖真实报错。我在 `3ad78a8` 对齐了前后端边界，并顺手收敛了 `startRecoveryJob` 抢先改 `selectedJobId` 导致的双发请求。

### 3.1 核心代码：便携包目录移动探活自愈与重解析点保护（`scripts/project-env.ps1`）

这里我踩过一个很实在的 Windows 中文路径坑：为了不让当前工作目录干扰 editable 路径检查，探活必须加 `python -I`；但 `-I` 会忽略 `PYTHONUTF8=1`，在中文 Windows 控制台下路径里的中文字符会按 GBK 输出而 PowerShell 按 UTF-8 读取，直接乱码。最后用 `json.dumps(..., ensure_ascii=True)` 输出纯 7 位 ASCII JSON 再 `ConvertFrom-Json` 彻底解决。第四批我又给清理逻辑补了 `Remove-DriveSentinelVenvDir`，删除 `.venv` 前先检查是不是 Junction/Symlink 重解析点，避免递归删穿外部目标目录：

```powershell
# scripts/project-env.ps1（1456537 + d9e4df3：隔离探活 + 重解析点安全移除）
function Test-DriveSentinelPythonHealth {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$ProjectRoot)
    $resolvedRoot = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\', '/')
    $python = Get-DriveSentinelVenvPythonPath -ProjectRoot $resolvedRoot
    if (-not (Test-Path -LiteralPath $python -PathType Leaf)) { return $false }
    $expectedVenv = [IO.Path]::GetFullPath((Join-Path $resolvedRoot '.venv')).TrimEnd('\', '/')
    # -I 隔离 CWD 强制验证 editable 映射；ensure_ascii=True 输出纯 ASCII JSON 避开中文路径编码问题
    $probeCode = 'import json, os, sys, fastapi, uvicorn, pipelines; print(json.dumps([os.path.realpath(sys.prefix), os.path.realpath(pipelines.__file__)], ensure_ascii=True))'
    try {
        $rawOut = @(& $python -I -c $probeCode 2>$null | Where-Object { $_ -and $_.Trim() })
        if ($LASTEXITCODE -ne 0 -or $rawOut.Count -lt 1) { return $false }
        $paths = @($rawOut[-1].Trim() | ConvertFrom-Json)
        if ($paths.Count -lt 2) { return $false }
        $actualPrefix = [IO.Path]::GetFullPath([string]$paths[0]).TrimEnd('\', '/')
        $actualPipelines = [IO.Path]::GetFullPath([string]$paths[1])
        $cmp = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
        if (-not $actualPrefix.Equals($expectedVenv, $cmp)) { return $false }
        return $actualPipelines.StartsWith($resolvedRoot + [IO.Path]::DirectorySeparatorChar, $cmp)
    } catch {
        return $false
    }
}

function Remove-DriveSentinelVenvDir {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    $isReparse = (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) -or (-not [string]::IsNullOrEmpty($item.LinkType))
    if ($isReparse) {
        if ($item -is [IO.DirectoryInfo]) {
            [IO.Directory]::Delete($item.FullName, $false) # 仅删链接本身，绝不递归删除外部目标
        } else {
            $item.Delete()
        }
        return
    }
    Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
}
```

### 3.2 核心代码：恢复页零恢复空分页边界（`RecoveryJobService.java`）

后端把空分页准入条件抽成单一方法 `isZeroRecoveryEmptyEligible`，明确只有在 `recoveredCount <= 0` 且状态为 `FAILED / PENDING / INTERRUPTED` 时才把 Python 404 转成 200 空分页；只要任务曾经恢复过文件（`recoveredCount > 0`），404 必须原样抛给前端提示元数据丢失：

```java
// services/backend/src/main/java/com/drivesentinel/RecoveryJobService.java（3ad78a8）
static boolean isZeroRecoveryEmptyEligible(RecoveryJob job) {
  if (job == null || job.recoveredCount > 0) return false;
  String status = job.status == null ? "" : job.status.toUpperCase(Locale.ROOT);
  return "FAILED".equals(status) || "PENDING".equals(status) || "INTERRUPTED".equals(status);
}

// listFiles() 捕获 Python 404 分支：
try {
  return data.get("/internal/disk-ops/recovery/jobs/" + encode(jobId) + "/files" + qs);
} catch (ResponseStatusException ex) {
  // 仅对零恢复且处于 FAILED / PENDING / INTERRUPTED（含 PENDING 对账 404 后的 INTERRUPTED）返回 200 空分页；
  // recoveredCount > 0 遇 404 说明已恢复文件元数据丢失，必须原样抛出 404 报错。
  if (ex.getStatusCode().value() == 404 && isZeroRecoveryEmptyEligible(job)) {
    return emptyFilesPage(jobId, safePage, safePageSize);
  }
  throw ex;
}
```

---

## 四、第三批：4 项界面显示误导（长分支 `1764cbc`）

第三批一笔提交 `1764cbc` 处理了 4 个容易让人误判的界面展示问题，推上去后四端 CI 一次全绿（`web` 27s / `backend` 1m24s / `python` 1m20s / `windows` 1m35s）：

1. **增量迁移完成后进度卡在 40%（P2-4）**：原来 `calcJobProgressPct` 直接拿 `doneFiles / totalFiles` 算百分比。增量迁移 5 个文件里 2 个拷贝、3 个未变更跳过，任务明明已经 `COMPLETED`，进度条却停在 `40%`（全部未变更时甚至显示 `0%`）；文件明细列也把正常跳过和冲突跳过统统叫“已跳过”。
2. **WDC `WUH`/`WUS` 企业盘被误判成 `UNKNOWN`（P1-4）**：前端 `smartDisplay.ts` 和 Python `model_registry.py` 的 HDD 正则只认了旧 HGST 的 `hu[hs]` 和带前缀的 `wdc\s+wd`，漏了西数收购后的 Ultrastar `WUH`/`WUS` 以及裸型号 `WD40EFPX`。
3. **操作成功后旧错误红框不消失（P2-8）**：`App.vue` 里 `ticketCreated()` 和 `ticketChanged()` 直接写 `notice.value`，忘了清掉之前留下的 `error.value`。我抽出 `bannerState.ts` 统一封装 `showNotice` / `showError`，让成功提示和错误提示严格互斥。
4. **`VIEWER` 账号仍可点 AI 按钮（P2-7 前端部分）**：共享组件 `AiInsightPanel.vue` 漏接了 `canOperate`，导致只读账号点预览、自检、生成按钮后直接吃后端 403。我给组件补齐了 `canOperate` 禁用控制、需 `ADMIN/OPERATOR` 权限提示和点击守卫。

### 4.1 核心代码：增量完成进度、文件状态细分与双端 HDD 正则

下面两段分别是前端增量进度与状态细分逻辑（`migrationFormat.ts`），以及前后端对齐的介质识别正则（`smartDisplay.ts` / `model_registry.py`）：

```ts
// apps/web/src/migrationFormat.ts（1764cbc：完成态 100% + 增量跳过与冲突保守口径区分）
const SKIP_STATE_LABELS: Record<string, string> = {
  UNCHANGED_STRICT_SKIP: '未变更（已验证跳过）',
  UNCHANGED_FAST_SKIP: '未变更（快速跳过）',
  SOURCE_DELETED_REPORT_ONLY: '源已删除（仅报告）',
  QUARANTINED: '源已删除（已隔离）',
  CONFLICT_EXISTS: '冲突跳过（保守保留）',
  TARGET_MODIFIED_CONFLICT: '冲突跳过（保守保留）',
  LOCKED_IN_USE: '占用跳过（未拷贝）',
};

export function calcJobProcessedFiles(job: Row | null | undefined): number {
  if (!job) return 0;
  const doneFiles = Math.max(0, Number(job.doneFiles ?? 0));
  const unchangedFiles = Math.max(0, Number(job.unchangedFiles ?? 0));
  const sourceDeletedFiles = Math.max(0, Number(job.sourceDeletedFiles ?? 0));
  const isIncremental = Boolean(job.incrementalEnabled) || unchangedFiles > 0 || sourceDeletedFiles > 0;
  const handled = isIncremental ? doneFiles + unchangedFiles + sourceDeletedFiles : doneFiles;
  const totalFiles = Number(job.totalFiles ?? 0);
  return totalFiles > 0 ? Math.min(totalFiles, handled) : handled;
}

export function calcJobProgressPct(job: Row | null | undefined): number {
  if (!job) return 0;
  const status = String(job.status || '').toUpperCase();
  if (status === 'COMPLETED') return 100;
  const writtenBytes = getJobWrittenBytes(job);
  const doneBytes = Math.max(0, Number(job.doneBytes ?? 0));
  const totalBytes = Number(job.totalBytes ?? 0);
  if (
    totalBytes > 0 &&
    (BYTE_PROGRESS_STATUSES.has(status) || (status === 'FAILED' && writtenBytes > doneBytes))
  ) {
    return calcProgressPct(writtenBytes, totalBytes);
  }
  return calcProgressPct(calcJobProcessedFiles(job), job.totalFiles);
}
```

```ts
// apps/web/src/smartDisplay.ts & services/prediction/app/model_registry.py（两端保持完全一致）
// 补齐 WUH/WUS（[hw]u[hs]）及裸 WD[0-9] 型号；要求 wd 后紧跟数字，避免误伤 WDS500G3B0A 等 WD SSD
const HDD_MODEL_RE =
  /\b(st[0-9]{3,}[a-z0-9]*|hgst|(?:wdc\s+)?wd[0-9][0-9a-z]*|toshiba\s+(?:mg|dt|hdw|mq|md)[0-9a-z]*|hitachi|seagate|[hw]u[hs][0-9]{4,}[a-z0-9]*|hms5c[0-9a-z]*|md0[0-9][a-z0-9]*|mn0[0-9][a-z0-9]*)\b/i;
```

---

## 五、第四批收尾与基线崩溃窗口补修（长分支 `d9e4df3`、`962b8d5`、`9086f5a`、`43540b0`）

最后一批涵盖后端并发、Windows 编码、大文件量 I/O 性能和 5 处前端体验细节，我拆成了后端/Python/脚本（`d9e4df3`）和前端交互样式（`962b8d5`）两笔主提交，外加两处实测/复查发现的补修（`9086f5a`、`43540b0`）。

### 5.1 核心代码：SSE 单连接串行锁与快照推送（`EventStreamService.java`，P2-3）

原来的 `EventStreamService` 有两处并发隐患：一是 `subscribe()` 把连接放进 `connections` 后才发送 `ready`，`@Scheduled dispatch()` 可能在 `ready` 发出前就并发往同一个 `SseEmitter` 写心跳或变更事件；二是 `dispatch()` 的 `catch` 里直接裸调 `s.emitter.complete()`，遇到已关闭或已报错的 emitter 会再次抛出 `IllegalStateException` 刷满日志。

我在 `d9e4df3` 给每个 `Subscription` 补了 `sendLock` 和原子 `closed` 标志：`subscribe()` 在 `sendLock` 内入表并完成 `ready` 发送，`dispatch()` 和 `closeAll()` 改为 `List.copyOf(connections.entrySet())` 快照迭代，所有发送和关闭统一走异常受保护的 `sendEvent` / `closeSubscription`：

```java
// services/backend/src/main/java/com/drivesentinel/EventStreamService.java（d9e4df3）
private void closeSubscription(String id, Subscription s) {
  if (s == null) return;
  boolean firstClose = s.closed.compareAndSet(false, true);
  if (id != null) connections.remove(id, s);
  if (!firstClose) return;
  synchronized (s.sendLock) {
    try {
      s.emitter.complete();
    } catch (Exception ignored) {
      // 已关闭/已超时的 emitter 再次 complete 不得向外抛异常
    }
  }
}

private boolean sendEvent(String id, Subscription s, SseEmitter.SseEventBuilder event) {
  if (s == null || s.closed.get()) return false;
  synchronized (s.sendLock) {
    if (s.closed.get()) return false;
    try {
      s.emitter.send(event);
      return true;
    } catch (Exception e) {
      s.closed.set(true);
      if (id != null) connections.remove(id, s);
      try {
        s.emitter.complete();
      } catch (Exception ignored) {
        // 断连/并发关闭引发的二次异常吞并，防止污染定时推送线程
      }
      return false;
    }
  }
}
```

### 5.2 核心代码：`schtasks` 跨语言代码页解码（`schedule_manager.py`，P2-5）

原来 `_run_schtasks` 写死 `encoding="utf-8", errors="replace"`，中文 Windows 下的 GBK 诊断输出全变成 `\ufffd`。第一版改用原始字节先试 UTF-8 再回退 `oem`，结果推到 GitHub Actions 的英文 Windows runner 上直接红了——英文 Windows 的 `oem` 代码页是单字节 `cp437`，它对任意字节都不会抛 `UnicodeDecodeError`，反而抢在 `gb18030` 之前把 GBK 字节静默解成了 `│╔╣ª` 框线乱码。

我在 `9086f5a` 调整了回退顺序：先试 UTF-8（英文 ASCII 和 UTF-8 控制台直接命中），遇非 UTF-8 字节时先查系统多字节东亚代码页（`936`/`54936`/`950`/`932`/`949`）与严格 `gb18030`/`cp936`，再回退 `oem` 与本地首选编码：

```python
# services/prediction/app/schedule_manager.py（d9e4df3 + 9086f5a）
@staticmethod
def _decode_cmd_output(raw: bytes | str | None) -> str:
    """解码 schtasks 输出：优先 UTF-8，遇到非 UTF-8 字节时按系统多字节代码页 / GB18030 / OEM 顺序回退。"""
    if raw is None or raw == b"":
        return ""
    if isinstance(raw, str):
        return raw.strip()
    try:
        return raw.decode("utf-8").strip()
    except UnicodeDecodeError:
        pass
    import locale

    candidates: list[str] = []
    if os.name == "nt":
        try:
            import ctypes
            for fn_name in ("GetConsoleOutputCP", "GetOEMCP", "GetACP"):
                cp = int(getattr(ctypes.windll.kernel32, fn_name)())
                if cp in (936, 54936, 950, 932, 949):
                    candidates.append(f"cp{cp}")
        except Exception:
            pass
    candidates.extend(["gb18030", "cp936"])
    if os.name == "nt":
        candidates.append("oem")
    pref = locale.getpreferredencoding(False)
    if pref:
        candidates.append(pref)
    seen: set[str] = set()
    for enc in candidates:
        norm = enc.lower().replace("_", "-")
        if norm in ("utf-8", "utf8") or norm in seen:
            continue
        seen.add(norm)
        try:
            return raw.decode(enc).strip()
        except (LookupError, UnicodeDecodeError):
            continue
    return raw.decode("utf-8", errors="replace").strip()
```

### 5.3 核心代码：小文件基线批量节流（C5）+ 崩溃窗口哈希自动采纳（`migration_engine.py`）

之前 `_record_baseline_done` 每迁完 1 个文件就调一次 `save_baseline_atomic`，全量序列化整个 baseline JSON 并 `fsync`，400 个小文件就会产生 `O(n²)` 写入放大——我写回归实测改前要重写 **400 次**、累计序列化 **`34,050,645 B`**（~32.5 MiB）。

改成每累计 50 条或距上次刷盘 `>= 5s` 才刷盘一次后，400 个小文件降到了 **8 次**（重写次数降 **98.0%**）、累计序列化 **`763,528 B`**（降 **97.76%**），并在 `finally` 强制刷盘保证优雅退出/取消零丢失。

但复查时我又想到了一个容易忽略的边界：**如果进程极端骤死（`SIGKILL`/断电），用户下次不是 `resume` 原任务，而是直接开了个全新增量任务呢？** 窗口里那最多 50 个已经落盘到目标但还没写进基线的文件，新文件会因「无基线且目标已存在」被判 `SKIP_CONFLICT`，已变更文件会因「目标哈希 != 旧基线」被判 `TARGET_MODIFIED`，平白冒出几十个假冲突；另外 `finally` 刷盘失败之前用 `except Exception: pass` 静默吞掉了。

于是我在 `43540b0` 补上了自动对账采纳：`baseline_entry` 缺失或滞后时，只要目标常规文件与当前源的大小和 SHA-256 完全一致，就自动采纳为 `UNCHANGED` 并补记基线；内容不一致依然保守报冲突保留目标，`finally` 刷盘失败改为打 `logger.warning` 留痕：

```python
# services/prediction/app/migration_engine.py（d9e4df3 + 43540b0：节流刷盘 + 崩溃窗口哈希采纳）
# 1. _classify_incremental_file：无基线记录但目标与源 SHA-256 一致 -> 自动采纳并补记基线
if baseline_entry is None:
    if (
        dst_exists
        and dst_st is not None
        and stat.S_ISREG(dst_st.st_mode)
        and dst_st.st_size == src_size
        and allow_source_hash_reconcile
    ):
        cur_dst_sha = _sha256_file_stream(dst_file, chunk_size=chunk_size)
        cur_src_sha = _safe_hash_source()
        if cur_src_sha is not None and cur_src_sha == cur_dst_sha:
            return {
                "change_type": incremental_baseline.CHANGE_UNCHANGED,
                "action": "STRICT_SKIP",
                "skip_reason": "UNCHANGED_STRICT_SKIP",
                "detail": f"目标文件与源内容 SHA-256 一致（{cur_dst_sha[:12]}，无基线记录/崩溃窗口自动采纳并补记基线）",
                "source_sha256": cur_src_sha,
                "target_sha256": cur_dst_sha,
                "adopt_baseline": True,
            }

# 2. _flush_baseline 节流与 finally 非静默告警
def _flush_baseline(*, force: bool = False) -> None:
    nonlocal baseline_dirty_count, baseline_last_flush_ts
    if baseline_dirty_count <= 0:
        return
    now_ts = time.monotonic()
    if (
        not force
        and baseline_dirty_count < 50
        and (now_ts - baseline_last_flush_ts) < 5.0
    ):
        return
    incremental_baseline.save_baseline_atomic(baseline_path, baseline_doc)
    baseline_dirty_count = 0
    baseline_last_flush_ts = now_ts
```

### 5.4 其余 6 项收尾修复（`d9e4df3`、`962b8d5`）

- **隔离区占用/释放字节口径统一（P3-4）**：`inspect_quarantine` 与 `prune_quarantine` 统一 `size_scope="INCLUDES_MANIFEST"`，按清理前后真实磁盘差统计 `freed_bytes`（含同步删减的 manifest 字节），同时保留 `freed_file_bytes`/`manifested_bytes` 并在前端双口径标注。
- **`CollectionStatus.vue` `pattern` 正则（P2-1）**：原 `pattern="[A-Za-z0-9_.-]+"` 在现行浏览器 `/v` 模式直接 `SyntaxError` 导致校验静默失效，改为 `[A-Za-z0-9_.\-]{3,80}` 与后端 `LiveIngestService.java` 对齐，并在 Node 22 单测里直接用 `new RegExp(..., 'v')` 验真。
- **`DAILY` 改 `WEEKLY` 默认 0 天报 400（P2-6）**：抽 `scheduleFormLogic.ts`，切换 `WEEKLY` 自动恢复原星期或默认选周一 `['MON']`，提交前前端同步校验非空。
- **数据资产页空闲停轮询（P3-1）**：抽 `dataTasksPolling.ts`，`DataTasks.vue` 仅在存在活跃任务且页面可见时按 `2000ms` 轮询，空闲自动停止、切后台（`visibilitychange`）暂停、创建任务或切回前台自动恢复。
- **`RESOLVED` 告警禁静默（P3-2）**：抽 `alertActionsLogic.ts`，已解决告警禁用静默按钮与静默时间输入并提示“已解决告警无需静默，如需重新跟进请先点击恢复告警”，后端 400 拦截保留。
- **约 980px 窄屏问题（P3-5）与代码清理**：列表空状态补 `!loading` 防加载期闪烁；给 `style.css` 的裸 `.button` 补默认背景与可见边框（不动 `.primary`/`.secondary` 与 `>1150px` 桌面布局）；`.version` 加 `white-space: nowrap` 防窄侧栏折行；删掉 `_copy_single_file_streaming` 死参数 `strict_verify`、把 `SmartctlImport @imported` 统一走 `showNotice`、移除未使用的重复角色函数 `canUseAiInsight`。

`43540b0` 推上去后，分支 CI 首轮在 `python` 和 `windows` 两个 job 撞上了两处既有历史偶发测试（`test_migration_jobs.py` 挂全局 `os.replace` 偶发撞上后台线程、`test_data_jobs.py` 的 Windows 并发读 `PermissionError`），不改代码只重跑失败 job 后一次 **4/4 全绿**（`python` 1m11s / `windows` 1m46s / `backend` 1m14s / `web` 27s）。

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
