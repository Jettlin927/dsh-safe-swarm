# 🛡️ Safe Swarm · 防踩踏并发蜂群 (`dsh-safe-swarm`)

> **Lock-Free MVCC/OCC + Causal Partial Rollback + AST/Config Contract Guard for 15–20 Cheap-Model Workers in DeepSeek Harness.**  
> 专为 **15~20 个便宜模型并发干活**设计的 DeepSeek Harness (DSH) 多 Agent 编排插件：不靠 Prompt 祈祷模型“自觉”，靠确定性代码层事务引擎兜底。

![Safe Swarm 并发蜂群面板（16 并发防踩踏模拟与产物留痕）](assets/dashboard-16-sim.png)

<details>
<summary>📸 查看更多真机截图：真实 8 并发调研与静默看门狗自动恢复</summary>

![Safe Swarm 真实 8 并发任务与看门狗超时自动重跑](assets/dashboard-real-watchdog.png)

</details>

---

## 为什么需要 Safe Swarm？

当你在一个 DSH 聊天窗口里，让 **1 个强模型 Supervisor** 把复杂工程拆成 **15~20 个子任务**，交给一群**便宜模型 Worker**（如 `deepseek-chat`、`qwen-turbo`、`gpt-4o-mini`）并发执行时，很快就会遇到三大灾难：

1. **盲目踩踏（“咖啡被当垃圾扔掉”）**：Worker A 刚买好咖啡放在桌上（写完核心文件），Worker B 负责“打扫桌面”，无视 System Prompt 里的嘱咐，反手就把咖啡给删了。
2. **跨文件语义破坏（“你改了接口，我还在调旧签名”）**：Worker A 在 `src/auth.ts` 把 `verifyToken(token)` 改成了 `async verifyToken(token, opts)`；Worker B 在完全不同的文件 `src/order.ts` 里还在调旧签名。传统文件锁完全拦不住！
3. **一锅端重跑或死锁**：加粗粒度文件锁会让 16 个 Worker 排长队甚至死锁；一旦出错又只能整批重跑，白白烧光 Token。

**Safe Swarm 的核心主张**：
把数据库里的 **无锁 MVCC / 乐观并发控制（OCC）** + **因果最小回滚（Causal Partial Rerun）** + **轻量级 AST/配置契约校验（Contract Guard）** 搬进 DeepSeek Harness 的工具拦截层，让 15~20 个便宜模型**放心大胆并发写，冲突只在提交瞬间精准拦截，只重跑受污染的最小子集**。

---

## ☕ 经典场景图解：买咖啡不被当垃圾扔掉

```text
时间线   Worker-01 (买咖啡)              Worker-02 (打扫桌面 · 便宜模型)         Worker-06..16 (其他 11 个并发任务)
──────   ──────────────────              ─────────────────────────────           ───────────────────────────────
t=0      开启 MVCC 事务 (snap v1)         开启 MVCC 事务 (snap v1)                 各自在 snap v1/v3 并发干活...
t=1      写入 desk/coffee.md
         标记 Artifact: protected 🔒
         OCC 校验通过 -> 提交 (v2) ✅
t=2                                      读取到旧快照，试图 delete desk/coffee.md
                                         ⛔ ToolGuard + OCC 双重拦截！
                                         命中: protected_artifact_violation
                                         -> 物理文件毫发无损！咖啡保住了 ☕
                                         -> 仅回滚 Worker-02 (conflict-rerun)     不受任何影响，继续提交 ✅
t=3                                      基于新快照 v2 + 冲突提示自动重跑：
                                         跳过 coffee.md，仅清理 trash.tmp -> 提交 ✅
```

### ⚡ 进阶场景：跨文件函数签名破坏 & 因果最小回滚

- **Worker-03** 修改 `src/auth.ts`，将导出函数改为 `async verifyToken(token: string, opts: Opts)` 并提交。
- **Worker-04** 在 `src/order.ts` 中仍以 1 个参数调用 `verifyToken(token)`；**Worker-05** 依赖 `order.ts` 编写单测。
- **Contract Checker** 在提交校验时捕获跨文件 `signature_contract_break`，**Causal Graph** 计算出最小污染集合仅为 **`[Worker-04, Worker-05]`**——仅重跑这两个 Worker，其余无关并发 Worker 零中断！

---

## 🏗️ 系统架构

```mermaid
flowchart TB
    User["用户单聊天窗口"] --> Supervisor["强模型 Supervisor"]

    subgraph Plugin["dsh-safe-swarm (DeepSeek Harness Cordis Plugin)"]
        Tools["DSH Supervisor / Worker Tools<br/>(swarm_plan_dag / swarm_dispatch / worker_mark_ready)"]
        Guard["ToolGuard & Middleware<br/>(tools.guard + tools/execute 自动记录 ReadSet/WriteSet)"]
        Scheduler["Bounded Worker Pool Scheduler<br/>(有界并发 / 便宜模型路由 / 429 Fallback / 熔断器)"]
        OCC["MVCC / OCC Engine<br/>(Snapshot Isolation + Read/Write 冲突校验)"]
        Contract["AST / Config Contract Checker<br/>(TS/JS 导出签名 + JSON/YAML 键保护)"]
        Causal["Causal Partial Rollback<br/>(仅回滚最小受污染下游子集)"]
        Ledger["Blackboard & Artifact Ledger<br/>(Protected Work Trace + Append-Only Event Log)"]
        API["HTTP & SSE Routes<br/>(/dsh-safe-swarm/api/state, /events, /demo/simulate)"]
    end

    UI["Web UI Battle Dashboard<br/>(DSH 面板 client/index.ts & 独立预览 client/standalone.html)"]

    Supervisor --> Tools
    Tools --> Scheduler
    Scheduler -->|"DSH 0.2.1/0.2.2 startActivation"| Workers["15~20 Cheap-Model Workers"]
    Workers --> Guard
    Guard --> OCC
    OCC --> Contract
    OCC --> Causal
    OCC --> Ledger
    Causal -->|"仅重跑受污染 Worker"| Scheduler
    Ledger --> API
    API -->|"SSE 实时流"| UI
```

---

## 📊 A/B 量化 Benchmark（20 并发实测对比）

为了用硬数据验证无锁 MVCC/OCC + 跨文件契约校验 + 因果最小局部回滚的实际收益，`dsh-safe-swarm` 内置了**零 API 费用、100% 确定性可复现**的真实磁盘 Benchmark 套件（5 类高并发多智能体场景，累计 **94 Worker 并发任务**，单场景最高 **20 并发**，完整报告见 [`benchmarks/RESULTS.md`](./benchmarks/RESULTS.md)）：

| 对比模式 | 静默破坏数 / 破坏率 | 跨文件/导出签名破坏拦截率 | 返工浪费 Token（相对全量重跑节省） | 任务通过率 | 平均模拟并行轮次 | 物理磁盘回滚 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Baseline A: 无保护并发 | 17/17 (100.0%) | 0/4 (0.0%) | 0 *(未检测不重跑)* | 77/94 (81.9%) | 1.8 | 0 |
| Baseline B: 文件锁 + 全量重跑 | 11/17 (64.7%) | 0/4 (0.0%) | 116,000 *(基线 0.0%)* | 83/94 (88.3%) | 3.6 | 0 |
| **Treatment C: `dsh-safe-swarm`** | **0/17 (0.0%)** | **4/4 (100.0%)** | **45,200 (节省 61.0%)** | **94/94 (100.0%)** | **2.8** | **17 次** |

- **0% 静默破坏（0/17）**：在「买咖啡防误删」「JSON/YAML 配置键防删」「跨文件 TS/Python 签名破坏」「多跳因果污染」「20 并发混合冲刺」全部 5 类场景中实现 0 处静默数据破坏与 **100.0% 任务通过率（94/94）**，触发 17 次哈希校验物理磁盘回滚。
- **100% 跨文件签名拦截（4/4 vs 文件锁 0/4）**：当提供方与调用方并发修改不同文件时，粗粒度文件锁因路径互不相交拦截率为 0.0%，而 `dsh-safe-swarm` 基于 AST 契约校验全部精准拦截。
- **最高节省 85.0% 返工 Token**：在 20 并发多跳因果污染链（W4：1 上游 + 2 下游 + 17 独立任务）中，仅重跑受污染的 3 个任务（9,000 vs 全量重跑 60,000 Token，节省 **85.0%**）；20 并发混合冲刺（W5）节省 **70.0%**，全量综合节省 **61.0%**。

一键复现命令：

```bash
npm run benchmark   # 运行完整 A/B 实测并刷新 benchmarks/RESULTS.md
npm test            # 包含 5 项 Benchmark 硬指标断言在内的全量自动化测试
```

---

## 🆚 与传统 `dsh-agent-teams` 编排方案的差异

| 维度 | 传统 `dsh-agent-teams` / 群聊模式 | `dsh-safe-swarm`（本项目） |
| :--- | :--- | :--- |
| **并发控制模型** | 靠 Prompt 约定或粗粒度文件锁，容易死锁或被便宜模型无视 | **无锁 MVCC / 乐观并发控制（OCC）**：并发读写不阻塞，提交时确定性校验 |
| **工作留痕防误删** | 聊天记录口头汇报，其他 Worker 容易遗忘或误删 | **Protected Artifact Ledger**：SHA-256 留痕 + `ready/protected` 写保护，物理拦截误删 |
| **跨文件冲突检测** | 仅看文件路径是否重合，拦不住跨文件接口破坏 | **AST / Config Contract Guard**：解析 TS/JS 导出签名与 JSON/YAML 键，跨文件拦截语义破坏 |
| **冲突恢复粒度** | 报错中断或人工介入重跑整批 | **Causal Partial Rerun**：基于因果依赖图仅回滚最小受污染子集，无关 Worker 零中断 |
| **通信复杂度** | 群聊广播 $O(N^2)$，便宜模型上下文迅速爆炸 | **黑板（Blackboard）+ 最小冲突 Diff 注入**，开销降至 $O(N)$ |
| **跨平台部署** | 部分方案依赖 `better-sqlite3` 原生编译（Windows 易失败） | **零原生编译依赖**，开箱即跑在 Windows / macOS / Linux (Node 22+/24) |

---

## 📁 目录结构

```text
dsh-safe-swarm/
├── package.json                  # DSH Cordis 双端插件清单 (零原生编译依赖)
├── cordis.patch.yml              # DSH bundle 挂载补丁
├── tsconfig.json                 # NodeNext ESM TypeScript 配置
├── src/
│   ├── index.ts                  # Cordis 插件主入口（懒加载 ctx.get + 优雅卸载）
│   ├── types.ts                  # 全链路强类型定义（MVCC / Artifact / Conflict / SSE）
│   ├── store/
│   │   └── ledger.ts             # 黑板存储与 Artifact 留痕账本（JSONL + 原子快照）
│   ├── mvcc/
│   │   ├── contract-checker.ts   # TS/JS 导出签名 & JSON/YAML 配置键契约校验器
│   │   └── occ-engine.ts         # MVCC/OCC 事务引擎与因果最小回滚计算器
│   └── dsh/
│       ├── json-safe.ts          # 工具返回值无损 JSON 投影（避免 DSH “value is not lossless JSON”）
│       ├── tool-guard.ts         # DSH tools.guard / tools/execute / approval 拦截适配层
│       ├── scheduler.ts          # 有界并发 Worker 调度器、异构模型路由与熔断器
│       ├── tools.ts              # Supervisor & Worker 编排工具定义
│       └── http-routes.ts        # HTTP/SSE API 与 16-Worker 零成本仿真接口
├── client/
│   ├── index.ts                  # DSH 桌面端战情大盘面板（按角色模型路由 / 任务详情抽屉 / 一键中止）
│   └── standalone.html           # 独立浏览器战情大盘（支持直开预览与本地仿真）
├── benchmarks/
│   ├── scenarios.ts              # 5 类高并发真实磁盘 A/B 基准场景（最高 20 并发）
│   ├── run-ab-benchmark.ts       # 可复现 Benchmark 运行器与 Markdown 报告生成器
│   └── RESULTS.md                # 实测量化 A/B 报告
└── test/
    ├── mvcc.test.ts              # 买咖啡防误删 / 跨文件签名破坏 / 因果级联回滚单测
    ├── bridge.test.ts            # ToolGuard / 按角色路由 / 一键中止 / 任务详情 API 集成测试
    └── benchmark.test.ts         # Benchmark 0% 破坏 / 100% 跨文件拦截 / >=60% 省 Token 断言
```

---

## 🚀 本地开发、测试与战情大盘体验

### 1. 类型检查、编译与运行全部测试

```bash
cd dsh-safe-swarm
npm run typecheck
npm run build
npm test
```

也可以分别运行核心 MVCC 引擎测试和 DSH Bridge 集成测试：

```bash
npm run test:mvcc
npm run test:bridge
```

### 1.1 `swarm_plan_dag` 的任务行格式（防 JSON 截断/转义炸裂）

Supervisor 一次最多提交 **8 个任务**，每个任务是一条紧凑字符串，而不是嵌套对象：

```text
T01|审计事务引擎|deps:T00|write:docs/02-engine.md|读取 src/mvcc 找出 3 个缺陷
```

- 只有 `taskId` 与 `title` 必填；`deps:` / `write:` / `out:` / `accept:` 段可选，其余段落都会拼进任务简介；
- 单个任务简介硬上限 400 字符（超限会被工具直接打回，并提示先把长文档写进文件再引用路径）；
- 参数里**禁止**出现 ASCII 双引号、代码围栏和换行——模型在这些位置漏转义一个 `"` 就会让整轮工具调用解析失败；请用 `「」` 代替引号。

### 1.2 Supervisor 工具与 `swarm_wait` 游标等待

| 工具名 | 角色 | 用途说明 |
| :--- | :--- | :--- |
| `swarm_plan_dag` | Supervisor | 规划紧凑 DAG 任务图（支持分批追加，内置环检测） |
| `swarm_dispatch` | Supervisor | 启动有界并发 Worker 池并派发就绪任务 |
| `swarm_wait` | Supervisor | **游标阻塞等待**（`afterSeq` + `mode: 'meaningful' \| 'any' \| 'terminal' \| 'drained'`），替代高频轮询 `swarm_status`，只在关键事件（提交/冲突/回滚/超时/熔断/完成）到达时唤醒 |
| `swarm_status` | Supervisor | 查询当前快照、任务进度与统计摘要 |
| `swarm_override_artifact` | Supervisor | 特权解锁某个 `protected` 受保护产物并记录审计原因 |
| `worker_mark_ready` / `worker_complete_task` | Worker | 登记受保护留痕产物并触发 OCC 校验与事务提交 |

---

## 🛡️ 生产级韧性保障

针对真实长时间并发运行中的崩溃、限流、脏写与失控风险，`dsh-safe-swarm` 内置 7 层确定性韧性机制：

1. **物理磁盘回滚（`DISK_ROLLBACK`）**：在写/删工具执行前自动采集原文件快照与哈希；发生 OCC 冲突或因果局部回滚时，校验磁盘当前 SHA-256 仍匹配脏写哈希后自动还原旧文件或清理脏新建文件（带路径穿越与符号链接防护，且绝不覆盖其他已提交事务的新写入）。
2. **物理 Drain 与 `txId`/`attemptId` 围栏**：中止或超时取消 Worker 时，等待底层 `activation.result` 落定（带 5s 兜底超时）后才解绑 `ToolGuard` 与释放并发槽位，杜绝在途写盘脱管；陈旧尝试的迟到回调会被围栏静默拒绝。
3. **事件优先持久化 + `.owner` 排他锁 + 启动孤儿恢复（`ORPHAN_RECOVERED`）**：`events.jsonl` 追加 `fsync` 并在加载时自动隔离修复崩溃残损尾行（torn-tail）；`state.json` 采用防抖原子 checkpoint；目录级 `.owner` 排他锁防止多实例写花状态；重启自动调用 `recoverOrphans()` 回收遗留 `running`/`active` 孤儿任务。
4. **结构化错误分类 + 双时钟看门狗（`WATCHDOG_TIMEOUT` / `CIRCUIT_BREAKER_OPEN`）**：
   - 区分 `permanent`（401/403 直接上报）、`effort`（推理强度不支持自动降级且不耗重试次数）、`quota`（切备用 Provider 或上报）与 `transient`（429/5xx 指数退避 + `Retry-After` + 抖动 + `spawnStaggerMs` 波次错峰 + Provider 连续失败断路器）；
   - 双时钟看门狗同时监控**静默超时**（`idleTimeoutSeconds`）与**单次硬超时**（`maxAttemptSeconds`）。
5. **沙箱上限继承与 Shell 通配符收紧**：派发 Worker 时同步捕获父会话 `sandboxPolicy`（`read-only` 绝不放行任何写操作）；拦截含 `*`/`?`/变量展开/重定向且指向受保护产物目录的危险 Shell 命令。
6. **`expectedOutputs` 确定性验收门控**：提交时校验声明产物真实存在、非空、无路径穿越与符号链接/硬链接，缺失则打回定向重跑（`missing_output`）。
7. **前端单 SSE 连接池 + 200ms 节流合并 + 乐观锁重跑**：同 `apiBase` 引用计数复用唯一 `EventSource`；高频事件 200ms 合并刷新；手动重跑携带 `expectedAttempt`（HTTP `409` 自动提示并刷新最新状态）。

> **诚实边界说明**：跨文件契约校验目前覆盖 TS/JS（含 `export { ... }` / `export default` / re-export）、JSON/YAML 键与 Python 顶层 `def`/`async def`，不替代完整类型检查器（如 `tsc` / `mypy`）；对完全脱离工作区外的系统级副作用（如外部网络/数据库写入），需配合宿主的 `sandboxPolicy` 一起约束。

### 2. 3 秒体验 16-Worker 冲突仿真战情大盘（0 Token 消耗）

- **方式 A（无需启动 DSH，直接打开浏览器）**：  
  直接用浏览器打开 [`client/standalone.html`](./client/standalone.html)，点击右上角 **`▶ 16并发模拟`**，即可在 3 秒内观看“买咖啡不被扔掉”、“跨文件函数签名破坏拦截”、“物理磁盘回滚”与“因果最小局部回滚”的实时泳道演示。
- **方式 B（接入 DSH Host 运行时）**：  
  在 DSH 中加载本插件后：
  - 左侧导航栏点击 **并发蜂群** 打开内置战情大盘（自动跟随 DSH 浅色/深色主题），点击顶部 **`⚙ 插件设置`** 可下拉选择本机模型并免重启热更新并发/超时/物理回滚配置；
  - 或在浏览器访问 `/dsh-safe-swarm/ui`（SSE 实时订阅 `/dsh-safe-swarm/api/events`，点击仿真按钮调用 `POST /dsh-safe-swarm/api/demo/simulate`）。

---

## 📦 安装与使用

### 方式一：通过 DSH CLI / 插件市场安装（推荐）

```bash
dsh plugin add dsh-safe-swarm
```

安装完成后重启 DeepSeek Harness Desktop，在左侧边栏点击 **并发蜂群**，打开右上角 **`⚙ 插件设置`** 即可下拉选择本机已配置的便宜模型（如 `qwen3-coder-flash`、`qwen-flash`、`deepseek-chat`），保存后免重启立即热生效。

### 方式二：本地源码开发与挂载

```bash
git clone https://github.com/Jettlin927/dsh-safe-swarm.git
cd dsh-safe-swarm
npm install
npm run build
npm test
```

若要直接挂载到本机 DeepSeek Harness Desktop Profile（默认 `~/.dsh/profiles/desktop`）：
1. 将本仓库链接或安装到 `~/.dsh/profiles/desktop/node_modules/dsh-safe-swarm`；
2. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中引入本插件（参考仓库根目录的 [`cordis.patch.yml`](./cordis.patch.yml)）；
3. 重启 DSH Desktop，即可在左侧栏看到 **并发蜂群** 入口。

---

## 🗺️ Roadmap & 版本亮点

- **v0.2.0（当前版本）**：
  - **可复现 A/B 量化 Benchmark（`npm run benchmark`）**：5 类最高 20 并发真实磁盘工作负载实测对比（0% 静默破坏、100% 跨文件签名拦截、最高 85% / 综合 61% 返工 Token 节省）；
  - **按角色分层模型路由（`roleRoutes`）**：在「⚙ 插件设置」中为 `编码 builder` / `调研 researcher` / `验收 reviewer` 分别绑定专属模型与提供商，保存后免重启立即热生效；
  - **任务详情抽屉（Task Inspector Drawer）**：点击泳道任意任务卡片即可滑出侧边详情抽屉，查看任务描述、实际路由模型、Attempt 执行历史、ReadSet/WriteSet 文件清单、名下受保护产物、冲突与因果回滚详情，并支持乐观锁内联重跑；
  - **顶部一键「⏹ 中止运行」**：运行中/规划中状态支持带内联二次确认的一键安全中止（`POST /api/runs/:runId/abort`），物理排空所有活跃 Worker 并记录审计状态。
- **v0.1**：
  - 无锁 MVCC/OCC 事务引擎、Protected Artifact Ledger 与跨文件 TS/JS/JSON/YAML/Python 契约校验；
  - 因果最小局部回滚 + 写前快照安全物理磁盘回滚（`DISK_ROLLBACK`）；
  - 物理 Drain + `txId`/`attemptId` 围栏、`.owner` 排他锁、尾行修复与启动孤儿恢复；
  - 结构化错误分类、双时钟看门狗、Provider 断路器与 `swarm_wait` 游标等待工具；
  - 全中文浅/深色自适应战情大盘 + 内置「⚙ 插件设置」热更新弹窗。
- **v0.3（展望）**：
  - 产物留痕面板支持在线查看 Unified Diff 与一键 Supervisor 特权解锁（`swarm_override_artifact`）；
  - 可选 Git Worktree 物理隔离后端（与无锁 MVCC 事务引擎互补，面向超大型仓库并发重构）；
  - 更丰富的语言契约提取器（Go / Rust / Java）与跨 Run 历史回放视图。

---

## 🛡️ DeepSeek Harness 兼容性与安全保障

- **防桌面端白屏铁律**：`client/index.ts` 的 `apply(ctx)` 与渲染回调全程包裹 `try/catch`，并内置 React `ErrorBoundary` 适配，绝不会导致 DSH Desktop 白屏。
- **DSH 0.2.1 / 0.2.2 双版本兼容**：`startActivation` 同时兼容 `spec.request` 与顶层字段；所有可选 Cordis 服务均采用 `ctx.get(...)` 懒查找。
- **嵌套沙箱防绕过**：`tool-guard` 显式检测 `exec.parent`，防止 Worker 在 `run_code` 等嵌套执行环境中绕过受保护产物校验。

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源。
