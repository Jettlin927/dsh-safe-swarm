<div align="center">

**[简体中文](README.md) | [English](README.en.md)**

# 🛡️ Safe Swarm (`dsh-safe-swarm`)

### **让 15~20 个便宜 AI 模型并发干活零踩踏：0% 静默破坏、100% 跨文件签名拦截、节省 61%~85% 返工 Token**

[![npm version](https://img.shields.io/npm/v/dsh-safe-swarm?color=2563eb&label=npm)](https://www.npmjs.com/package/dsh-safe-swarm)
[![npm downloads](https://img.shields.io/npm/dm/dsh-safe-swarm?color=16a34a&label=downloads)](https://www.npmjs.com/package/dsh-safe-swarm)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![0% Silent Corruption](https://img.shields.io/badge/Silent_Corruption-0%25_(0%2F17)-16a34a)](./benchmarks/RESULTS.md)
[![61% Rework Saved](https://img.shields.io/badge/Rework_Tokens_Saved-61%25~85%25-7c3aed)](./benchmarks/RESULTS.md)
[![DeepSeek Harness Plugin](https://img.shields.io/badge/DeepSeek_Harness-Plugin-0f172a)](https://github.com/Jettlin927/dsh-safe-swarm)

```bash
dsh plugin add dsh-safe-swarm
```

</div>

![Safe Swarm 并发蜂群面板（16 并发防踩踏模拟与产物留痕）](assets/dashboard-16-sim.png)

<details>
<summary>📸 查看更多真机截图：真实 8 并发调研与静默看门狗自动恢复</summary>

![Safe Swarm 真实 8 并发任务与看门狗超时自动重跑](assets/dashboard-real-watchdog.png)

</details>

---

## 📖 什么是 `dsh-safe-swarm`？

`dsh-safe-swarm` 是一个面向 **DeepSeek Harness (DSH)** 的开源多智能体（Multi-Agent）并发编排插件（MIT 协议、零原生编译依赖）。它不靠 Prompt 祈祷模型“自觉”，而是将数据库级的**无锁 MVCC / 乐观并发控制（OCC）**、**AST / 配置跨文件契约校验**、**哈希校验物理磁盘回滚**、**因果最小局部重跑（Causal Partial Rollback）**以及可选的 **Git Worktree 物理隔离**内置于工具拦截层。在 5 类最高 20 并发的真实磁盘 A/B 实测中，它实现了 **0% 静默破坏（0/17）**、**100% 跨文件签名拦截（4/4）** 与 **61.0%~85.0% 返工 Token 节省**。

---

## ✨ v0.2.1 核心亮点

- **🔀 可选 Git Worktree 物理隔离 + 串行合并队列（`isolationMode: 'worktree'`）**：除默认**无锁 MVCC** 模式外，可在「⚙ 插件设置」一键切换为 Git Worktree 物理隔离模式——每个 Worker 在独立 `git worktree` 副本中并发读写，提交时进入串行合并队列执行契约校验与合并，彻底消除大仓库并发构建干扰，结束后自动清理 worktree。
- **🌳 有界两层组长派活（`maxDepth: 2` + 5 道确定性护栏）**：默认 `maxDepth=1`（单层并发），可按需开启 `maxDepth=2` 让组长 Worker 再向下委派子任务，并内置 **5 道防失控硬护栏**：最大深度硬锁（`depth <= 2`）、单组长子任务数上限、全局并发池共享配额、父子总 Token/超时预算继承、以及子任务异常自动上报父级，绝不递归爆炸。
- **🔬 可选 TypeScript Compiler API 真实 AST 契约校验**：在轻量级零依赖契约提取之上，支持按需启用真实 TypeScript Compiler API 解析导出函数/类型签名，精准拦截跨文件异步升级、必填参数变更与 re-export 破坏。
- **🎛️ 按角色分层路由 + 任务详情抽屉 + 一键安全中止**：在 DSH 桌面端战情大盘中为 `builder` / `researcher` / `reviewer` 绑定不同便宜模型，点击任意任务泳道查看 ReadSet/WriteSet 与因果链，运行中支持带二次确认的一键物理排空中止。

---

## 📊 A/B 量化 Benchmark（最高 20 并发真实磁盘实测）

`dsh-safe-swarm` 内置**零 API 费用、100% 确定性可复现**的真实磁盘 Benchmark 套件（5 类高并发多智能体场景，累计 **94 Worker 并发任务**，单场景最高 **20 并发**，完整明细见 [`benchmarks/RESULTS.md`](./benchmarks/RESULTS.md)）：

| 对比模式 | 静默破坏数 / 破坏率 | 跨文件/导出签名破坏拦截率 | 返工浪费 Token（相对全量重跑节省） | 任务通过率 | 平均模拟并行轮次 | 物理磁盘回滚 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Baseline A: 无保护并发 | 17/17 (100.0%) | 0/4 (0.0%) | 0 *(未检测不重跑)* | 77/94 (81.9%) | 1.8 | 0 |
| Baseline B: 文件锁 + 全量重跑 | 11/17 (64.7%) | 0/4 (0.0%) | 116,000 *(基线 0.0%)* | 83/94 (88.3%) | 3.6 | 0 |
| **Treatment C: `dsh-safe-swarm`** | **0/17 (0.0%)** | **4/4 (100.0%)** | **45,200 (节省 61.0%)** | **94/94 (100.0%)** | **2.8** | **17 次** |

- **0% 静默破坏（0/17）**：在「买咖啡防误删」「JSON/YAML 配置键防删」「跨文件 TS/Python 签名破坏」「多跳因果污染」「20 并发混合冲刺」全部 5 类场景实现 **0 处静默破坏**与 **100.0%（94/94）任务通过率**，触发 **17 次** SHA-256 哈希校验物理磁盘回滚。
- **100% 跨文件签名拦截（4/4 vs 文件锁 0/4）**：当提供方与调用方并发修改不同文件时，文件锁因路径互不相交拦截率为 **0.0%**；`dsh-safe-swarm` 基于 AST 契约校验全部精准拦截。
- **最高节省 85.0% 返工 Token**：在 20 并发多跳因果污染链（W4：1 上游 + 2 下游 + 17 独立任务）中，仅重跑受污染的 3 个任务（9,000 vs 全量重跑 60,000 Token，节省 **85.0%**）；20 并发混合冲刺（W5）节省 **70.0%**，全量综合节省 **61.0%**。

一键复现：

```bash
npm run benchmark   # 运行完整 A/B 实测并刷新 benchmarks/RESULTS.md
npm test            # 运行包含 5 项 Benchmark 硬指标断言在内的全量自动化测试
```

---

## 💰 便宜模型经济账：20 并发干一轮只要几分钱

为什么要用 1 个强模型 Supervisor 指挥 15~20 个便宜模型 Worker？因为**代码层的确定性事务引擎替便宜模型兜住了“忘记规则、误删文件、调错签名”的底**，你可以放心地把高频编码、调研、视觉验收全部路由到超低价 Flash 模型：

| 蜂群角色 | 推荐模型组合（示例） | 典型单次用量（20 并发任务） | 估算单轮成本（参考公开阶梯价） |
| :--- | :--- | :--- | :---: |
| **Supervisor（拆解与验收）** | `deepseek-reasoner` / `claude-sonnet` | 1 个主控（~15K tokens） | ~$0.01–$0.03 |
| **编码 Builder（×12）** | `qwen3-coder-flash` | 12 并发编码（~180K tokens） | ~$0.01–$0.02 |
| **调研 Researcher（×6）** | `qwen-flash` | 6 并发检索/读码（~90K tokens） | <$0.005 |
| **视觉验收 Visual QA（×2）** | `qwen3-vl-flash` | 2 并发截图审查（~20K tokens） | <$0.005 |
| **合计（20 并发完整冲刺）** | **1 强 + 20 便宜异构蜂群** | **~305K tokens（因果回滚省 61%~85% 返工）** | **≈ $0.03–$0.06 / 轮（几毛人民币）** |

> 相比全部使用顶级旗舰模型串行执行（动辄 $1.5–$4.0 / 轮且耗时长 5–10 倍），`dsh-safe-swarm` 结合「按角色分层模型路由」与「因果最小局部重跑」，把**高并发 AI 编程成本压低 20× 以上**，同时保证 0% 静默破坏。

---

## 🆚 竞品横向对比矩阵

| 对比维度 | `dsh-safe-swarm`（本项目） | `dsh-agent-teams` | `mcp_agent_mail` | `Gas Town` | 裸跑并发 Agent（Naive） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **并发控制模型** | **无锁 MVCC / OCC + 可选 Git Worktree 串行合并队列** | 群聊协调 / Prompt 约定 | 异步邮箱 + 文件租约（Advisory Lease） | Git 分支 / 角色编排 | 无并发控制，盲目并发覆写 |
| **跨文件语义保护** | **✅ AST / TS Compiler + JSON/YAML 契约校验（100% 拦截）** | ❌ 无跨文件签名检测 | ❌ 仅文件路径级租约 | ⚠️ 依赖事后 CI / 人工审查 | ❌ 完全无保护（0% 拦截） |
| **便宜模型适配度** | **✅ 极佳**：代码层物理拦截 + 按角色路由 + 429 熔断 | ⚠️ 依赖模型自觉，便宜模型易漏看群聊 | ⚠️ 依赖模型主动发信/守租约 | ⚠️ 偏重强模型长流程 | ❌ 便宜模型极易“把咖啡当垃圾扔掉” |
| **冲突返工成本** | **极低**：因果依赖图最小局部回滚（**省 61%~85% Token**） | 高：群聊上下文 $O(N^2)$ 膨胀或整批重跑 | 中：需人工或 Agent 协调重试 | 中高：分支冲突手动/重跑解决 | 极高：静默破坏需人工排查重写 |
| **安装与接入成本** | **极低**：`dsh plugin add dsh-safe-swarm`（零原生编译，Win/Mac/Linux） | 低：DSH 插件接入 | 中：需额外部署 MCP 邮件服务与数据库 | 高：多组件 CLI / 运维配置复杂 | 极低：但生产不可用 |

---

## ☕ 经典场景与系统架构

```text
时间线   Worker-01 (买咖啡)              Worker-02 (打扫桌面 · 便宜模型)         Worker-06..20 (其他 15 个并发任务)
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

```mermaid
flowchart TB
    User["用户单聊天窗口"] --> Supervisor["强模型 Supervisor"]

    subgraph Plugin["dsh-safe-swarm (DeepSeek Harness Cordis Plugin)"]
        Tools["DSH Supervisor / Worker Tools<br/>(swarm_plan_dag / swarm_dispatch / swarm_wait)"]
        Guard["ToolGuard & Middleware<br/>(自动记录 ReadSet/WriteSet + 写前快照)"]
        Scheduler["Bounded Pool Scheduler<br/>(按角色模型路由 / Depth<=2 护栏 / 429 熔断)"]
        Isolation["隔离层：无锁 MVCC/OCC 或 Git Worktree 串行合并队列"]
        Contract["AST / TS Compiler / Config Contract Guard"]
        Causal["Causal Partial Rollback + SHA-256 物理磁盘回滚"]
        Ledger["Blackboard & Protected Artifact Ledger"]
    end

    UI["Web UI 战情大盘 (client/index.ts & client/standalone.html)"]

    Supervisor --> Tools --> Scheduler --> Workers["15~20 便宜模型 Workers"]
    Workers --> Guard --> Isolation --> Contract --> Causal --> Ledger
    Causal -->|"仅重跑受污染最小子集"| Scheduler
    Ledger -->|"SSE 实时推送"| UI
```

---

## 📦 安装与 3 秒体验

### 方式一：DSH CLI 一键安装（推荐）

```bash
dsh plugin add dsh-safe-swarm
```

安装后重启 DeepSeek Harness Desktop，在左侧栏点击 **并发蜂群**，打开 **`⚙ 插件设置`** 即可配置 Worker 模型、角色路由、**隔离模式（无锁 MVCC / Git Worktree）**与**最大委派深度（1 / 2）**，保存后免重启热生效。

### 方式二：0 Token 浏览器体验 16 并发战情大盘

直接用浏览器打开 [`client/standalone.html`](./client/standalone.html)，点击右上角 **`▶ 16并发模拟`**，3 秒内观看“买咖啡防误删”、“跨文件签名拦截”、“物理磁盘回滚”与“因果局部重跑”的实时泳道演示。

### 方式三：本地源码开发与测试

```bash
git clone https://github.com/Jettlin927/dsh-safe-swarm.git
cd dsh-safe-swarm
npm install
npm run build
npm test
```

---

## 🛡️ 生产级韧性保障

1. **SHA-256 哈希校验物理磁盘回滚（`DISK_ROLLBACK`）**：写前快照 + 冲突时校验磁盘哈希再还原，绝不覆盖其他已提交事务的新写入。
2. **物理 Drain 与 `txId`/`attemptId` 围栏**：中止或超时取消 Worker 时等待底层落定后才解绑拦截器，迟到回调静默丢弃。
3. **事件优先持久化 + `.owner` 排他锁 + 孤儿恢复**：`events.jsonl` 追加 `fsync` + torn-tail 自动修复 + 重启自动回收 `running` 孤儿任务。
4. **结构化错误分类 + 双时钟看门狗**：区分 `permanent`/`effort`/`quota`/`transient`，配合指数退避、波次错峰（`spawnStaggerMs`）与 Provider 断路器。
5. **沙箱上限继承 + `expectedOutputs` 验收门控**：继承父会话 `sandboxPolicy`，拦截受保护目录的危险通配符 Shell 命令，缺失声明产物自动打回重跑。
6. **防桌面端白屏铁律**：`client/index.ts` 全链路 `try/catch` + React `ErrorBoundary` + 单 SSE 连接池 + 200ms 节流合并。

---

## ❓ 常见问题（FAQ）

### 1. 如何防止多个 AI 编程 Agent 并发时互相覆盖或误删彼此的文件？
传统方案依赖 System Prompt 约束，但便宜模型在长上下文或高并发下经常无视约定。`dsh-safe-swarm` 在工具执行层引入 **Protected Artifact Ledger**（受保护产物账本）与 **MVCC/OCC 事务引擎**：每个已完成产物都会记录 SHA-256 哈希并标记 `protected`；任何后续 Worker 试图覆盖或删除时，都会在 `ToolGuard` 与 OCC 提交阶段被确定性代码拦截，并触发写前快照物理回滚，实现实测 **0% 静默破坏（0/17）**。

### 2. 为什么选择无锁 MVCC/OCC 而不是文件锁（File Locks）？
粗粒度文件锁有两个致命缺陷：第一，15~20 个 Worker 抢锁会导致严重串行排队甚至死锁；第二，**文件锁完全拦不住跨文件语义破坏**（例如 Worker A 改了 `src/auth.ts` 的函数签名，Worker B 并发改了 `src/order.ts` 调用旧签名，路径互不相交，实测文件锁拦截率为 **0/4 = 0.0%**）。无锁 MVCC/OCC 允许所有 Worker 全速并发读写，只在提交瞬间做读写集 + AST 契约校验，并用因果依赖图只重跑受污染的最小子集（节省 **61%~85%** 返工 Token）。

### 3. 如何在 DeepSeek Harness 中同时跑 15~20 个便宜模型？
执行 `dsh plugin add dsh-safe-swarm` 后，在 DSH 左侧栏打开 **并发蜂群** → **`⚙ 插件设置`**：将 `最大并发数` 调至 `15~20`，开启 `并发错峰间隔 (spawnStaggerMs)` 防止瞬间触发 API 限流，并在「按角色分层模型路由」中把 `builder`、`researcher`、`reviewer` 分别绑定到本机已配置的便宜模型（如 `qwen3-coder-flash`、`qwen-flash`、`deepseek-chat`），保存后立即热生效。

### 4. `dsh-safe-swarm` 支持 Qwen3-Coder-Flash、DeepSeek、Claude、GPT 等模型吗？
完全支持。`dsh-safe-swarm` 通过 DeepSeek Harness 的原生 `llm` 服务调度模型，与具体模型厂商解耦——只要你的 DSH 已配置对应 Provider（如阿里云百炼 Qwen3-Coder-Flash / Qwen-Flash / Qwen3-VL-Flash、DeepSeek V3/R1、Anthropic Claude、OpenAI GPT 或本地 Ollama），都可以直接在设置面板下拉选择并混搭路由。

### 5. 默认的「无锁 MVCC」模式和 v0.2.1 新增的「Git Worktree 物理隔离」模式该怎么选？
- **无锁 MVCC（默认）**：零 Git 分支开销、启动最快，支持非 Git 目录，适合绝大多数中小型仓库、文档调研与 15~20 并发快节奏编码。
- **Git Worktree 物理隔离**：适合超大型 Git 仓库、需要每个 Worker 独立跑编译/测试命令（如独立 `npm test` / `cargo check`）的重构场景，提交时通过串行合并队列自动合入主工作区。

### 6. 开启 `maxDepth=2`（两层组长派活）会导致无限递归或烧光 Token 吗？
不会。v0.2.1 为 `Depth=2` 委派内置了 **5 道硬编码确定性护栏**：① 委派深度硬上限 `depth <= 2`（二级子任务禁止再派活）；② 单组长子任务数量上限；③ 共享全局有界并发池，不突破 `maxConcurrency`；④ 严格继承并拆分父级 Token 与超时预算；⑤ 子任务连续失败自动上报父级与 Supervisor，彻底杜绝递归失控。

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源。机器可读摘要见 [`llms.txt`](./llms.txt)。
