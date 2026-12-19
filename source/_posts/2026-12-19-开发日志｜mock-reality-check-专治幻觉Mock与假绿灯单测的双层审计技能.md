---
title: "开发日志｜mock-reality-check：核对 Mock 契约，再用微变异检查测试能否发现错误"
date: 2026-12-19 20:08:00
tags:
  - 开发日志
  - AI Agent
  - Agent Skill
  - DSH
  - Python
  - TypeScript
  - 变异测试
  - 测试
categories:
  - AI Agent
---

测试通过，能说明测试运行过程中没有触发失败；它能不能说明业务正确，取决于测试到底执行了什么、断言了什么。`mock-reality-check` 关注的是其中一类具体问题：测试中的替身已经偏离真实代码，或者业务逻辑改错之后，原有断言仍然通过。

这个项目把检查分成两层。静态层核对 Mock 目标、返回结构、参数和断言；动态层在项目副本中生成少量单行变异，再执行指定测试。Skill 负责告诉 Agent 怎样收集证据、怎样解释结果；Python 程序负责产生可以重复运行的检查记录。

本文按仓库当前实现重新核对，展示真实源码和本次复验。Python 使用标准库 AST；TypeScript / JavaScript 使用正则与结构化扫描，并没有接入完整 TypeScript 编译器。动态执行使用目录副本，这个“沙盒”也不能当成操作系统安全隔离。

<!-- more -->

> 文中的核心代码是指定提交的局部摘录，部分省略外围函数或分支；请结合源码链接阅读，不宜整段独立运行。

## 一、为什么要检查已经通过的测试

假设业务函数返回一个带属性的 `UserAccount`，业务读取 `account.email`；测试却让替身返回 `{"user_id": 7}`。如果测试又把更外层的处理过程一起替换掉，这个结构错误可能不会运行到。即使 CI 是绿的，也没有验证真实调用链上的属性访问。

另一个常见例子是接口改了，Mock 没改。真实 `send_receipt` 只接收 `order_id`，测试仍然用 `email=` 检查调用。没有 `autospec` 的替身可能接收任意参数，把真实函数会拒绝的调用放过去。

还有一种测试确实运行了业务代码，却只断言结果存在。价格计算里的减法变成加法，结果仍然不是 `None`，这种断言当然还能通过。静态检查能提示弱断言，微变异则直接试着破坏某个运算，观察测试是否拒绝这个改动。

这三个问题需要的证据不同：目标存在性来自源码符号，返回结构来自契约和载荷，测试检错能力来自实际运行。把它们写在一段提示词里，无法自动完成这些核对；因此这个项目提供了独立 CLI。

## 二、七类规则各自检查什么

| 规则 | 检查内容 | 使用时要核对的边界 |
| --- | --- | --- |
| MRC001 | Patch、Mock、Spy 的目标与真实符号是否相符 | 动态导出、框架注入和复杂导入可能超出静态解析范围 |
| MRC002 | Mock 返回值与返回契约的字段、类型、访问方式是否相符 | 无法求值的载荷会跳过；启发式返回键只能作为候选线索 |
| MRC003 | 调用断言与真实函数签名是否相符 | 装饰器、动态参数和复杂 TS 类型需人工核对 |
| MRC004 | Python 内部替身有没有规格约束 | 没开 autospec 是维护风险，不能直接等同线上故障 |
| MRC005 | 是否替换了被测函数本身，再直接验证替身 | 需要结合测试目的判断被测边界 |
| MRC006 | 是否存在空断言、恒真断言或过弱断言 | 无显式 assert 的测试也可能通过其他方式校验结果 |
| MRC007 | 某个单行变异之后，所选测试是否仍通过 | 存活变异可能等价、不可达，或者超出测试目的 |

规则编号提供的是定位方式。`HIGH` 和 `DEFINITE` 是工具在自身模型下的分类，不能把报告里的标签直接改写成“已证明生产故障”。真正修复前，还要阅读调用方和断言上下文。

## 三、从 CLI 入口走一遍

```bash
# 静态检查，输出 Markdown 和 JSON
python skills/mock-reality-check/scripts/mrc.py scan /path/to/repo --out /path/to/report

# 结合 Git 差异过滤检查范围
python skills/mock-reality-check/scripts/mrc.py scan /path/to/repo --diff HEAD --out /path/to/report

# 静态检查 + 指定业务文件的微变异
python skills/mock-reality-check/scripts/mrc.py verify /path/to/repo   --target billing/checkout.py --tests tests/test_checkout.py   --max-mutants 20 --out /path/to/report

# 查看规则说明或已生成报告中的具体发现
python skills/mock-reality-check/scripts/mrc.py explain --rule MRC002
python skills/mock-reality-check/scripts/mrc.py explain /path/to/repo   --finding F-001 --out /path/to/report
```

`scan` 读取源码并写报告；`verify` 和 `mutate` 还会运行目标项目的测试命令，后者需要目标项目自己的依赖和运行环境。所谓“标准库零依赖”指审计引擎本身，不能理解为没有 pytest、Node 或业务依赖也能执行任意项目的测试。

默认退出码中，达到 `--fail-on` 阈值返回 2；未达到阈值但有中等级别提示返回 1；正常完成且没有上述发现返回 0。异常通常返回 3，但 argparse 参数错误仍可能使用其标准退出行为。CI 应同时归档报告，避免只看到一个数字。

## 四、核心代码：把两种语言转成同一份契约

仓库主要模块是 `py_indexer.py`、`ts_indexer.py`、两个 auditor、`contract.py` 和 `mutator.py`。索引器提取函数、参数、Schema；审计器识别测试中的替身、返回值和断言；契约模块再比较两边。

### 4.1 动态值怎样处理

类型比较的入口先处理无法推断的值、宽泛类型、联合类型和字面量枚举：

源码：[`contract.py:16`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/contract.py#L16)。

```python
        return True, ""

    # Union tags separated by "|"
    if "|" in expected_tag:
        parts = [p.strip() for p in expected_tag.split("|") if p.strip()]
        if any(type_compatible(part, actual, expected_literals)[0] for part in parts):
            return True, ""
        return False, f"期望类型 `{expected_tag}`，实际 Mock 值为 `{actual.type_tag}`"

    if expected_tag == "literal" and expected_literals:
        if actual.literal_val in expected_literals:
            return True, ""
        allowed = ", ".join(repr(v) for v in expected_literals)
        return False, f"期望字面量枚举 `Literal[{allowed}]`，实际 Mock 值为 `{actual.literal_val!r}`"

    if expected_tag == "float" and actual.type_tag in ("int", "float"):
        return True, ""

    if expected_tag != actual.type_tag:
        return False, f"期望类型 `{expected_tag}`，实际 Mock 值为 `{actual.type_tag}`"
    return True, ""


def check_payload_against_func(
```

这里有一个非常重要的阅读细节：`unknown` 在这个函数里返回“兼容”。含义是“当前比较不产生类型冲突”，并不是“这个动态返回值已证明符合契约”。如果统计结果里没有发现，仍要检查这次扫描到底识别了多少 Mock、多少 Schema。

联合类型会逐个尝试，`float` 接受整数值。这些是工具为常见结构设置的匹配规则；它们不等价于完整 Python 类型系统，也不能替代 TypeScript 类型检查。

### 4.2 为什么裸 dict 和属性对象要分别处理

字段名相同还不够，读取方式也必须相符。源码里的实现直接区分 Schema 的 `access_mode` 与载荷的 `kind`：

源码：[`contract.py:93`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/contract.py#L93)。

```python
            if schema.access_mode == "attr" and item.kind == "dict":
                issues.append(
                    (
                        "DEFINITE",
                        f"{prefix}真实函数返回属性模型 `{schema.name}` ({schema.file}:{schema.line}，通过 `.字段` 访问)，但 Mock 返回了裸 `dict`（生产代码访问属性将抛 `AttributeError`）",
                    )
                )
            elif schema.access_mode == "dict" and item.kind in ("attr_bag", "partial_mock_bag"):
                issues.append(
                    (
                        "DEFINITE",
                        f"{prefix}真实函数返回字典契约 `{schema.name}` ({schema.file}:{schema.line}，通过 `['字段']` 访问)，但 Mock 返回了属性对象 `{item.type_tag}`",
                    )
                )
            check_missing = item.kind != "partial_mock_bag"
            issues.extend(_diff_dict_against_schema(item, schema, schemas, prefix, check_missing=check_missing))
        return issues

    # Primitive return type check (e.g. -> bool, -> int, -> str)
    if func.return_schema and func.return_schema in PRIMITIVE_TAGS | {"int|none", "str|none", "bool|none", "float|none"}:
        for item in items_to_check:
            ok, msg = type_compatible(func.return_schema, item)
            if not ok:
                issues.append(("DEFINITE", f"真实函数 `{func.name}` 返回注解校验失败：{msg}"))
        return issues

    # Fallback: heuristic dict key comparison from function body `return {...}`
```

例如 dataclass 的调用方写 `account.email`，返回普通 dict 就会出问题；TypedDict 的调用方写 `account["email"]`，塞一个只有属性的对象也不等价。这个检查比简单比较 JSON 键更接近调用约束。

但“函数注解是属性模型”本身仍不能证明每一个调用方都读了属性。报告应提供模型文件与测试位置，让维护者确认真实用法，再决定改替身还是改实现。

### 4.3 没有显式 Schema 时，只提供候选线索

如果没有解析到 Schema，代码会尝试比较真实函数 `return {...}` 出现的键，并把差异标成 `POSSIBLE`：

源码：[`contract.py:127`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/contract.py#L127)。

```python
            missing = sorted(func.inferred_dict_keys - mock_keys)
            if unknown:
                hints = _suggest_keys(unknown, func.inferred_dict_keys)
                issues.append(
                    (
                        "POSSIBLE",
                        f"{prefix}Mock 字典含真实函数 `return` 语句未出现的键 `{unknown}`{hints}（真实返回键集合：`{sorted(func.inferred_dict_keys)}`）",
                    )
                )
            elif missing and mock_keys:
                issues.append(
                    (
                        "POSSIBLE",
                        f"{prefix}Mock 字典缺少真实函数 `return` 语句包含的键 `{missing}`",
                    )
                )

    return issues


def _resolve_schema(schema_ref: str | None, schemas: dict[str, SchemaSpec]) -> SchemaSpec | None:
    if not schema_ref:
        return None
    clean = schema_ref.replace("|none", "").replace("none|", "").strip()
```

这种降级有实用价值：很多小项目没有完整类型注解，仍能发现明显拼错的键。但函数可能有多个分支、动态拼接字段、按条件返回部分数据，因此不能把推断键集合当成严格协议。

### 4.4 TypeScript 的实现边界要说清楚

TypeScript 索引器的入口使用这些模式识别 interface、type、函数和导出：

源码：[`ts_indexer.py:27`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/ts_indexer.py#L27)。

```python
ARROW_HEAD_RE = re.compile(r"\b(export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>(]*>)?\s*\(")
EXPORT_CONST_RE = re.compile(r"\bexport\s+(?:const|let|var|class|enum|type|interface)\s+([A-Za-z_$][\w$]*)")


@dataclass
```

它还配有字符串、注释、括号等结构处理，用于避免简单正则在常见代码里截断。但这仍属于有限语法支持：复杂泛型、条件类型、动态模块、框架生成代码和运行时导出，不能期待它自动还原。准确描述这个边界，比笼统说“原生覆盖所有 JS/TS 测试框架”更有利于使用者判断报告。

## 五、微变异：真正执行一次错误版本

### 5.1 先确认正常版本能通过

变异前先运行基线。如果正常版本已经失败，就无法把后面的失败归因到本次变异：

源码：[`mutator.py:88`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/mutator.py#L88)。

```python
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        base_sec = time.perf_counter() - t0
        if base_proc.returncode != 0:
            out_tail = (base_proc.stdout + "\n" + base_proc.stderr).strip()[-400:]
            raise RuntimeError(f"基线测试在未注入变异前已失败（exit={base_proc.returncode}），无法执行变异审计：\n{out_tail}")

        per_timeout = max(5.0, base_sec * 4.0)

        # 2. Execute each mutant in sandbox
        for idx_m, cand in enumerate(candidates, start=1):
            mid = f"M-{idx_m:03d}"
            sfile = sandbox_work / cand.rel_file
            orig_text = sfile.read_text(encoding="utf-8", errors="replace")
            lines = orig_text.splitlines(keepends=True)
            line_ending = "\r\n" if lines[cand.line - 1].endswith("\r\n") else ("\n" if lines[cand.line - 1].endswith("\n") else "")
            lines[cand.line - 1] = cand.mutated_line + line_ending
            if sfile.exists():
                sfile.unlink()
```

源码为基线设置了 60 秒超时，单个变异的等待上限取基线耗时四倍且至少五秒。这个默认值适合短测试；对慢集成测试，可能需要更小的目标范围或后续增加可配置选项。超时不是业务断言失败，阅读统计时应把两者分开。

### 5.2 每次只改一处，再运行同一组测试

生成器为候选保存文件、行号、原文、替换内容。执行器读取副本，替换对应行，主动断开目标文件可能存在的硬链接，然后运行测试：

源码：[`mutator.py:111`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/mutator.py#L111)。

```python
            # Remove stale bytecode cache for mutated file so Python re-compiles immediately
            _purge_pyc_for(sfile)

            mt0 = time.perf_counter()
            try:
                mproc = subprocess.run(
                    cmd,
                    cwd=str(sandbox_work),
                    env=env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=per_timeout,
```

源码：[`mutator.py:128`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/mutator.py#L128)。

```python
            except subprocess.TimeoutExpired:
                dur_ms = int((time.perf_counter() - mt0) * 1000)
                status = "TIMEOUT"
            finally:
                sfile.write_text(orig_text, encoding="utf-8")
                _purge_pyc_for(sfile)

            outcome = MutantOutcome(
                mutant_id=mid,
                operator=cand.operator,
                file=cand.rel_file,
                line=cand.line,
                original_line=cand.original_line.strip(),
                mutated_line=cand.mutated_line.strip(),
                status=status,
                duration_ms=dur_ms,
```

正常返回 0 被记录为 `SURVIVED`，非零被记录为 `KILLED`，超时另记 `TIMEOUT`。因此“KILLED”只能直接说明变异后的测试命令失败；还要看失败是不是预期断言，而不是依赖故障、测试进程异常或偶发网络问题。

同理，“SURVIVED”说明这组测试没有拒绝这处改动。它可能暴露缺失断言，也可能是等价变异，或者该分支不在测试目的中。合适的处理方法是先看 diff 和业务语义，再决定补边界用例、删除无价值候选，还是记录合理豁免。

### 5.3 目录副本的隔离程度

当前复制逻辑为了速度，对大文件尝试硬链接，对部分目录建立联接或符号链接：

源码：[`mutator.py:203`](https://github.com/Iwen-source/mock-reality-check/blob/178948177419d092db9ccdc720b5657d8445111e/skills/mock-reality-check/scripts/mrc/mutator.py#L203)。

```python

    def _copy_function(src: str, dst: str) -> None:
        # Hardlink files > 1 MB on same volume for instant zero-copy sandboxing;
        # mutated target files are explicitly unlinked before rewrite below.
        try:
            if os.path.getsize(src) > 1_048_576:
                os.link(src, dst)
                return
        except OSError:
            pass
        shutil.copy2(src, dst)

```

这可以减少大项目复制成本，也意味着某些路径仍与原目录共享。引擎会在写变异目标前先 unlink，降低目标源码被直接改写的风险；但测试自己写入共享的 data、public、node_modules 或其他大文件时，仍可能影响原目录。

因此这是一种为变异执行准备的工作副本，不是容器、虚拟机或权限隔离环境。对不可信测试、可能访问生产资源的测试，或者会大量写文件的集成测试，应使用额外的受控环境。本文不把“创建了副本”表述成“任何情况下都不会污染工作区”。

Windows 联接的清理代码值得保留，但也不能据此泛化出“Python 3.12 之前递归删除必定进入联接目标”的结论。版本行为需要单独核对；项目中的回归检查只能证明它覆盖到的那个清理情景。

## 六、本次实际复验

本次从原项目建立 D 盘下的独立 Git clone，测试和报告都写在该副本及指定输出目录，原项目保持只读。使用 Windows、Python 3.10.6，源码版本为：

[`178948177419d092db9ccdc720b5657d8445111e`](https://github.com/Iwen-source/mock-reality-check/tree/178948177419d092db9ccdc720b5657d8445111e)。

执行 `python -m pytest -q`，结果是 **15 passed，1 warning，21.95 秒**。warning 来自环境中 anyio 的 pytest 插件对旧 API 的引用；没有把它隐藏成“无警告通过”。这 15 项包含 Python 坏样例、正常样例、TS 静态样例、Git diff 范围、规则解释和插件适配测试等。

另从 CLI 直接运行三个随仓库维护的样例，读取实际报告，而不只依赖测试断言：

| 样例与命令 | 识别测试 | Mock | 发现 | 变异结果 |
| --- | ---: | ---: | ---: | --- |
| Python 坏样例 verify | 4 | 7 | 24 | 2 killed / 7 survived / 9 total |
| Python 正常样例 verify | 3 | 3 | 0 | 10 killed / 0 survived / 10 total |
| TS 坏样例 scan | 2 | 2 | 6 | 0 killed / 0 survived / 0 total |

坏样例的意义是控制变量：仓库自带业务代码和刻意不足的测试，用于重复证明规则的具体触发方式；正常样例验证这些已知修复能让报告收敛。它们属于合成回归夹具，不能替代外部真实项目测评。

TS 这次实际执行的是静态 `scan`，没有把“检测到 Vitest 写法”算成“运行过 Vitest 测试”。同样，15 项自动化通过，只能支持这些覆盖的行为，不能推导出工具对任意仓库零误报或零漏报。

## 七、旧版日志中的实战数字为什么调整

原日志记录过四个本地仓库、6631 条识别用例、四轮误报收敛，以及 deadline-debt-auditor 的 40 个变异结果。这些材料提供了开发线索，但本次没有取得与原数字一一对应的固定提交、完整原始报告和逐条人工复核记录。

所以本文不继续把它们作为“已经证明零误报”的验收依据，也没有把静态识别到的用例总数写成实际执行通过的测试数。原日志中提到的业务故障，需要在对应项目固定版本上重新建立复现，才能作为外部案例发表。这里保留本次真正执行的仓内测试和样例结果，读者可以按提交号重跑。

deadline-debt-auditor 已经有后续迭代，旧文的“19 项测试”和早期目录结构不能描述它的现状。两个项目的验证结果也应分别记录，避免把某一时刻的历史检查写成当前版本结论。

## 八、在日常开发中怎样用

比较实际的接入方式，是先对一个改动范围运行静态扫描，核对真实契约，再挑一个核心业务函数运行小规模变异。不要一上来把整个大型仓库所有函数都变异，也不要把所有 HIGH 自动改成阻断发布。

对于确定的不存在符号，修正 Mock 路径并确认是在使用处 Patch；对于返回结构漂移，优先使用真实 DTO 构造器或共享样例；对于调用签名漂移，更新业务调用并考虑 autospec；对于存活变异，补能区分正确值和错误值的断言。

例如金额计算，断言应包含金额、币种和边界输入，而不只是“返回值存在”；重试测试应验证次数、停止条件以及最终异常，而不只是“调用过”。这些断言服务于业务事实，避免机械照抄实现公式，让实现和测试一起犯相同错误。

Skill 在这里的作用是组织这个闭环：执行检查，读两端证据，核实适用范围，修复源码或测试，然后重新运行原始测试和相关变异。报告没有发现时，也应该交代未解析的写法和没有执行的动态验证。

## 九、后续完善方向

当前优先值得改进的是结果可信度和执行边界。解析不出的动态契约，应在报告中体现未覆盖状态；变异导致的断言失败、进程错误和超时，应分别统计；共享链接模式应清楚提示，并考虑提供全量复制选项；外部项目测评应保存固定 SHA、命令、原始输出和人工确认清单。

TypeScript 继续扩展之前，还需要评估引入标准解析器的依赖成本。现有结构扫描适合受支持的常见写法；如果目标是复杂类型和完整模块解析，靠不断增加正则很难得到稳定边界。

这个版本已经提供了可运行的静态核对与小规模微变异流程。本次复验能证明它在随仓样例里找到预期问题，也能通过已有回归；对真实业务的判断，仍然需要源码、运行结果和人工语义确认共同支撑。
