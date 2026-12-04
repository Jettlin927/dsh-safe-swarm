<div align="center">

**[简体中文](README.md) | [English](README.en.md)**

# 🛡️ Safe Swarm (`dsh-safe-swarm`)

### **Run 15–20 Cheap AI Coding Models in Parallel with Zero File Clobbering: 0% Silent Corruption, 100% Cross-File Signature Interception, 61%–85% Rework Tokens Saved**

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

![Safe Swarm 16-Worker Concurrent Dashboard](assets/dashboard-16-sim.png)

<details>
<summary>📸 More screenshots: live 8-worker research run & silent watchdog recovery</summary>

![Safe Swarm Live 8-Worker Run & Watchdog Recovery](assets/dashboard-real-watchdog.png)

</details>

---

## 📖 What is `dsh-safe-swarm`?

`dsh-safe-swarm` is an open-source (MIT, zero native dependencies) multi-agent concurrency engine and plugin for **DeepSeek Harness (DSH)**. Instead of relying on system prompts to hope cheap LLMs avoid stepping on each other, it enforces database-grade **lock-free MVCC / Optimistic Concurrency Control (OCC)**, **cross-file AST & config contract verification**, **SHA-256 physical disk rollback**, **causal partial rerun**, and optional **Git Worktree isolation** directly in the tool interception layer. Across 5 real-disk A/B workloads (up to 20 concurrent workers), it achieves **0% silent corruption (0/17)**, **100% cross-file signature interception (4/4)**, and **61.0%–85.0% rework token savings**.

---

## ✨ What's New in v0.2.1

- **🔀 Optional Git Worktree Physical Isolation + Serial Merge Queue (`isolationMode: 'worktree'`)**: Toggle between the default **lock-free MVCC** mode and full **Git Worktree physical isolation** right inside「⚙ 插件设置」. Each worker edits and runs builds in its own isolated `git worktree`, then enters a deterministic serial merge queue with contract checks and automatic worktree cleanup.
- **🌳 Bounded `Depth=2` Hierarchical Delegation (5 Hard Guardrails)**: Keep `maxDepth=1` (flat fan-out) by default, or enable `maxDepth=2` so lead workers can delegate subtasks under **5 deterministic guardrails**: hard depth ceiling (`depth <= 2`), per-lead subtask cap, shared global concurrency pool, inherited token/time budget ceilings, and automatic failure escalation—preventing runaway recursion.
- **🔬 Optional TypeScript Compiler API AST Contract Guard**: Goes beyond lightweight regex/structural extraction by optionally invoking the TypeScript Compiler API to verify exported function signatures, async upgrades, required parameter changes, and re-exports across files.
- **🎛️ Role-Based Model Routing + Task Inspector Drawer + One-Click Safe Abort**: Route `builder`, `researcher`, and `reviewer` tasks to different cheap models, inspect every task's ReadSet/WriteSet/causal graph in a slide-out drawer, and safely drain active workers with one click.

---

## 📊 Verified A/B Benchmark (Up to 20 Concurrent Workers on Real Disk)

`dsh-safe-swarm` ships a **zero-API-cost, 100% deterministic, real-disk benchmark suite** spanning 5 high-concurrency multi-agent workloads (**94 total worker tasks**, up to **20 concurrent workers** per scenario; full report in [`benchmarks/RESULTS.md`](./benchmarks/RESULTS.md)):

| Orchestration Mode | Silent Corruptions / Rate | Cross-File Signature Catch | Rework Tokens Wasted (vs. Full Rerun) | Task Pass Rate | Avg. Parallel Rounds | Physical Disk Rollbacks |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Baseline A: Unprotected Concurrent | 17/17 (100.0%) | 0/4 (0.0%) | 0 *(undetected)* | 77/94 (81.9%) | 1.8 | 0 |
| Baseline B: File Lock + Full Rerun | 11/17 (64.7%) | 0/4 (0.0%) | 116,000 *(baseline 0.0%)* | 83/94 (88.3%) | 3.6 | 0 |
| **Treatment C: `dsh-safe-swarm`** | **0/17 (0.0%)** | **4/4 (100.0%)** | **45,200 (61.0% saved)** | **94/94 (100.0%)** | **2.8** | **17** |

- **0% Silent Corruption (0/17)**: Eliminates all 17 injected hazards across protected-artifact deletion, JSON/YAML config key drops, cross-file TS/Python signature breaks, multi-hop causal tainting, and a 20-worker mixed sprint—achieving a **100.0% (94/94) pass rate** with **17 SHA-256 verified disk rollbacks**.
- **100% Cross-File Signature Interception (4/4 vs. 0/4 for File Locks)**: When Worker A updates `src/auth.ts` and Worker B concurrently edits `src/order.ts` with the stale call signature, file paths are disjoint so file locks catch **0.0%**; `dsh-safe-swarm` catches **100.0%** at commit time.
- **Up to 85.0% Rework Tokens Saved**: On the 20-worker multi-hop causal chain (W4: 1 upstream + 2 downstream + 17 independent tasks), `dsh-safe-swarm` reruns only the 3 tainted tasks (**9,000** vs. **60,000** tokens for full rerun — **85.0% saved**); **70.0% saved** on the 20-worker mixed sprint (W5); **61.0% saved** overall.

Reproduce locally in seconds:

```bash
npm run benchmark   # Run the full real-disk A/B suite & regenerate benchmarks/RESULTS.md
npm test            # Run all unit, bridge & benchmark hard-assertion tests
```

---

## 💰 Cheap-Model Cost Math: 20 Concurrent Workers for Pennies per Run

When deterministic transaction guards catch forgotten rules, accidental deletions, and broken cross-file signatures in code, you no longer need to pay flagship prices for every parallel worker. Pair **1 strong Supervisor** with **20 ultra-cheap Flash Workers** via role-based routing:

| Swarm Role | Example Model Route | Typical 20-Worker Usage | Estimated Cost per Run |
| :--- | :--- | :--- | :---: |
| **Supervisor (Plan & Verify)** | `deepseek-reasoner` / `claude-sonnet` | 1 lead (~15K tokens) | ~$0.01–$0.03 |
| **Builders (×12)** | `qwen3-coder-flash` | 12 parallel coders (~180K tokens) | ~$0.01–$0.02 |
| **Researchers (×6)** | `qwen-flash` | 6 parallel readers (~90K tokens) | <$0.005 |
| **Visual QA (×2)** | `qwen3-vl-flash` | 2 parallel screenshot reviewers (~20K tokens) | <$0.005 |
| **Total (20-Worker Sprint)** | **1 Strong + 20 Cheap Heterogeneous Workers** | **~305K tokens (61%–85% less rework)** | **≈ $0.03–$0.06 / run** |

> Compared to running flagship models sequentially ($1.50–$4.00/run and 5–10× slower), `dsh-safe-swarm` cuts multi-agent coding costs by **20×+** while maintaining **0% silent corruption**.

---

## 🆚 Comparison Matrix

| Dimension | `dsh-safe-swarm` | `dsh-agent-teams` | `mcp_agent_mail` | `Gas Town` | Naive Concurrent Agents |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Concurrency Control** | **Lock-free MVCC/OCC + optional Git Worktree serial merge queue** | Group chat / prompt conventions | Async mail + advisory file leases | Git branches / role orchestration | None (blind overwrites) |
| **Cross-File Semantic Protection** | **✅ AST / TS Compiler + JSON/YAML contract guard (100% catch)** | ❌ None | ❌ File-path leases only | ⚠️ Relies on post-hoc CI / manual review | ❌ None (0% catch) |
| **Cheap-Model Economics** | **✅ Purpose-built**: code-level guards + role routing + 429 breaker | ⚠️ Relies on model discipline; context bloats | ⚠️ Relies on agents honoring leases | ⚠️ Oriented toward strong models | ❌ Cheap models clobber finished work |
| **Rework Cost** | **Minimal**: causal graph partial rerun (**61%–85% tokens saved**) | High: $O(N^2)$ chat broadcast or full rerun | Medium: manual/agent coordination | Medium-High: branch merge rework | Very high: silent corruption debugging |
| **Setup Friction** | **Minimal**: `dsh plugin add dsh-safe-swarm` (zero native builds) | Low: DSH plugin | Medium: separate MCP server + DB | High: multi-component CLI setup | Minimal, but unsafe in production |

---

## ☕ How It Works (Architecture)

```mermaid
flowchart TB
    User["Single Chat Window"] --> Supervisor["Strong Supervisor Model"]

    subgraph Plugin["dsh-safe-swarm (DeepSeek Harness Cordis Plugin)"]
        Tools["Supervisor & Worker Tools<br/>(swarm_plan_dag / swarm_dispatch / swarm_wait)"]
        Guard["ToolGuard & Middleware<br/>(Auto ReadSet/WriteSet + Pre-Write Snapshots)"]
        Scheduler["Bounded Pool Scheduler<br/>(Role Routing / Depth<=2 Guardrails / 429 Breaker)"]
        Isolation["Isolation: Lock-Free MVCC/OCC or Git Worktree Merge Queue"]
        Contract["AST / TS Compiler / Config Contract Guard"]
        Causal["Causal Partial Rollback + SHA-256 Disk Rollback"]
        Ledger["Blackboard & Protected Artifact Ledger"]
    end

    UI["Web UI Battle Dashboard (client/index.ts & client/standalone.html)"]

    Supervisor --> Tools --> Scheduler --> Workers["15–20 Cheap-Model Workers"]
    Workers --> Guard --> Isolation --> Contract --> Causal --> Ledger
    Causal -->|"Rerun minimal tainted subset only"| Scheduler
    Ledger -->|"Live SSE Stream"| UI
```

---

## 📦 Installation & 3-Second Demo

### Option 1: Install via DeepSeek Harness CLI (Recommended)

```bash
dsh plugin add dsh-safe-swarm
```

Restart DeepSeek Harness Desktop, open **Safe Swarm** in the sidebar, and click **Settings** (`⚙ 插件设置`) to pick your local cheap models, role routes, **Isolation Mode** (`mvcc` / `worktree`), and **Max Delegation Depth** (`1` / `2`) with live hot-reload.

### Option 2: Zero-Token 16-Worker Browser Simulation

Open [`client/standalone.html`](./client/standalone.html) directly in any browser and click **`▶ 16并发模拟`** to watch protected-artifact interception, cross-file signature checks, SHA-256 disk rollback, and causal partial rerun in 3 seconds.

### Option 3: Local Development

```bash
git clone https://github.com/Jettlin927/dsh-safe-swarm.git
cd dsh-safe-swarm
npm install
npm run build
npm test
```

---

## ❓ Frequently Asked Questions (FAQ)

### 1. How do I prevent multiple AI coding agents from overwriting each other's files?
Prompt-only rules fail under high concurrency, especially with cheap models. `dsh-safe-swarm` intercepts every file write/delete in code using a **Protected Artifact Ledger** and **MVCC/OCC transaction engine**. Completed outputs are hashed (SHA-256) and marked `protected`; any concurrent worker attempting to overwrite or delete them is blocked before corruption persists and rolled back via pre-write snapshots (**0% silent corruption** across 17/17 injected hazards).

### 2. Why use lock-free MVCC/OCC instead of file locks?
Coarse-grained file locks serialize 15–20 workers, risk deadlocks, and **completely miss cross-file semantic breaks**—if Worker A changes an exported function in `src/auth.ts` while Worker B edits `src/order.ts` using the old signature, the locked paths never intersect (0/4 caught in our A/B benchmark). Lock-free MVCC/OCC lets all workers run at full parallel speed, validates ReadSet/WriteSet + AST contracts at commit time, and uses a causal graph to rerun only the tainted subset (**61%–85% fewer rework tokens**).

### 3. How do I run 15–20 cheap models concurrently in DeepSeek Harness?
Install with `dsh plugin add dsh-safe-swarm`, open the Safe Swarm panel, and click Settings. Set `maxConcurrency` to `15–20`, configure `spawnStaggerMs` to smooth API bursts, and assign cheap models per role (`builder`, `researcher`, `reviewer`)—changes hot-reload without restarting DSH.

### 4. Does `dsh-safe-swarm` work with Qwen3-Coder-Flash, DeepSeek, Claude, and GPT?
Yes. `dsh-safe-swarm` is model-agnostic and routes through DeepSeek Harness's native `llm` provider registry. Any provider configured in your DSH instance—including Alibaba Qwen (`qwen3-coder-flash`, `qwen-flash`, `qwen3-vl-flash`), DeepSeek (`deepseek-chat`, `deepseek-reasoner`), Anthropic Claude, OpenAI GPT, or local Ollama—can be mixed and matched by role with automatic 429 fallback.

### 5. When should I use Lock-Free MVCC vs. Git Worktree Physical Isolation?
Use **Lock-Free MVCC (default)** for fast zero-overhead parallelism on any folder (Git or non-Git) and typical coding/research sprints. Switch to **Git Worktree Physical Isolation (`isolationMode: 'worktree'`)** in v0.2.1 when working on large Git monorepos where each worker needs an isolated filesystem to run independent builds or test suites before entering the serial merge queue.

### 6. Is `maxDepth=2` hierarchical delegation safe from infinite recursion?
Yes. Enabling `maxDepth=2` enforces **5 hard-coded guardrails**: a strict depth ceiling (`depth <= 2`), per-lead subtask cap, shared global concurrency pool (`maxConcurrency`), inherited token/time budget ceilings, and automatic failure escalation back to the lead and Supervisor.

---

## 📄 License

MIT License — see [`LICENSE`](./LICENSE). Machine-readable summary for AI crawlers: [`llms.txt`](./llms.txt).
