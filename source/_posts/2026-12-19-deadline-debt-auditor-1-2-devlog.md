---
title: "开发日志｜deadline-debt-auditor 1.2：把超时审计 Skill 放进真实项目后，我重做了哪些东西"
date: 2026-12-19 21:00:00
tags:
  - 开发日志
  - Agent Skill
  - Python
  - Spring Cloud
  - OpenFeign
  - axios
  - Tree-sitter
  - 静态分析
  - 测试
categories:
  - AI Agent
---

写一个能谈论超时与重试的 Skill 并不困难；让它读进真实仓库后，能够区分“源码已经证明”“还需要部署证据”“当前根本没有分析到”，困难得多。

`deadline-debt-auditor` 的目标很具体：审查 Spring Cloud 与 axios 项目里的超时和重试配置，找出候选调用链上的预算冲突、潜在重试放大和写请求重试风险，并给出能回到源码核对的证据。它随 Skill 附带一个 Python 分析引擎，而不是让模型凭印象填写一份检查清单。

这篇日志记录的是 1.2.0 的一次通用改造。过程中发现了跨文件封装漏识别、共享 Feign 归属错误、未知信息被压成确定结论、Diff 身份不稳定，以及 Windows 原生解析器崩溃和控制台编码问题。最终本地 173 项测试通过，云端 5 个任务全部成功；四个真实项目的扫描结果仍然是 `partial`。这两个结果同时成立，文章后面会解释原因。

<!-- more -->

> 文中的核心代码是指定提交的局部摘录，部分省略外围函数或分支；请结合源码链接阅读，不宜整段独立运行。

## 一、先把工具的职责说清楚

假设浏览器给一个操作 5 秒等待时间，网关最多等 30 秒，业务服务又给下游 60 秒，三层里还有重试。用户在浏览器看到失败，并不意味着后端已经停止工作；多层重试也可能把一次业务意图放大成多次尝试。

这类问题不能只靠全文搜索 `timeout` 解决。需要知道这个数属于哪一个环境、哪个请求、哪个调用方、哪一种计时语义。axios 的实例默认超时可能被单次请求覆盖；Feign 接口所在的共享模块，通常也不是最终使用那份配置的服务。

工具现在的工作过程是：发现模块和配置，提取客户端与请求，关联可证明的目标，构造服务级候选链，推导静态预算，再把结论与缺口一起输出。这里的“候选”很重要。服务 A 使用过 B、B 使用过 C，不能直接证明某个业务请求一定同时经过 A、B、C；接口之间的真实运行路径还需要调用追踪或更细的业务证据。

因此它适合做配置盘点、修改审查、故障排查的前置分析。它不会替代线上 p95/p99、负载测试、幂等性验证或取消传播测试。

## 二、真实项目让旧模型的问题集中暴露

原来的实现能在小样例里完成一条漂亮的预算链，但真实项目给出了几类非常常见的反例：

| 工程写法 | 原来容易得到的错误 | 这次调整 |
| --- | --- | --- |
| 同一 axios 实例通过多个封装函数调用 | 所有接口共享实例默认 timeout | 逐请求解析参数覆盖与调用上下文 |
| Feign 放在共享 API jar | 漏掉调用，或归到声明接口的模块 | 按 Maven 可见依赖、注册、注入和调用绑定 |
| 相对地址 `/api/...` | 猜成仓库中的第一个网关 | 缺部署依据时保留未知 |
| 普通循环与手写失败重试并存 | 把循环次数当重试次数 | 检查失败路径、停止条件与调用作用域 |
| 动态配置或不支持的客户端 | 仍输出精确预算和建议 | 缺口传递到受影响结论 |
| 只修改 timeout 数值 | Diff 当成删除旧边、新增新边 | 请求身份与预算值分开 |

修复目标因此不是给某个仓库增加几个固定规则，而是让输入模型能够表达这些工程事实。源码里没有加入业务项目名称、目录名或特定超时值的分支。

## 三、前端：从 axios 实例转成请求级分析

### 3.1 为什么不能只找到 axios.create

下面是一个说明问题的简化例子，代码用于解释模型，并非私有项目源码：

```javascript
// client.js
export const client = axios.create({ timeout: 5000 });

// api.js
import { client } from './client.js';
export function load(options = {}) {
  return client.get('/detail', options);
}

// page.js
load({ timeout: 20000 });
```

只读 `axios.create`，会把这次请求记成 5000ms；只读 `client.get` 所在文件，又看不到调用者传入的 20000ms。增加一条识别 `timeout: 数字` 的正则也解决不了 import、别名、重导出、对象展开和变量遮蔽。

这次加入 Tree-sitter 解析，在 `js_analysis.py` 中做有界语义解释：把可证明的对象、函数、参数和导入关系传递下去。它不运行被审查项目的 JavaScript；遇到无法安全静态求值的表达式，就使用 `UNKNOWN`。

函数调用会创建新的词法环境，并将实参绑定到形参。递归和过深调用设置了明确上限，避免为了解析一个仓库而陷入无限展开：

源码：[`scripts/dda/js_analysis.py` 第 440 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/js_analysis.py#L440)。下面是该版本的原始片段。

```python
    def invoke(self, f, args, callsite=None, callsite_evidence=None):
        key = (str(f.module.path), f.node.start_byte)
        self.called.add(key)
        if len(self.stack) >= 12 or key in self.stack:
            self.gap(
                f.module, f.node, "DYNAMIC_CODE", f"函数 {f.name} 递归或超过分析深度"
            )
            return UNKNOWN
        self.stack.append(key)
        self.call_scopes.append(callsite or self.source_identity(f.module, f.node))
        self.call_evidence.append(callsite_evidence)
        env = Env(f.env)
        for i, param in enumerate(self.params(f)):
            name_node = child(param, "left") or child(param, "pattern") or param
            if name_node.type in ("required_parameter", "optional_parameter"):
                name_node = child(name_node, "pattern") or name_node.named_children[0]
            default = child(param, "right") or child(param, "value")
            env[f.module.text(name_node)] = (
                args[i]
                if i < len(args)
                else self.value(default, env, f.module) if default else UNKNOWN
            )
        result = self.statement(child(f.node, "body"), env, f.module)
        self.stack.pop()
        self.call_scopes.pop()
        self.call_evidence.pop()
        return result
```

这段代码的价值在于保留调用者上下文。同一个 `load` 被两个页面以不同超时调用，可以产生不同的请求记录，而不是让后扫描的值覆盖前一个值。函数默认参数也在这里生效。

有界解释的取舍是：可解释范围清楚，但无法自动理解任意运行时代码。复杂 setter、反射或外部状态决定的配置，仍需运行时证据。

### 3.2 配置合并必须保留未知值

请求级配置合并是核心步骤。可识别的单次配置覆盖实例配置；如果对象中含有无法解析的展开内容，关键字段先变为未知，再接受后续显式覆盖：

源码：[`scripts/dda/js_analysis.py` 第 1281 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/js_analysis.py#L1281)。下面是该版本的原始片段。

```python
        inst.used = True
        config = config if isinstance(config, dict) else {"*": UNKNOWN}
        merged = dict(inst.config)
        if "*" in merged:
            merged.setdefault("timeout", UNKNOWN)
            merged.setdefault("baseURL", UNKNOWN)
        if "*" in config:
            merged.update(timeout=UNKNOWN, baseURL=UNKNOWN)
        merged.update(config)
        base = merged.get("baseURL", "")
        if isinstance(url, str) and url.startswith(("http://", "https://")):
            full = url
        elif isinstance(base, str) and isinstance(url, str):
            full = base.rstrip("/") + "/" + url.lstrip("/")
        else:
            full = UNKNOWN
        ev = self.evidence(mod, node, "http request")
        proxy_gap = ""
        if isinstance(full, str) and full.startswith("/") and self.proxy_rules:
```

这比把未知对象忽略掉更保守，也更符合审查目的。不能因为解析器不认识一个表达式，就假装那段表达式不存在。

每条请求最终保存方法、路径、有效超时、重试策略、调用范围和证据。证据不仅指向 `axios.create`，还包含封装函数的调用位置。否则报告虽然写了 20000ms，读者却只能跳到一个 5000ms 的实例定义，仍然无法验收。

### 3.3 手写重试不能靠看到 for 就下结论

这次补充了常见有界失败循环和一次重调回调的识别。重点是失败后的控制流，而不是循环语法本身。普通批量处理十条记录，与同一个 HTTP 请求失败后重试十次，是不同的事情。

对能够证明的重试，报告保存最多尝试次数及条件。例如只有状态码 429 才继续，就不能被改写成“所有错误均重试”。`[1,N]` 表示最多 N 次尝试，也不代表线上一定执行满 N 次。

等待时间同样需要证据。看到 `await fn(300)`，无法得出“退避 300ms”；只有能追到 `setTimeout` 等可证明等待时才计算。否则就保留等待上界未知。

axios-retry 还存在单次超时与共享生命周期的差异。`shouldResetTimeout=true` 才能按重置计时处理，不能直接把每层次数与 timeout 相乘后当作所有情况下都会发生的耗时。

## 四、目标关联：相对 URL 不包含生产拓扑

真实项目经常同时包含多个前端、网关、独立后端和开发代理。`/api` 只是一个地址前缀，无法证明最终由哪一个进程处理。

这次删除了“关联不出来就取第一个网关”一类回退。明确地址可以作为依据；端口重复则保留歧义。Vite 开发代理只在显式开发上下文使用，不能拿开发机代理推断生产部署。

生产相对地址支持外部部署证据配置。下面是通用演示：

```yaml
frontend_targets:
  web-console:
    /api/orders: order-service
    /api: gateway-service
```

匹配遵守最长前缀和路径边界，这份配置只补充目标关联，不改写 timeout 或 retry。它应该来自实际反向代理或部署文档，不能为了让报告变绿而凭空填写。动态 URL 也不能被一份映射强行解释成确定目标。

这次在真实业务仓库里使用独立部署证据后，已确认的前端目标关联从 25 个增加到 338 个调用上下文。这个数字反映补充输入后的关联变化，不是识别准确率，也不代表业务覆盖率。

## 五、后端：共享 Feign 必须站在使用方看

### 5.1 一个接口可以被两个服务以不同配置调用

共享模块定义 `@FeignClient`，消费模块通过构造器注入，再在业务方法中调用，这是一种正常的多模块工程结构。原来的局部文件视角容易漏掉接口，也容易把整个仓库所有同名类混在一起。

现在先建立 Maven 模块和依赖索引，再建立 Java 类型索引。父 POM、属性继承、聚合模块与实际可见生产依赖分别处理；`dependencyManagement` 并不等于引入了依赖，测试依赖也不能当生产代码可见性。

Java 类型解析先限制在当前使用方能看见的模块范围，再处理全限定名和 import：

源码：[`scripts/dda/java_index.py` 第 66 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/java_index.py#L66)。下面是该版本的原始片段。

```python
    def visible_types(self, module):
        visible = self.maven.visible(module.rel)
        return {name: [entry for entry in entries if entry[0].rel in visible]
                for name, entries in self.types.items()
                if any(entry[0].rel in visible for entry in entries)}

    def resolve(self, jf, name, visible):
        name = re.sub(r"<.*>|\[\]", "", name).strip()
        if name in visible:
            return name if len(visible[name]) == 1 else None
        imports = jf.imports
        explicit = [value for value in imports if value.rsplit(".", 1)[-1] == name]
        if explicit:
            candidates = set(explicit)
        elif f"{jf.package}.{name}".lstrip(".") in visible:
            candidates = {f"{jf.package}.{name}".lstrip(".")}
        else:
            candidates = {value[:-1] + name for value in imports if value.endswith(".*")}
        candidates = {c for c in candidates if c in visible and len(visible[c]) == 1}
        return next(iter(candidates)) if len(candidates) == 1 else None
```

同名类存在于两个互不依赖的子系统中，并不一定造成歧义；只有它们同时进入当前模块可见范围，才需要标记无法唯一绑定。反过来，如果当前范围确实有两个候选，也不能碰巧取第一个。

### 5.2 扫描注册只证明候选，还要找业务调用

共享接口扫描出来了，仍然不等于服务使用了它。这里进一步检查注册、注入字段或构造参数，以及方法调用的接收者。参数遮蔽字段时，也必须避免把同名局部变量调用算到 Feign 上。

源码：[`scripts/dda/java_index.py` 第 284 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/java_index.py#L284)。下面是该版本的原始片段。

```python
                registrations = self.registration(files, fqcn, visible)
                evidence = registrations + usage.get(fqcn, [])
                shared = module.rel != svc.module.rel
                if shared and not usage.get(fqcn):
                    # 包扫描只证明注册候选，不能把全部共享接口当成实际使用。
                    if registrations:
                        ctx.unresolved.append(Unresolved(
                            "FEIGN_UNUSED_CANDIDATE", f"{svc.name}: 注册候选 {fqcn}，未证明业务调用", registrations))
                    continue
                status = "AMBIGUOUS" if len(entries) > 1 else ("RESOLVED" if registrations and usage.get(fqcn) else "UNKNOWN")
                gaps = [] if status == "RESOLVED" else ["Feign注册或接收者调用尚未完整证明"]
                if not Parser:
                    gaps = ["缺少 tree-sitter-java，无法证明Java接收者调用"]
                yield jf, member, status, evidence, gaps
```

最终配置从实际使用方读取。两个消费服务依赖同一个接口 jar，可以具有不同的连接与读取超时；共享声明不能把它们压成一套全局配置。

组合注册注解、常量服务名和明确共享 configuration 类也纳入了支持范围，但复杂动态注入仍然需要核对。整仓 Spring 语义并没有因为增加一个索引器就被完整实现。

## 六、最关键的修复：让未知信息影响真正依赖它的结论

一种危险的审计结果是：上游目标不确定、下游超时未知，报告却给出一份精确到毫秒、可以直接复制的 YAML。用户往往会把这样的格式当成工具已经完成验证。

这次把分析缺口放进边和候选链，并区分 retry、backoff、timeout、work 等因果维度。局部存在未知，不该把全仓所有结论一起抹掉；某个已知写请求存在重试，也不应因为无关资源等待未知而消失。

下面是边级缺口处理的一部分：

源码：[`scripts/dda/analysis.py` 第 15 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/analysis.py#L15)。下面是该版本的原始片段。

```python
def edge_analysis_gaps(edge: Edge, *, dimensions: frozenset[str] = ALL_DIMENSIONS) -> list[str]:
    gaps = list(edge.analysis_gaps)
    if edge.binding_status != "RESOLVED":
        gaps.append(f"{edge.id}: 调用目标关联为 {edge.binding_status}")
    if "retry" in dimensions and edge.retry_status != "KNOWN":
        gaps.append(f"{edge.id}: 重试控制流尚未确定")
    for policy in edge.retries:
        if "retry" in dimensions and (policy.source == SourceKind.UNKNOWN or policy.attempts.has_inf):
            gaps.append(f"{edge.id}: {policy.mechanism} 重试次数或作用域未知")
        if "backoff" in dimensions and any(delay.has_inf for delay in policy.backoff_ms):
            gaps.append(f"{edge.id}: {policy.mechanism} 退避上界未知")
    timeout = edge.timeout
    values = [timeout.connect, timeout.read, timeout.total_deadline]
    if timeout.effective:
        values.append(timeout.total_per_attempt)
    values.extend(value for _, value in edge.extra_caps)
    if "timeout" in dimensions and any(value and value.source == SourceKind.UNKNOWN for value in values):
        gaps.append(f"{edge.id}: 有效超时配置尚未确定")
    return list(dict.fromkeys(gaps))
```

之后，候选链收集自身涉及的边、节点和相关诊断。`impact` 表示诊断的作用范围；只有缺少明确范围时，才利用证据文件定位影响。这样既避免“某处解析失败导致所有服务都不可用”，也避免共享依赖问题只通知第一个消费方。

求解器遇到受影响链时，会停止生成可实施的精确配置：

源码：[`scripts/dda/solver.py` 第 128 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/solver.py#L128)。下面是该版本的原始片段。

```python
        if not ch.edges:
            continue
        gaps = chain_analysis_gaps(ctx, ch)
        if gaps:
            results.append(ChainSolveResult(
                chain_id=ch.id, method_class=ch.method_class, slo_ms=slo_ms,
                feasible=False, min_feasible_slo_ms=None, analysis_gaps=gaps,
                resource_notes=["当前调用关系或预算信息不完整，不能生成可实施的精确配置。"],
            ))
            continue
        cm = metrics_map[ch.id]
        n_edges = len(ch.edges)
```

对应状态是 `INSUFFICIENT_EVIDENCE`。没有精确边预算、没有虚构的最小 SLO，也没有伪造的回代验证。独立且输入充分的链仍能继续得到候选方案。

报告还区分 `gate_eligible`。缺少风险阻断依据的推断不应直接以确定风险触发退出码 2；独立成立的配置事实仍然可以进入门禁。因此扫描 `partial` 和存在可阻断风险可以同时出现。

这层处理让结果有时显得“不够确定”，但审查工具的职责就是明确证据边界。把未知显示出来，通常比替用户猜一个默认值更有帮助。

## 七、Diff：预算发生变化，请求身份不应跟着变

配置审查的常见入口是“我刚改了一个 timeout，风险改善了吗”。如果请求 ID 包含 timeout 数值，改前和改后就会成为两条不同的请求，无法准确比较。

请求身份改为文件、AST 结构位置、调用上下文、方法与路径组成，预算值和行号不参与基础身份：

源码：[`scripts/dda/js_analysis.py` 第 421 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda/js_analysis.py#L421)。下面是该版本的原始片段。

```python
    def source_identity(self, mod, node):
        """语法位置身份不包含字节偏移、行号或预算字面量。"""
        address = []
        current = node
        while current.parent is not None:
            siblings = [n for n in current.parent.named_children if n.type != "comment"]
            address.append(
                str(
                    next(
                        i
                        for i, sibling in enumerate(siblings)
                        if sibling.id == current.id
                    )
                )
            )
            current = current.parent
        file = mod.path.relative_to(self.ctx.root).as_posix()
        return f"{file}:{node.type}:{'.'.join(reversed(address))}"
```

它解决了空行、注释和预算字面量变化造成的身份漂移，但不是任意重构后的全局语义身份。大幅调整语法结构、移动文件时，仍可能需要人工理解对应关系。

Diff 还增加了 `analysis_regressions` 和 `possible_slo_breaches`。如果旧版本能确定，新版本因为动态表达式无法计算，这应该被报告成分析能力退化或待核实超限，不能当作故障已解决，也不能直接当作确定 SLO 超限。

## 八、验证：不能让分析器只和自己写的预期比较

### 8.1 173 项本地回归意味着什么

最终一次本地完整执行结果为：

```text
173 passed in 6.99s
```

这里包括参数错误、正反例、跨目录和变量改名、实际 CLI、Git Diff、求解降级、路径枚举以及原生解析器稳定性等回归。测试数量只是结果记录，不是工具成熟度评分。

更重要的是测试能否抓住之前具体的错误：同一个封装函数传不同 timeout、共享 Feign 在两个服务中使用不同配置、无部署信息时不猜网关、动态重试不冒充一次、修改预算后 Diff 仍识别同一请求。这些用例才对应本次修复的风险。

### 8.2 用真实 axios 执行结果作为对照

`tests/integration/request_oracle.py` 生成三个匿名项目变体，改变目录、别名和预算。JavaScript 原始代码由 Node 执行，使用真实 axios；网络用受控 adapter 替代，记录路径、有效 timeout 和实际尝试次数。另一边从 CLI 入口扫描同一份源码，再比较结果。

实际覆盖了 3 个匿名变体、9 项请求事实，均一致。关键断言直接比较运行时事件与报告，而不是调用分析器内部函数生成期望：

源码：[`tests/integration/request_oracle.py` 第 70 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/tests/integration/request_oracle.py#L70)。下面是该版本的原始片段。

```python
            for pathname in ('/api/detail', '/api/write', '/api/limited'):
                events = [event for event in actual['events'] if event['path'] == pathname]
                assert events, pathname
                edge = edges[pathname]
                assert edge['callee'] == 'svc:inventory', edge
                timeout = edge['timeout']['total_per_attempt']['interval']
                assert timeout['lo'] == timeout['hi'] == events[0]['timeout'], (pathname, timeout, events)
                assert all(event['timeout'] == events[0]['timeout'] for event in events)
                expected_attempts = 3 if pathname.endswith('/limited') else 1
                assert len(events) == expected_attempts, events
                maximum = 1
                for retry in edge['retries']:
                    maximum *= retry['attempts']['hi']
                assert maximum == expected_attempts, (pathname, edge['retries'])
                if expected_attempts > 1:
                    assert any('429' in condition for policy in edge['retries'] for condition in policy['conditions'])
                facts.append(dict(path=pathname, timeout_ms=events[0]['timeout'],
                                  runtime_attempts=len(events), static_max_attempts=maximum,
```

这种验证可以发现静态配置合并与真实库行为不一致的问题，但没有覆盖所有拦截器、插件版本和业务运行分支，也不是生产网络压测。

### 8.3 用真实 Spring Context 检查共享 Feign

Java 集成样例是一个真实 Maven 多模块工程：共享 API 单独打成 jar，消费模块通过构造器注入。测试启动两个独立 Spring Context，观察到的 `Request.Options` 分别为：

| Context | connectTimeout | readTimeout |
| --- | ---: | ---: |
| 第一个 | 500ms | 1400ms |
| 第二个 | 900ms | 2800ms |

两套配置没有串台，CLI 也识别出共享 Feign 的使用关系。网络返回由 fake `feign.Client` 代替；这验证的是框架实际装配与配置隔离，不代表完整线上调用链已经打通。

## 九、真实项目复验：把改善与剩余缺口一起记录

复验使用一个本地业务仓库和三个公开项目。固定公开项目版本，可以避免未来源码变化后无法解释当时的结果：

| 项目 | 固定提交 | 这次核对的事实 |
| --- | --- | --- |
| RuoYi-Cloud | `d01367ce058c61be017d746089547bd56b46e816` | 原先遗漏的共享 Feign，现在识别出 3 条具备使用方依据的调用 |
| vue-element-admin | `6858a9ad67483025f6a9432a926beb9327037be3` | 从实例盘点改善为 45 个请求上下文，5000ms 与源码一致 |
| Spring Petclinic Microservices | `68549f192d730d9967c6fcde58cdcbb1ffb07e8c` | 保留源码中的 POST 重试风险，并指出 Config Server 与 WebClient 缺口 |

本地业务仓库用于检验跨前后端、共享模块和业务封装。新增模型识别到 6 条共享 Feign 使用关系，区分了同实例下不同接口的有效超时，也保留了特定错误条件下最多 4 次尝试的重试策略。本文不公开其业务源码和部署配置。

四个项目最终都是 `partial`。RuoYi 的远程 Nacos 配置、Petclinic 的 Config Server 与部分客户端、前端的生产相对地址，都存在当前输入无法直接证明的信息。vue-element-admin 的 45 个请求并没有因为识别出 5 秒超时，就自动获得一个虚构的生产后端。

Petclinic 的退出码为 2，其余三个为 1。退出码 2 来自仍可独立成立的配置风险；1 则提示分析不完整或需要核查。它们不是“系统不可用”和“系统安全”的对应标签。

相同业务仓库输入的重复扫描，最终 JSON 逐字节一致。这个检查用于发现遍历顺序和不稳定输出问题，无法证明所有结论正确。

## 十、Windows 复验暴露的两次工程问题

### 10.1 新引入的原生解析器曾经崩溃

引入 AST 后，研发版本使用 Tree-sitter 0.25.2，在本机 Windows 的重复大仓扫描中出现原生访问异常，退出值记录为 `3221225477`。堆栈落在 Java 节点遍历附近。

这是本轮引入原生解析依赖后发现的问题，不能反过来写成旧版纯扫描逻辑一直存在的崩溃。也没有充分证据断言已经确认 C 扩展的全部根因。

对照使用 0.26.1 后，三次完整扫描均正常完成且输出一致。最终固定 `tree-sitter==0.26.1`，扫描开始前检查版本，并保留独立进程中的大型语法树、节点访问和 GC 回归。最终本地复扫及云端 Windows 组合也通过。

这个处理仍然是基于当前平台证据选择经验证版本，不是承诺原生解析器永远不会再出问题。

### 10.2 Python 测试全绿，最后一行中文输出仍能让 CI 失败

第一轮云端检查中，Windows Python 3.13 的 171 项测试已经通过，但 Node 对照程序最后打印中文时遇到 CP1252 编码异常。Linux 和共享 Feign 任务成功，也不能抵消这次 Windows 失败。

随后在 CLI 与对照入口明确使用 UTF-8，并增加 ASCII/CP1252 管道输出回归。入口代码很短：

源码：[`scripts/dda.py` 第 12 行](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/scripts/dda.py#L12)。下面是该版本的原始片段。

```python
if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8')
    raise SystemExit(main())
```

同时将 CI matrix 的 `fail-fast` 关闭，避免一个组合失败后取消另一个组合，留下未经检查的平台。

最终 GitHub Actions 的 5 个任务全部成功：Linux / Windows × Python 3.10 / 3.13，以及 Java 17 的共享 Feign 集成。Python 3.13 组合还执行了真实 axios 对照。

## 十一、现在如何使用，怎样读报告

以下命令针对本文固定的 1.2.0 仓库布局：

```bash
git clone https://github.com/Iwen-source/deadline-debt-auditor.git
cd deadline-debt-auditor
git checkout dd56704563c0516f7f23f8d822f05eb148d59afb
python -m venv .venv
# 激活虚拟环境后安装
python -m pip install -r requirements.txt
python scripts/dda.py scan /path/to/project --profile prod --out ./audit-report
```

审查配置改动时，可以保留 Git 基线并运行：

```bash
python scripts/dda.py diff /path/to/project --base HEAD --all-profiles --out ./audit-diff
```

实际使用时先看 `scan_status` 和 unresolved，再看 findings。对关键请求，核对 `request_scope`、`binding_status`、`binding_evidence` 和 `analysis_gaps`；不要只盯最后一个 HIGH 数量。

`complete` 表示支持范围内的静态输入扫描完成，不表示全系统安全。`partial` 表示存在未解析、盲区、降级或截断；`unsupported` 表示没有形成有效审查范围。报告给出预算建议时，还要检查它所依赖的关系与运行时假设。

工具的正确使用方式是一条可以回查的闭环：从入口和配置出发，核对关键边，补真实部署或远程配置证据，修改后比较。不要通过降低阈值、删除诊断或编造映射来换取一份全绿报告。

## 十二、这一轮之后还需要做什么

当前仍然是有界静态分析，不能理解任意 JavaScript 动态行为，也没有实现完整 Java 全程序分析。复杂 Maven profiles、外部父模型、动态 Spring 注入和运行时修改配置，都可能要求额外输入。

RestTemplate、WebClient、JDK HttpClient 的预算没有全面覆盖；服务级候选链也不能替代请求级调用追踪。真实取消传播、并发幂等、线上延迟分位数和故障恢复行为，需要其他观测与测试。

接下来的改进应该继续围绕可复现样例推进：收集漏识别或误关联的最小仓库，先保留失败回归，再决定扩展哪一类语义；对新框架能力增加真实库对照；给不支持的输入清晰缺口。单纯继续堆规则编号、增加宣传词或追求更高的“已知字段比例”，都不足以说明工具更可靠。

本轮最大的收获是把审查结论与证据范围放在同一个模型里。源码能证明多少，工具就应说到哪里；剩下的部分让用户看得见，并知道该去哪里补证据。

## 源码与可复核记录

- [本文对应提交：dd56704](https://github.com/Iwen-source/deadline-debt-auditor/commit/dd56704563c0516f7f23f8d822f05eb148d59afb)
- [固定版本 README](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/README.md)
- [固定版本验证说明](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/references/validation.md)
- [最终 GitHub Actions：5 个任务成功](https://github.com/Iwen-source/deadline-debt-auditor/actions/runs/50488750316)
- [真实 axios 对照入口](https://github.com/Iwen-source/deadline-debt-auditor/blob/dd56704563c0516f7f23f8d822f05eb148d59afb/tests/integration/request_oracle.py)
- [共享 Feign 集成工程](https://github.com/Iwen-source/deadline-debt-auditor/tree/dd56704563c0516f7f23f8d822f05eb148d59afb/tests/integration/shared-feign)

本文的 173 项测试、真实项目复扫、原生解析器对照及编码修复数据来自该轮本地验收材料和对应云端运行。代码引用固定到同一提交，后续版本的目录和能力请以当前 README 为准。
