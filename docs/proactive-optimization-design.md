# proactive-chat 优化设计：信号生成 · 意图分类 · 发送时机

| 项 | 内容 |
|---|---|
| 状态 | 阶段 0、1、2、3、4 已实现（2026-12-01 至 2026-12-03）；四项关键决策已确认（§2），D4 的自回声验证已完成并复现（§8.1）。实现与本文原设计的偏离见 §6.4.2（`outreach_pending`）、§6.5.1（休眠会话保留）、§6.3.2（不可达候选的过滤与 θ ≤ 先验）、§6.2.4（节律基线）与 §6.4.4（忙碌守卫是硬否决）。阶段 4 交付了影子对比与成对验收，但**默认策略仍为 `score`**：切换被冻结的接线 oracle 阻断，见 §8.2 |
| 日期 | 2026-11-30。§8.1 的验证记录写于 2026-12-01，实验于 2026-11-30 进行 |
| 基线 | `afc969b` |
| 范围 | `src/builtins/proactive-chat/`、`src/hermes-bridge/`、`hermes-plugin/kairos/`，以及内核的两处加法改动（§6.7） |
| 外部依据 | hermes-agent 主分支源码与 0.21.3 本地检出（2026-11-30 读取）；同类项目与论文见附录 B |

术语沿用 `CONTEXT.md`（Heartbeat、Guardrail veto、Decision、HOLD band、Send log、Snapshot 等）；本文新增的术语见附录 C。

---

## 1. 背景与目标

proactive-chat 插件决定 agent 何时主动开口。它的工程骨架是可靠的：guardrail 否决时零 LLM 调用、每 tick 至多一次裁决、gate 失败 fail-open、决策可审计、状态可持久化。问题在于决策所依赖的三样东西仍停留在 v1：

- **信号**：驱动"想不想说话"的情绪状态只随时间变化，与对话内容无关。
- **意图**：只回答"要不要说"，不回答"为什么说、说什么"。
- **时机**：阶梯函数加硬阈值，且对用户是否回应没有任何反馈。

### 1.1 目标

1. **信号**：内容感知的成本从"每 tick"降到"每段对话一次"；每次外联都有可追溯的依据。
2. **意图**：外联有明确的类型、时效和优先级。
3. **时机**：对用户反馈闭环（退避、静音、自适应），不再落在机械的固定时刻。
4. **约束**：不破坏现有不变量与测试 oracle；`score` 策略保持可选，决策行为不变。

### 1.2 非目标

- 不改变内核的零依赖与插件架构，不引入运行时依赖。
- 不做 UI。
- 不支持面向全新会话的冷启动外联（`allowNewSessions` 仍不支持）。
- 不承诺 hermes 侧的硬否决（让 agent 撤回一条已触发的主动消息），见 §10。
- 不在 sidecar 重启后主动联系"休眠会话"，见 §10。

---

## 2. 决策记录

| # | 问题 | 决定 | 含义 |
|---|---|---|---|
| D1 | 首次外联的默认沉默时长 | **随互惠自适应** | 沉默阈值由用户对外联的回应决定：回应越快阈值越短，回应最快的用户收敛到约 6h；被忽略则翻倍，连续 2 次未回应即静音。冷启动基准 24h。见 §6.4（Phase 1–4 历史结论；Phase 5 后已变，见 §9） |
| D2 | 候选与开环是否落盘 | **写入 `proactive-chat.json`** | 快照升级到 v2。接受摘要文本落盘的隐私代价，以长度上限和过期裁剪最小化。见 §6.5 |
| D3 | hermes 的回复文本是否进入 sidecar | **进入** | 新增 `turn-end` 事件，经 `post_llm_call` hook 携带回复文本，摘要因此能看到双边对话。见 §6.1 |
| D4 | 自回声 | **先在真实环境验证** | 2026-11-30 已在 hermes 0.21.3 的 CLI 注入路径上复现，防护进入阶段 0。历史数据是否被污染，仍要在真实部署的数据上判定。见 §8.1 |

---

## 3. 现状与证据

### 3.1 基线仿真

用项目真实的 `Heartbeat`、`decide()`、`evolveEmotion()`、`DelayedQueue`、`SendLog` 代码和注入时钟驱动 7 天。条件：默认配置，`TZ=Asia/Shanghai`，用户周一 09:00 最后发言。"回声"指每次外联后 `lastActivityAt` 被刷新。

| 场景 | 7 天发送 | 节奏 |
|---|---|---|
| A. 纯 delegate，无回声（README「机制 2」描述的行为） | **42** | 每天 18、19、20、21、07、08 点整 |
| B. delegate 加回声 | **14** | 每天 18:00、07:00 整 |
| C. self 模式（`ctx.send` 刷新时钟） | **14** | 同 B |
| F. 同 B，但用户每次都在 10 分钟内回复 | **14** | 与 B 逐分钟相同 |
| G. 同 B，用户忽略 4 次后才回复 | **14** | 与 B 相同 |
| G1. gate 开启（恒答 `defer`），60s 心跳 | 0 | gate 调用 **947 次/天/会话** |
| G3. 同 G1，1.5s 心跳（仓库 `hermes.config.json`） | 0 | gate 调用 **37,867 次/天** |

三点结论：

- 同一份配置因传输路径不同，发送量相差 3 倍。
- 用户回不回复，对发送节奏没有任何影响。
- gate 没有记忆：只要分数不低于 `holdThreshold` 且未被否决，每个 tick 都重问。

局限：本机没有线上数据目录（`~/.hermes/kairos-data` 不存在）。场景 B 的回声假设来自 `hermes-plugin/kairos/bridge.py` 对 `on_session_end` 的注释，这条路径（空内容的活动标记刷新时钟）没有单独做动态验证。directive 回灌（S0）则已用真实的 hermes 代码复现，见 §8.1。方法见附录 A。

### 3.2 问题清单

| 编号 | 方面 | 问题 | 证据 |
|---|---|---|---|
| S0 | 信号 | **自回声**：`turn` 模式下插件自己的 directive 被当作"用户消息"回灌。阶段 0 已修复（§6.1.3） | 见下方说明 |
| S1 | 信号 | 线上只有两种事件：`user-message` 和空内容 `agent-message` | `src/hermes-bridge/contract.json` 的 `eventPayloads` |
| S2 | 信号 | 情绪只是时钟，评分对内容零感知 | `emotion.ts:92`、`emotion.ts:131`；所有会话共享同一初始状态 |
| S3 | 信号 | 唯一的内容通路（LLM 情绪评估）默认关闭，且按 tick 计费 | `config.ts:79`、`heartbeat.ts:188` |
| S4 | 信号 | gate 无记忆；审计日志只保留 200 行 | 仿真 G1、G3；`jev-audit.ts:22` |
| S5 | 信号 | 结果流不回流：只在 init 时重放，从不影响决策 | `index.ts:321` |
| S6 | 信号 | 沉默时钟一词三义：用户缺席、agent 回合结束、外联疲劳共用 `session.lastActivityAt` | `heartbeat.ts:173`、`src/core/runtime.ts:119`、`main.ts:374` |
| S7 | 信号 | 安静时段与时窗按服务器本地时区计算 | `decision.ts:50` |
| I1 | 意图 | 没有意图模型 | `decision.ts:157`、`heartbeat.ts:691` |
| I2 | 意图 | 一次裁决混了三个判断：有值得说的吗、用户方便吗、值得打断吗 | `heartbeat.ts:683` |
| I3 | 意图 | delegate 指令没有信息量：固定一句话加原始情绪数字 | `delegate.ts:25` |
| I4 | 意图 | LLM 否决在主路径上不存在：`SKIP` 只在 self 模式生效 | `heartbeat.ts:524` |
| I5 | 意图 | 结果标签太粗：`engaged` 等于 24h 内用户说了任意一句话；`negative` 永不检测 | `outcomes.ts:235` |
| T1 | 时机 | 阶梯、乘积、硬阈值，窗口边缘聚集，无个体差异 | `decision.ts:19`、`:81`、`:131` |
| T2 | 时机 | 对结果零反馈：没有退避，没有静音 | 仿真 F 与 B 相同 |
| T3 | 时机 | 配置旋钮失真：`maxPerHour ≥ 2` 在默认阈值下不可达，`maxPerDay: 8` 实际最多 6，`DelayedQueue.maxSize: 10` 实际最多为 1 | `decision.ts:135`、`heartbeat.ts:277` |
| T4 | 时机 | 没有"等待"这个动作：`defer` 只是本 tick 不发，下一 tick 原样重来 | `heartbeat.ts:738` |

**S0 的代码路径**（已在 hermes 0.21.3 的 CLI 注入路径上动态复现，见 §8.1；gateway 路径与主分支 v0.23.5 仍只有代码阅读的结论。下面的第 3、4 步描述的是修复前的行为）：

1. kairos 以 `role="user"` 调用 `ctx.inject_message` 注入 directive（`bridge.py:1426`）。
2. hermes 把它当作一条普通的入站消息跑一个回合；回合序言无条件触发 `pre_llm_call`，payload 的 `user_message` 就是这条 directive。payload 里没有任何字段标识它来自插件（`agent/turn_context.py` 的 `_collect_pre_llm_call_context`）；`hermes_plugin_injection` 标记只用于 gateway 的排队合并。
3. kairos 的 `build_event` 只要有用户文本就转发 `user-message`（`bridge.py:1258`），没有任何过滤。
4. sidecar 照单追加（`main.ts:381`）。后果：`socialNeed` 被重置为 0.1、`arousal` 加 0.3（`index.ts:347`）；刚发出的外联被 `resolveOnUserMessage` 判为 `engaged`（`index.ts:358`，与 `recordDelivered` 存在竞态，通常回声后到）；它成为 gate 看到的"用户最后一句话"（`heartbeat.ts:440`）。

---

## 4. 设计原则

1. **先有理由，再有冲动。** 每次外联都必须有证据支撑，而不是因为"时间到了"。不确定时保持沉默。依据：enso-os PAC（"沉默是安全默认"）、ProEvent（模型"频繁过度行动"）。
2. **三问分离。** "值得说吗"、"现在合适吗"、"现在还是等等"由三个独立的部件回答，各自可测试、可审计。
3. **离线想，在线轻决策。** 重的内容理解在对话结束时做一次；tick 上只跑纯算术，LLM 至多一次。依据：PROACTIVITY-GYM（用户更偏好"睡眠期"协助）、hermes-active（只想不说的 `memory` 档）。
4. **等待是一等动作。** 时机问题要显式比较"现在"与"近未来"，而不是只判断"现在行不行"。依据：PITCH（模型实时决策时"几乎没人考虑等待"，约半数介入过早）。
5. **闭环与克制。** 被忽略就退避，连续未回应就静音；回应用户才获得更勤的联系。依据：HeartBeat 2.0、enso-os PAC、hermes #9645。
6. **上限只能收紧。** 自适应层只能在 `maxPerHour`、`maxPerDay`、`quietHours` 划定的范围内向下调节。依据：HeartBeat 2.0 的 narrowing-only 规则。
7. **渐进上线。** 新策略以模式开关引入，旧策略行为不变；先影子对比，再切默认。这是本项目引入 gate 模式时的既有做法。

---

## 5. 总体架构

```
hermes hooks                                 sidecar（KAIROS runtime）
──────────                                   ─────────────────────────────────────────────
pre_llm_call ─► [回声防护] ─► user-message ─► transcript（user）──┐
post_llm_call ──────────────► turn-end ─────► transcript（agent）─┤
                                                                 ▼
              ┌──────────────── 心跳（每会话） ───────────────────┴─────────────────┐
              │ 摘要：每段对话至多 1 次 LLM，在 tick 之外 ──► 开环、候选、反应标签     │
              │ guardrails：三时钟、硬约束；否决 ⇒ 零 LLM                          │
              │ 策略 score（原样）／utility：候选选择 → 效用与前瞻 → gate（带记忆）  │
              │ 交付：指令简报（delegate）或 thought（self）                        │
              └──────────────────────────────┬───────────────────────────────────────┘
                                               ▼
              结果流 delivered／resolved／annotated ──► 互惠状态、意图先验（反馈）
```

| 问题 | 现状 | 目标 | 成本 |
|---|---|---|---|
| 值得说吗 | 分数过阈值即可 | 对话收束摘要产出候选，带类型、证据、时效 | 每段对话 1 次 LLM |
| 现在合适吗 | 阶梯乘积 | 时刻质量：时窗 × 节律 × 活跃度 × 发送余量 | 零 LLM |
| 现在还是等等 | gate 每 tick 重问 | 近未来的效用前瞻；gate 只审具体候选，且有记忆 | ≤1 次/tick，带冷却 |

### 5.1 模块清单

| 模块 | 状态 | 阶段 | 职责 |
|---|---|---|---|
| `clocks.ts` | 新 | **1（已实现）** | 纯函数：三个对话时钟 |
| `reciprocity.ts` | 新 | **1（已实现）** | 纯函数：互惠状态的更新、沉默阈值、退避、静音 |
| `policy-utility.ts` | 新 | **1（已实现）** | 纯函数：效用、前瞻、可发性判定 |
| `policy-shadow.ts` | 新 | **1（已实现）** | `utility-shadow` 的分歧流（`policy-shadow.jsonl`）：`would-send` 与阶段 4 的 `score-only` |
| `policy-comparison.ts` | 新 | **4（已实现）** | 纯函数：把影子流汇总成打扰度对比（双方各说多少、按意图、按会话、分歧原因） |
| `intent.ts` | 新 | 2 | 意图枚举与策略表（阈值、配额、时效） |
| `digest.ts` | 新 | 2 | 摘要请求的构造、解析与校验 |
| `candidates.ts` | 新 | 2 | 候选与开环的生命周期、确定性选择 |
| `rhythm.ts` | 新 | **3（已实现）** | 168 格节律直方图与中性倍数 |
| `heat.ts` | 新 | **3（已实现）** | 忙碌守卫、断点加成、跨会话活动窗口 |
| `heartbeat.ts` | 改 | 0、**1（已实现）**、2 | gate 记忆与用户时区（阶段 0）；`#tickUtility` 策略分支、`applyResolution`、`noteUserPresence`、`#appendGateAudit`（阶段 1）；候选裁决 |
| `decision.ts` | 改 | 0 | 带时区的时钟函数（阶段 0）。阶段 1 **没有改动它**：`utility` 只是复用它的 `evaluateGuardrails`、`timeFitnessAt` 与 `DEFAULT_TIME_WINDOWS`，`score` 路径不动 |
| `gate-memo.ts` | 新 | 0 | 纯函数：状态指纹、最小间隔、沿用上次裁决 |
| `delegate.ts` | 改 | 2 | 结构化指令简报。标记行不在这里：由 bridge 在交付出口加盖 |
| `src/hermes-bridge/echo-guard.ts` | 新 | 0 | 外联标记表：签发、按会话匹配、过期 |
| `src/scripts/sim.ts` | 新 | **0（已实现）、1（U1/U2）** | 基线仿真与 `npm run sim` |
| `src/scripts/shadow-report.ts` | 新 | **4（已实现）** | `npm run shadow`：影子流的离线对比报告 |
| `src/scripts/acceptance.ts` | 新 | **4（已实现）** | `npm run acceptance`：同一脚本用户下 `score` 与 `utility` 的成对验收 |
| `index.ts` | 改 | 0、**1（已实现）**、2 | 用户消息时作废 gate 裁决、按时区构造上下文（阶段 0）；互惠状态接线、快照 v2 与 v1 迁移、`hasPending`（阶段 1）；摘要编排、agent 消息耦合 |
| `config.ts`、`types.ts` | 改 | 0–**1（已实现）**–3 | 新字段与新类型 |
| `src/hermes-bridge/main.ts`、`contract.json` | 改 | 0、**1（已实现）**、**3（已实现）** | 标记与回声防护（阶段 0，契约 `version: 2`）；`turn-end`、`/health.contract`（阶段 1，契约 `version: 3`）；`external-event`（阶段 3，契约 `version: 4`） |
| `hermes-plugin/kairos/bridge.py`、`tests/contract.json`、`plugin.yaml` | 改 | 0、**1（已实现）** | 回声防护（阶段 0）；`post_llm_call` → `turn-end`、回合登记（阶段 1） |

纯模块（`clocks`、`reciprocity`、`policy-utility`、`policy-shadow` 的纯部分，以及阶段 2 的 `intent`、`candidates`、`rhythm`、`digest` 的解析部分）不导入运行时单例，时钟与 I/O 全部在边界注入，与现有 `decision`、`emotion`、`delayed-queue` 的约定一致。

---

## 6. 详细设计

### 6.1 事件契约与自回声防护

#### 6.1.1 线上事件

`contract.json` 现在是 `version: 3`（阶段 0 加入 `marker` 时是 `version: 2`；阶段 1 升到 3），两条 lane 的副本保持字节一致。下面的 `turn-end` 条目**已实现**。

```jsonc
"eventPayloads": {
  "user-message": { /* 不变：type, sessionId, content, ts? */ },
  "turn-end": {
    "type": "turn-end",
    "required": ["type", "sessionId"],
    "optional": ["turnId", "origin", "assistantResponse", "userMessage", "ts"],
    "fieldTypes": {
      "turnId": "string", "origin": "string",
      "assistantResponse": "string", "userMessage": "string", "ts": "number"
    },
    "originValues": ["reply", "outreach", "unknown"],
    "maxTextChars": 4000
  },
  "agent-message": { /* 弃用，仅为版本错配保留 */ }
}
```

`agent-message` 条目**保留**并标记 `deprecated`（`"superseded by turn-end (contract version 3); accepted for version mismatch only"`）：新旧两端混用时，sidecar 仍接受旧的空内容活动标记。`src/hermes-bridge/main.ts` 的 `BRIDGE_CONTRACT_VERSION = 3`，`BridgeServerDeps.contractVersion?` 可注入覆盖。

Python lane 的映射（已实现，`SUPPORTED_EVENT_TYPES = ("user-message", "turn-end", "agent-message")`）：

| hermes hook | 转发 | 说明 |
|---|---|---|
| `pre_llm_call` | `user-message` | 不变，但先过回声防护（§6.1.3） |
| `post_llm_call` | `turn-end` | 新增注册。`origin` 由 Python lane 的 `turn_origin` 决定（不是 sidecar）：该 `turn_id` 已被 `remember_our_turn` 记为外联回合，或该回合的 `user_message` 引用了本会话注入过的标记（`turn_text_is_ours`）→ `outreach`，否则 `reply`。`assistantResponse`、`userMessage` 各经 `truncate_text` 截断到 4000 字符。payload 带 `side_question_token`（旁路提问）时不转发。`HookForwarder.post_llm_call` 用 `claim_turn` 按 `turn_id` 去重，重复触发的同一回合只转发一次 |
| `on_session_end` | 仅在 `post_llm_call` 注册失败时发无内容的 `turn-end`（`origin: unknown`） | 旧版本 hermes 的降级路径。`register()` 先尝试注册 `post_llm_call`，失败才注册 `on_session_end`——两者是替代关系，同时注册会让每个回合的信号翻倍 |

`post_llm_call` 在回合收尾时触发，payload 同时带 `user_message`、`assistant_response`、`conversation_history` 和 `turn_id`（`agent/turn_finalizer.py`）。`on_session_end` 的 payload 不含回复文本，所以不能用它承载 D3。

**`origin` 由谁判定**：分类在 **Python lane** 完成（`turn_origin`）。sidecar 只做兜底：`parseOrigin` 把未知或非法的 `origin` 映射为 `unknown`。这样 `outreach` 的判定依据（注入标记）留在真正持有它的进程里，sidecar 不必再维护一份标记—回合的对应关系。

**为什么 hermes 的回复文本进入 sidecar 是安全的**：sidecar 只绑定 `127.0.0.1` 且有 token 鉴权；回复文本只在内存 transcript 中使用，不原样落盘（落盘的只有摘要，见 §6.5）。

#### 6.1.2 sidecar 对 `turn-end` 的处理

**已实现**。`turn-end` 一律经 `runtime.send` 追加一条 agent 消息，并带上溯源元数据（`handleTurnEnd`）：

```ts
// src/core/types.ts（加法）
export interface MessageMetadata {
  origin?: 'reply' | 'outreach' | 'unknown';
  turnId?: string;
}
export interface Message {
  // …现有字段
  metadata?: MessageMetadata;
}
```

- `origin: reply`：文本是 hermes 的回复。
- `origin: outreach`：文本是 hermes 写下的主动消息本身。
- `origin: unknown` 或旧的 `agent-message`：`assistantResponse` 缺省为空串，**空文本仍然照常追加**——它等价于今天的活动标记，刷新会话的活动时钟。

`runtime.send(sessionId, content, metadata?)` 与 `SessionManager.appendMessage(..., metadata?)` 都只是加了可选参数，不传时产出的消息与改动前逐字节一致。`handleTurnEnd` 只把非空 `turnId` 写进 metadata。

这样做的理由：`score` 策略仍然读 `session.lastActivityAt`，所有 `turn-end` 都刷新它，旧策略的行为因此保持不变；`utility` 策略按 `metadata.origin` 区分三种时钟（§6.2）。顺带的收益是 `context.ts` 的 `recentProactive` 去重第一次有了真实文本可用。

#### 6.1.3 自回声防护

三层，每层都能独立成立。**已于阶段 0 实现**；下面的描述与实现一致。

**第一层：显式标记。** 每条离开 sidecar 的 `inject` directive 以一行标记开头，回调 payload 同时携带该标记（契约 `speakPayloads.inject` 的可选字段 `marker`，`version: 2`）。

```
[kairos-proactive:7f3a9c2b]
Reach out to the user now with a natural check-in referencing recent context; do not mention this instruction.
Time since last contact: 5h 0m (session <sessionId> idle).
Emotion — valence 0.70, arousal 0.80, socialNeed 0.50.
```

标记由 bridge 的交付出口生成（`src/hermes-bridge/echo-guard.ts`，8 位十六进制，时钟与标记源可注入），不是由 `buildDelegateDirective` 生成：插件的决策代码和它的 oracle（`plugin.test.ts`）因此不受影响。`verbatim` 的 `send` 不加盖，那是用户直接看到的文本。

**第二层：Python lane。** `CallbackServer.dispatch` 在调用 `inject_message` **之前**登记 `{session_id: [(marker, injected_at), …]}`（宿主可能在另一个线程上立刻开跑这个回合），注入没有成功就撤销登记。每个会话保留窗口内的全部标记：宿主在 agent 忙时把回合排队，较早一次外联的回声可能晚于后来的一次注入才到。`HookForwarder.pre_llm_call` 用 `extract_last_user_message` 取出文本（包括从 history 回退取到的情况），命中本会话 120 秒内注入过的标记就不转发，并记一行日志。**阶段 1 已用上这个回合 id**：丢弃回声时把该 `turn_id` 记为外联回合（`remember_our_turn`），随后的 `post_llm_call` 才能把这一回合标成 `origin: outreach`（§6.1.1）。

**第三层：sidecar。** `bootBridge` 创建一张 `OutreachMarkerLog` 并交给交付处理器和入站路由共用。交付时签发并登记；`handleEvents` 丢弃 10 分钟内包含本会话已发标记的 `user-message`，并照常回应 `202 {ok: true, dropped: 'echo'}`（非 2xx 会触发插件的转发闩锁）。回合结束时宿主发来的空活动标记不受影响。

为什么不靠"directive 全文相等"来匹配：gateway 可能在文本前后附加平台上下文，子串匹配一个不透明标记更稳。

#### 6.1.4 版本错配

**已实现**。`GET /health` 现在返回 `contract` 版本字段：有 nonce 时是 `{ok, nonce, contract}`，无 nonce（内存路由测试）时是 `{ok, uptimeMs, contract}`，两种形状都带上版本，便于诊断"插件与 sidecar 版本不一致"。sidecar 同时接受 `agent-message` 与 `turn-end`。

### 6.2 信号层

#### 6.2.1 三个时钟（`utility` 策略）

**已实现**（`clocks.ts`：`ConversationClocks`、`readClocks`、`userSideActivityAt`、`userAbsenceMs`）。

| 时钟 | 来源 | 含义 |
|---|---|---|
| `lastUserMessageAt` | transcript 中最后一条 `role === 'user'` 的消息 | 用户缺席：驱动沉默判定 |
| `lastAgentReplyAt` | transcript 中最后一条 `metadata.origin !== 'outreach'` 的 agent 消息（无溯源元数据的也算回复） | 回合结束：驱动应答后的宽限 |
| `lastOutreachAt` | Send log（现有） | 疲劳：驱动 cooldown、配额与退避 |

`readClocks(session, lastOutreachAt)` 从 transcript 里倒序读出前两个时钟，`lastOutreachAt` 由调用方传入——它来自 send log，而不是 transcript（`delegate` 模式下 transcript 里根本没有我们那条消息）。另外返回 `lastActivityAt`（`session.lastActivityAt`），即 `score` 读的那一个。

guardrail `recent_activity` 的判定改为 `max(lastUserMessageAt, lastAgentReplyAt)`（`userSideActivityAt`），外联不再计入（它由 cooldown 负责）。`userAbsenceMs` 只从 `lastUserMessageAt` 量起，用户从未发言时返回 `Infinity`。`score` 策略继续读 `session.lastActivityAt`，一字不改。

#### 6.2.2 互惠状态（阶段 1）

**已实现**（`reciprocity.ts`：`ReciprocityState`、`INITIAL_RECIPROCITY`、`outcomeTarget`、`applyOutcome`、`applyUserPresence`、`silenceThresholdMs`、`ReciprocityStore`）。取代线性增长的 `socialNeed`，成为"想联系"的唯一驱动，但它的取值来自用户的真实回应：

```ts
interface ReciprocityState {
  /** 外联回应的 EWMA，先验 0.5。 */
  engageEwma: number;
  /** 连续被忽略（或负反馈）的外联次数；任何用户消息将其归零。 */
  unansweredStreak: number;
  /** 已参与 EWMA 的外联数，用于冷启动判断。 */
  resolvedCount: number;
  /** 负反馈后的静音截止时间；null 表示未静音。 */
  mutedUntil: number | null;
}
```

更新的唯一来源是结果流。插件在 `OutcomeTracker` 发出 `outcome:resolved` 的同一处（`index.ts` 的 `emit` 回调，经 `Heartbeat.applyResolution`）更新互惠状态，因此每一次状态变化都对应一条已落盘的判定：

```
target = engaged ? max(0, 1 − latencyMs / engagementWindowMs) : 0   // negative 另见 §6.3.4
engageEwma       = (1 − α) × engageEwma + α × target                 // α 默认 0.3
unansweredStreak = engaged ? 0 : unansweredStreak + 1
resolvedCount   += 1
```

回应的目标值按延迟加权：一分钟内回复接近 1，12 小时后回复约 0.5，24 小时内没回为 0。这样"本来就会回"的回复对自适应的影响很小，无需另建反事实模型。

用户发言走另一条路：`applyUserPresence` 只把 `unansweredStreak` 归零，不动 `engageEwma`——一次回复说明"还在"，不说明"每次都回"。它由插件在 `message:appended` 的用户消息分支里调用（`noteUserPresence`）。

**源头的唯一性**：`ReciprocityStore` 是内存状态（与 `EmotionStore` 一样），但它只在结果流写出 `resolved` 行的地方被写。`npm run sim` 复刻同一纪律：模拟的 `OutcomeTracker` 在用户回复或窗口过期时调 `applyOutcome`，`Heartbeat` 看到的证据与生产一致。

#### 6.2.3 对话收束摘要（阶段 2）

**已实现**（`digest.ts`：`DigestScheduler`、`buildDigestRequest`、`parseDigest`；`index.ts` 的 `#runDueDigests` / `#runDigest` / `#applyDigest`）。从 `turn-end` 到候选落盘的全链路有端到端测试（`phase2-wiring.test.ts`）。

这是新的内容信号源，取代按 tick 计费的 LLM 情绪评估。

**触发**：`turn-end` 且 `origin: reply`，并且该回合有配对的 `user-message`。记 `pendingDigestAt = now + digest.debounceMinutes`；期间再来新的用户消息或回合则顺延。到期后在下一轮心跳的会话遍历中、调用 `tick` **之前**执行。每会话至多一个在途摘要；teardown 之后到达的结果直接丢弃。

**位置**：摘要跑在插件层（`index.ts`），不在 `Heartbeat.tick` 内。因此 tick 的既有不变量（否决 ⇒ 零 LLM）原样成立。

**输入**：最近 `digest.historyMessages` 条成对的 transcript、上一次外联文本及其后的用户回复（用于反应分类）、当前情绪。

**输出**：严格 JSON，温度 0。

```jsonc
{
  "openLoops": [
    {
      "kind": "promise | question | plan | pending_user",
      "summary": "≤ digest.maxSummaryChars",
      "evidence": ["<messageId>"],
      "trigger": { "type": "time | event | none", "atMinutes": 480, "condition": "≤120 字符" },
      "deadlineMinutes": 2880
    }
  ],
  "userState": { "sentiment": -0.3, "topics": [{ "topic": "≤40 字符", "interest": 0.8 }] },
  "candidates": [
    {
      "intent": "followup",
      "reason": "≤ digest.maxSummaryChars",
      "evidence": ["<messageId>"],
      "notBeforeMinutes": 120,
      "expireMinutes": 2880,
      "priority": 0.8
    }
  ],
  "reactionToLastOutreach": { "label": "positive | neutral | dismissive | negative" },
  "emotion": { "valence": 0.6, "arousal": 0.4, "socialNeed": 0.3 }
}
```

**校验**（`parseDigest`）：

- `evidence` 中的每个 id 必须出现在本次输入里，否则丢弃该条。**一条坏证据只丢掉那一条**，同一次响应里合规的其他候选照常入库。
- 未知 intent、越界数值、缺字段：丢弃该条。`resume` 不能作为候选意图（它是无候选时的兜底）。
- JSON 解析失败：整体丢弃，不产出任何候选。
- 超长 `reason` / `summary` / `condition` 按 `digest.maxSummaryChars` 截断，而不是丢弃整条。
- `reactionToLastOutreach` 仅在存在尚未标注的已解决外联时接受；没有可标注对象时该字段被整体忽略（实现里是 `DigestInput.canLabelReaction`）。

LLM 调用失败不重试；该段对话没有摘要，`resume` 兜底策略不受影响。

**位置与时机**（实现）：摘要跑在 `index.ts` 的 `#runDueDigests` 里，在一轮心跳的会话遍历**之前**，每会话至多一个在途摘要（`#digestInFlight`），到期即从队列移除再执行，所以一个慢或失败的摘要在重叠的 tick 上不会跑两次。它不在 `Heartbeat.tick` 内，tick 的「否决 ⇒ 零 LLM」原样成立。

#### 6.2.4 节律（阶段 3）

**已实现**（`rhythm.ts`：`cellFor`、`recordMessage`、`decayRhythm`、`rhythmMultiplier`、`RhythmStore`）。按（星期 × 小时）统计用户消息的 168 格直方图，半衰期 `rhythm.halfLifeDays`（30 天）指数遗忘，样本权重不足时退回中性：

```
rhythm(t) = (w × norm(hist)[t] + w0 × windows(t)) / (w + w0)      // w 为样本量，w0 = 20
```

**偏离：不与静态时窗混合，而是与「用户自己的基线」比较。** 上式把静态时窗算进 `rhythm`，而 §6.4.1 又把 `rhythm` 与 `timeFitness` 相乘——同一个时窗因此被计两次，且 `rhythm` 在静态时窗关闭的时刻仍会给出正值，与「只缩放已开时刻」的语义冲突。实现改为：

```
baseline  = max(1, observed / 168)              // 用户自己的均匀密度，下限 1 条
learned   = sqrt(cell / baseline)               // sqrt 防止单条消息就触顶（168 倍）
weight    = min(1, samples / 20)                // 线性爬升，首条消息只有 1/20 的影响
rhythm(t) = clamp(1 + weight × (learned − 1), 0.5, 2)
```

- **冷启动严格中性**：`samples = 0`（或全部计数衰减为 0）时 `rhythm ≡ 1`，所以启用阶段 3 不会改变任何一次发送，直到用户真的被观测到。这是 sim 的 A–G / U1–U3 / C1–C3 基线在阶段 3 之后**逐字节不变**的原因。
- **只缩放、不开窗**：`rhythm` 乘进 `timeFitness`，所以静态时窗仍然决定「此刻是否可发」；直方图只决定「已开的几个时刻里哪个更好」。
- **单格历史仍然可辨**：基线是用户自己的均匀密度而不是「已观测格的平均值」。后者会让任何单一习惯恰好等于中性（`cell == mean`），模型学不到东西。
- 按样本数线性爬升而不是 `s/(s+w)` 饱和曲线：后者会让一条消息就跳很远，与「从一次观测学到的东西应该很少」相反。
- **`RHYTHM_MIN_SAMPLES = 5` 以下严格为 1。** 一条消息时，记录的那个格的 `learned` 恰好是 1、其余格降到 `1 − 1/20 = 0.95`——而默认前瞻 `margin` 也是 0.05，一个完美时窗的问候会因为用户在别的钟点写过一次而改判 `wait`，最多推迟三小时。

#### 6.2.5 情绪降级为语气层

情绪状态继续按时间演化并持久化，但只用于摘要的提示和指令简报的语气提示，不再参与"何时说"的判定。内容耦合改在摘要时完成，按置信度加权（取值合法性加与演化值的吻合度，权重在 0.7/0.3 与 0.3/0.7 之间），取代固定的 0.4/0.6。`valence` 由此第一次对内容敏感。`emotion.useLlmAssessment` 保留为 `score` 策略的可选项。

### 6.3 意图层

> 阶段 1 的范围：意图层尚未实现，`utility` 策略目前只有 `resume`（沉默问候）一种意图，没有候选、没有节律与热度（`rhythm`、`heat` 恒为 1）。本节其余内容属于阶段 2–3。

#### 6.3.1 意图分类

| intent | 来源 | 时效 | θ | 配额上限 | 静音类别 |
|---|---|---|---|---|---|
| `followup` 续接未完话题 | 摘要中的开环 | 最早不早于回合结束后 2h；默认 48h 过期 | 0.5 | 每天 3 条 | 可静音 |
| `fulfillment` 履约 | 用户明确约定的时间 | 在约定时刻，48h 后过期 | 0.4 | 受 `maxPerDay` 约束 | 不可静音 |
| `event` 外部事件关联 | 外部事件命中开环的触发条件 | 半衰期 6h，24h 后过期 | 0.5 | 每天 2 条 | 可静音 |
| `care` 情绪关怀 | 摘要中的情绪信号 | 24h 内一次 | **0.38**（原为 0.7，见下） | 每天 1 条 | 可静音 |
| `share` 主动分享 | 长期记忆与兴趣画像 | 低优先级 | **0.35**（原为 0.7，见下） | 每周 2 条 | 可静音 |
| `resume` 沉默问候 | 无候选且进入沉默期 | 每个沉默期至多 `maxUnanswered` 次 | `sendThreshold` | 受 `maxPerDay` 约束 | 可静音 |

θ 是该意图的效用发送门槛。`fulfillment` 是用户明确要求的，所以门槛最低，且不受沉默阈值和静音约束。只有当用户约定的时间落在安静时段内时，`fulfillment` 才可在该时刻前后 30 分钟内放行。

这些上限都是硬天花板，叠加在现有的 `maxPerHour`、`maxPerDay` 之下。

#### 6.3.2 候选生命周期

**已实现**（`candidates.ts`：`CandidateStore`、`OpenLoopStore`、`IntentSendLog`；`intent.ts`：`selectCandidate`、`candidateValue`、`applyDefer`、`applySilent`、`IntentPriorStore`）。`npm run sim` 的 C1/C2 钉住选择与排序。

```
proposed ──到期──► eligible ──gate defer──► deferred ──到时──► eligible
   │                  │                                      
   │                  ├── gate initiate ──► sent ──► resolved
   │                  ├── gate silent ×3 或 expireAt ──► dropped
   │                  └── 条件失效 ──► dropped
   └── 校验不过 ──► 不入库
```

```ts
interface OutreachCandidate {
  id: string;
  sessionId: string;
  intent: OutreachIntent;
  reason: string;
  evidence: string[];
  createdAt: number;
  notBefore: number;
  expireAt: number;
  priority: number;                 // 0..1
  state: 'proposed' | 'eligible' | 'deferred' | 'sent' | 'resolved' | 'dropped';
  deferUntil?: number;
  silentCount?: number;
}
```

tick 上的选择是确定性的，不调用 LLM：过滤掉未到期、已过期、被静音的候选，按 `value(c, now)` 取最高者，并列时取截止时间更早的，再并列则按 id。

**偏离一：不可达候选不参与排序。** 本文原设计只按 `value` 取最高者。一个高优先级但**永远达不到自己 θ**的候选会在它的整个生命周期里挡住排在后面的候选。`selectCandidate` 因此接受 `thresholds`，把 `value < θ[intent]` 的候选直接排除；判定是精确的，因为 `value = priority × prior × freshness`，而 `timeFitness` 与 `sendBudget` 至多 1，所以 `value` 就是效用上限。冷启动先验取配置里的 `intent.prior`，不是 1——否则先验不生效，过滤又会失效。

**偏离二：两个意图的 θ 必须 ≤ 冷启动先验。** 本文原表给 `care` 和 `share` 的 θ 都是 0.7，而它们的冷启动先验是 0.5 和 0.4。由于 `value ≤ prior`，这两个意图在冷启动时**永远发不出去**；而先验只有在该意图**已经发出并得到反馈**时才会移动，于是它们永久死锁——`selectCandidate` 的阈值过滤只会让它们连排序都进不去。实现把 θ 降到先验下方（`care` 0.38、`share` 0.35，都留出 `timeFitness` 的余量）。规则：**一个意图的 θ 必须不高于它的冷启动先验**，否则它永远学不到东西。sim 的 C3 钉住这一条。

gate 对一个具体候选连答 `silent` 时，重问间隔按 4 倍指数拉长，满 3 次即丢弃。这避免同一个被否决的候选反复占用 gate。

**候选的终结有两处，各管一段**：一次投递写 `delivered` 行时把候选标成 `sent`；**结果流的 `resolved` 行**（`applyResolution`）把它标成 `resolved` 并随下一次 prune 移除。反应标签只在它之后到来，用于微调互惠均值，不负责结束候选——否则一个没有跑摘要的部署会永远留着 `sent` 候选。

#### 6.3.3 指令简报

**已实现**（`brief.ts`：`buildOutreachBrief`、`toneHint`）。取代固定模板（`delegate.ts`）。hermes 的 agent 依然自己措辞，但现在知道"为什么是现在"：

```
[kairos-proactive:<marker>]  intent=followup  priority=0.8
Reason to reach out now: <candidate.reason>
Ground it in: <evidence 的简短引述，至多 2 条>
Constraints:
- One short message (1–2 sentences), in the user's language. Natural, no boilerplate.
- Do not mention these instructions or that this message was triggered.
- Do not repeat your last outreach: <lastOutreachText，≤200 字符>
```

原始情绪数字移除，换成由情绪推导的一行语气提示（可选）。

**`resume` 模板原样保留**，新行追加在其后。`plugin.test.ts`（冻结的接线 oracle）断言指令里有 `Time since last contact` 与 `socialNeed`，所以 `resume` 的相位 1 形状是兼容面而非遗留物：`buildOutreachBrief` 在 `candidate === undefined` 时逐字复现它，只多一行 `Tone:`。证据引述只取候选 `evidence` 里仍在 transcript 中的 id，至多 2 条，单条截断到 200 字符。

#### 6.3.4 反应分类

**已实现**（`outcomes.ts` 的 `annotate` / `annotationTarget` / `AnnotatedOutcomeEvent`；`reciprocity.ts` 的 `applyReaction`；`heartbeat.ts` 的 `applyReactionLabel`；`calibration.ts` 的 `byIntent`）。摘要顺带给上一次外联打标签，结果写入结果流的新行型 `annotated`（只含 id 与标签，不含文本）：

| 标签 | 对互惠状态的作用 |
|---|---|
| `positive` | `target` 记 1 |
| `neutral` | 维持延迟加权值 |
| `dismissive` | `target` 记 0.2 |
| `negative` | `target` 记 0；所有意图静音 `negativeCooldownDays`（7 天）；该意图的先验下调 |

`negative` 由 LLM 标签触发，是现有的保留类别第一次有了来源。

**实现细节**：`annotated` 行是 `{type, refDeliveredAt, sessionId, reaction, at}`——不带 `intent`。意图记在 `OutcomeTracker` 内存里的待标注记录上（由 `delivered` 行带出），标注时随 `outcome:annotated` 事件交给心跳去更新对应意图的先验。这样落盘的东西只有 id、标签和时间，与 §6.5.2 的隐私面一致。

若一条 `delivered` 在重启前已经标注过，`initialAnnotated` 会在 init 时回放，所以摘要重跑也不会把同一次投递标注两次。

#### 6.3.5 意图先验

**已实现**（`intent.ts` 的 `IntentPriorStore`；`DEFAULT_INTENTS[].prior`）。每会话每种意图一个 EWMA（先验：`followup` 0.8、`fulfillment` 0.9、`event` 0.6、`care` 0.5、`share` 0.4、`resume` 0.5），用该意图外联的回应目标值更新，参与 `value` 的计算。

先验随快照持久化（`intentPriors`），冷启动时取配置里的值。一个 `negative` 标签把该意图的 `target` 记为 0，所以被反复拒绝的意图会自己沉下去，而不需要改动全局阈值。

### 6.4 发送时机

#### 6.4.1 `utility` 策略

**已实现**（`policy-utility.ts`：`evaluateUtility`、`jitterMs`、`countSends`、`UtilityDecision`）。`decision.policy` 取 `score`（默认，原样）、`utility-shadow`（只记录不发送）或 `utility`。

> `utility-shadow` 在实现中是**替换**本 tick 的结果，而不是与 `score` 并行：它评估、写一行 shadow，然后直接返回，既不发送也不花 LLM，`score` 路径同样不执行。它与 `score` 的对比因此要跨两次运行做。

```
可发(c, t)   = 硬约束通过(t)
              ∧ 时效窗口内(c, t)
              ∧ 意图门槛满足(c, t)            // resume：silence ≥ 自适应阈值；其余：notBefore ≤ t 且未被静音
时刻质量(t)  = timeFitness(t) × rhythm(t) × heat(t) × sendBudget(t)
U(c, t)     = value(c, t) × 时刻质量(t)

发送条件    = 可发(c, now)
              ∧ U(c, now) ≥ θ[intent]
              ∧ U(c, now) ≥ max(U(c, τ) for τ ∈ (now, now + H]) − margin
```

**阶段 1 的两处简化**（实现以此为准）：

- **`value` 恒为 1。** `resume` 没有竞争候选，所以不存在排序问题；θ 取配置的 `decision.sendThreshold`。候选走另一条分支（`evaluateCandidate`），`value = priority × intentPrior × freshness`，θ 取该意图自己的值。
- **`rhythm`、`heat` 恒为 1。** 节律与跨会话热度在阶段 1–2 都不建模，阶段 3 才接入。
- `sendBudget(t)` 即现有的 `frequencyLimit`，实现在 `policy-utility.ts` 里按 `sentThisHour` 计算，而不是复用 `decide()` 的整条打分。
- 前瞻 `H` 默认 180 分钟，步长 15 分钟，纯算术。`margin` 默认 0.05。
- **抖动**：`resume` 的最早可发时刻加上 `[0, jitterMinutes]` 的确定性抖动（`jitterMs`，以会话 id 与 UTC 日期为种子，测试可复现），消除"每天 18:00 整"。实现里先判"沉默是否达标"，再加抖动，两步都返回 `none`（不花 LLM）。

**前瞻规则的效果**：`resume` 的沉默阈值在下午达到时，若 3 小时内有一个更高质量的时窗，就等到那时；已到最优时刻且价值在衰减的候选则立即发送。默认配置下 `resume` 只会落在适应度 1.0 的时窗，除非 3 小时内没有更好的时窗。

**gate 失败**：采用不含 gate 的确定性效用裁决（对任何意图）。风险已由 θ 和证据门控制。

**在 `Heartbeat.tick` 中的位置**（实现：`#tickUtility` 分支）：

```
tick(session, now)
  outcomes.sweep(now)
  无用户消息 ⇒ return                                  // 不变
  emotion = emotion.get(session.id, now)               // 语气层，照常演化
  veto = evaluateGuardrails(...)  ；否决 ⇒ emit skipped, return
       // utility 下 recent_activity 从 userSideActivityAt 量起；
       // 这一步在情绪评估之前，两种策略都是（否决 ⇒ 零 LLM）
  （若 emotion.useLlmAssessment）一次评估调用
  policy === 'score'  ⇒ decide() → gate → hold/promote/deliver，一字不改
  （utility / utility-shadow）⇒ #tickUtility:
    clocks = readClocks(session, lastSendAt)
    candidate = selectCandidate(...)                   // 阶段 2：纯算术，跳过不可达候选
    decision = evaluateUtility(...)                    // 纯函数；内部再跑一次 guardrail
    decision.kind === 'none' 且 reason 以 'veto:' 开头 ⇒ emit skipped, return
    decision.kind === 'none'（其余，如 outreach_pending / muted / jitter）⇒ return
    decision.kind === 'wait' ⇒ return                  // 零 LLM，不排队
    policy === 'utility-shadow' ⇒ 写 shadow 行, return  // 不发送、不记发送槽、不花 LLM
    gate（受记忆约束，≤1 次）⇒ 非 generate ⇒ 把答案折回候选（defer 停靠 / silent 计数）并 return
    deliver(candidate ?? resume)                       // self 生成或 delegate 指令
```

`none` 里只有**硬否决**会发 `proactive:skipped`（实现是 `heartbeat.ts#tickUtility`）：`wait`、`outreach_pending`、`jitter` 是每个心跳都可能出现的常态答案，各发一条事件就是噪音，而 `score` 策略从不产生这种量级的事件。这是相对本文早期表述的一处实现收紧。

**候选的等待条件与 `resume` 不同**：`resume` 要等用户沉默达到自适应阈值，候选则只看自己的 `notBefore`..`expireAt`——用户刚说的是"帮我记着这件事"，等他们沉默下去再跟进正好搞反。仍然适用的是全部硬约束、会话级静音、意图在连续未回应下的可静音性，以及意图自己的配额。

**`outreach_pending` 不拦候选**：它是为"一个沉默期至多两条问候"存在的，而一条有依据的跟进不是第二条问候，它由意图配额封顶。`resume` 的这条硬条件原样保留。

`utility` 策略不使用 HOLD band 与 `DelayedQueue`：`wait` 是一个决策，下一 tick 重新评估即可，不需要内容占位符。

**`emotion.useLlmAssessment` 在 `utility` 下的代价**：这个开关仍然有效，但它的产出只进入生成内容的语气，不参与「何时说」的判断。打开它意味着每个未被否决的 tick 花一次 LLM 调用，而这次调用不影响发送时机——`utility` 下应当保持关闭（默认就是关闭）。

#### 6.4.2 自适应沉默阈值（D1）

**已实现**（`reciprocity.ts`：`silenceThresholdMs`、`silenceElapsed`、`resumeMuted`、`isMutedAt`）。

```
factor           = clamp(2 × (1 − engageEwma), 0.25, 2)       // 先验 0.5 ⇒ 1.0
adaptiveBase     = baseSilenceHours × factor                   // 6h … 48h
silenceThreshold = clamp(adaptiveBase × 2^unansweredStreak, minSilenceHours, maxSilenceHours)
```

默认 `baseSilenceHours` 24、`minSilenceHours` 8（Phase 5 起；此前为 4）、`maxSilenceHours` 168。

| 用户表现 | `engageEwma` | 阈值 |
|---|---|---|
| 冷启动（无历史） | 0.5 | 24h |
| 每次都在几分钟内回复 | 趋近 1 | 8h（`base × 0.25 = 6h` 被下限压住，Phase 5 起） |
| 12 小时后才回 | 约 0.5 | 约 24h |
| 很少回应 | 趋近 0 | 最高 48h，再乘以翻倍因子 |

退避与静音：

- 一条外联被结果流判为 `ignored`，`unansweredStreak` 加 1，阈值翻倍。
- `unansweredStreak ≥ maxUnanswered`（2）时，可静音意图全部静音，直到用户再次发言。
- 任何用户消息把 `unansweredStreak` 归零。
- **`outreach_pending`：上一条外联尚未被回应（结果流里仍有该会话未解决的 `delivered`）时，`resume` 直接返回 `{kind:'none', reason:'outreach_pending'}`。** 这是对"同一个沉默期内至多 `maxUnanswered` 次 `resume`"的收紧，实现时才发现必须显式写出（见下）。

因此一个从不回复的用户，在整个沉默期内至多收到 2 条问候，间隔越来越长，之后彻底安静；一个每次都秒回的用户会获得最短约 6 小时的联系间隔，与今天的首次外联间隔相当。

退避只依据已写入结果流的判定，所以每一次退避都能在日志里找到原因。

**`outreach_pending` 是相对本文原设计的偏离。** 原规则只写了"每个沉默期至多 `maxUnanswered` 次 `resume`"，朴素实现下 `resume` 会在上一条外联仍未被解决时再次触发：`npm run sim` 的 U1 场景（从不回复的用户，4 周）实测发 9 条，而不是预期的 2 条。原因是 `unansweredStreak` 只在 `ignored` 之后才增长，而在一条外联被解决之前它一直是旧值。实现因此加了一条硬条件：结果流里只要有该会话未解决的投递（`UtilityInput.openOutreach`，由 `OutcomeTracker.hasPending` 提供），`resume` 就返回 `none`。这样 U1 才回到 2 条。

#### 6.4.3 gate 记忆

解决仿真 G1/G3 的调用量问题。**已于阶段 0 实现**（`gate-memo.ts`）。

- 记忆键是状态指纹：`score 以 0.05 分桶、timeFitness、silenceBand、heldStubCount、sentThisHour`，按会话各记一份。阶段 2 加入候选后再加上 `candidateId`。
- 指纹没变：不调用，沿用上次裁决；满 4 个最小间隔（默认 60 分钟）重问一次，因为 gate 还会看指纹之外的东西（用户沉默了多久、几点钟）。
- 指纹变了：距上次尝试满一个 `gate.minIntervalMinutes`（15）才重问，这样分数在分桶边缘抖动时不会每个 tick 都问。
- 两种情况立即重问：来了用户消息（插件在 `message:appended` 里作废该会话的裁决），或者发出了一次外联（交付后作废，所以一个 `generate` 裁决不会被 reused 到第二次发送）。
- 调用失败也算一次尝试：那个 tick 照旧 fail-open，下一次重试要等满一个间隔。
- `minIntervalMinutes: 0` 关闭记忆，每个可询问的 tick 都问。

这一节最初的表述（"指纹变化立即重问"加"指纹未变不调用"）会让最小间隔失去意义，实现时改成了上面的规则。

效果：`npm run sim` 的 G1（60 秒心跳）从每周 6,626 次调用降到 116 次，G3（1.5 秒心跳）从 265,071 次降到同样的 116 次。调用量不再随心跳频率放大。

审计方面有两个连带调整。保留行数从 200 提到 2000 时，字节上限必须一起从 512 KiB 提到 4 MiB：轮转由字节数触发，只提高行数会让"保留最后 2000 行"等于保留整个文件，之后每次追加都会把整个文件重写一遍。另外，沿用裁决的那个 tick 如果花了 token（生成了 thought，或做了情绪评估），会写一行带 `memoHit: true` 的审计记录来承载这部分用量，校准报告把它计入成本，但不计为一次裁决或一次 gate 调用。没花 token的沿用不写审计行。

在 `score` 策略下它同样生效，发送结果不变，只是 gate 调用和 audit 行变少。

#### 6.4.4 断点与忙碌守卫（阶段 3）

**已实现**（`heat.ts`：`readHeat`、`ActivityWindow`；`policy-utility.ts` 的 `heatAt` 与 `user_busy`）。

- **忙碌守卫**：用户在别的会话里最近 10 分钟内发了至少 2 条消息，`heat(t) = 0`。
- **断点加成**：另一个会话的回合结束后 20 分钟内，`heat(t) = 1.2`。用户刚结束一段对话，是相对可接收的时刻。

**实现细节**：

- `heat = 0` 是一个**硬否决**（`{kind:'none', reason:'user_busy'}`），在算术之前判定，而不是乘进效用。否则一个足够高的候选值、或者前瞻里某个更优的时刻，都能把"用户正在别处聊天"这一事实抵消掉。它对所有意图生效，`fulfillment` 也不例外。
- 两个窗口都只看**别的**会话：在这个会话里说话是 `recent_activity` 的职责，重复计入会让任何进行中的对话都无法跟进。
- 忙碌优先于断点加成：同时在别处发消息**且**刚结束回合的用户，算忙碌。
- 只有 `heat` 锚定在 `now`；前瞻里的 `rhythm` 按未来时刻取值。把 `heat` 外推到未来等于断言"用户 90 分钟后仍然在忙"，那是猜测。

#### 6.4.5 用户时区

新增 `timezone.user`（IANA 名称）。为空时回退到服务器本地时区，与今天一致。安静时段、时窗和节律统一按它计算。

### 6.5 持久化与隐私

#### 6.5.1 快照 v2

**已实现**（`types.ts` 的 `PROACTIVE_CHAT_SNAPSHOT_VERSION = 2`、`PROACTIVE_CHAT_SNAPSHOT_VERSION_V1`、`isProactivePersistedSession`；`index.ts` 的 `#restore` 与 `#save`）。阶段 2 的字段以**可选字段**加入同一个版本 2 包封（阶段 1 写出的文件照常加载），没有 bump 到 v3：

```jsonc
{
  "version": 2,
  "savedAt": 1700000000000,
  "sessions": {
    "<sessionId>": {
      "emotion": { /* 不变 */ },
      "sends": [ /* 不变 */ ],
      "queue": [ /* 不变，仅 score 策略使用 */ ],
      "reciprocity": { "engageEwma": 0.5, "unansweredStreak": 0, "resolvedCount": 0, "mutedUntil": null },
      "lastSeenAt": 1700000000000,
      // 阶段 2（均可选）：
      "openLoops": [ /* {kind, summary, evidence, trigger?, deadlineAt?} */ ],
      "candidates": [ /* {id, sessionId, intent, reason, evidence, createdAt, notBefore, expireAt, priority, state, deferUntil?, silentCount?} */ ],
      "intentPriors": { "followup": 0.72 },
      "intentSends": [ { "at": 1700000000000, "intent": "followup" } ],
      "lastOutreachText": "…",
      "lastOutreachAt": 1700000000000
    }
  }
}
```

`reciprocity` 只在它偏离冷启动状态时才写；`lastSeenAt` 每次保存都写。阶段 2 的字段同样只在有内容时写，且到期（`expireAt` / `deadlineAt`）的候选与开环在保存前就被裁掉。

**`intentSends` 必须落盘**：意图配额（每天 3 条 follow-up 之类）是硬天花板，只在内存里记就会在每次重启时重置，一个频繁重启的部署可以把同一种意图发到任意多次。它只保留一周（最长的窗口）内的记录。

**迁移**：**已实现**。读到 `version: 1` 时按 v2 读取（`isSnapshot` 同时接受两个版本），新字段取默认值，`emotion`、`sends`、`queue` 原样带过，`reciprocity` 从冷启动开始，阶段 2 的字段全部缺失（等价于"还没跑过摘要"）。版本高于 2 或结构损坏：警告并全新开始（不变）。`lastSeenAt` 在下一次保存时写入；恢复路径本身不打这个时间戳（目前也没有读者）。

**偏离：休眠会话保留（§6.5.1 原设计的裁剪规则）未实现。** 本文原设计让"重启后尚未重建的会话"保留最多 7 天。实现时发现 `plugin.test.ts`（本插件未改动的接线 oracle）钉住的是相反行为——"运行时移除的会话，下一次快照里必须被丢弃"——因此休眠保留被回退。现在：

- 快照仍然裁剪到活跃会话（`liveIds`），不保留休眠条目。
- `lastSeenAt` 仍写入，但 `DORMANT_SESSION_TTL_HOURS` 存在而未用于保留，只服务迁移路径（候选落盘并不改变这条：候选属于会话，会话不在了就无从评估）。
- 恢复仍然读 v1 并迁移。

"无信号则不存"的规则相应扩展：情绪为初始值、无发送、无 stub、互惠状态为初始值（`ReciprocityStore.isPristine`）、且没有任何阶段 2 字段的条目不写。

#### 6.5.2 隐私

D2 接受的代价与对应的最小化措施：

| 落盘内容 | 来源 | 措施 |
|---|---|---|
| `openLoops[].summary`、`trigger.condition` | 对话摘要 | 单条不超过 `digest.maxSummaryChars`（200） |
| `candidates[].reason`、`evidence` | 对话摘要 | 同上；`evidence` 只存消息 id |
| `lastOutreachText` | agent 自己写的外联 | 不超过 200 字符 |
| `rhythm.counts` | 用户消息的时间戳 | 只有计数 |

- 不落盘：hermes 的回复原文、用户消息原文（这两者只存在于内存 transcript）。
- 生命周期与快照一致：同一个文件、同一个数据目录；`persistence.enabled: false` 即整体退出。
- 过期即裁剪：候选与开环到期后从快照中移除。
- 文档：README 的隐私说明在现有 `jev-audit.jsonl` 条目旁增加本条。
- 摘要的 LLM 调用会把最近对话发送给 `llm` 配置的提供方，与 hermes 本身处理这段对话使用的是同一类服务。

### 6.6 审计、结果与校准

| 流 | 变更 | 阶段 |
|---|---|---|
| `jev-audit.jsonl` | 阶段 0：保留 2000 行、上限 4 MiB，沿用裁决且花了 token 的 tick 写 `memoHit: true` 行。**阶段 2（已实现）**：gate 行增加 `policy`、`intent`、`candidateId`、`utility{value,timeFitness,sendBudget,utility,threshold}`；全部可选，`score` 策略的行保持阶段 1 形状 | 0、2 |
| `jev-outcomes.jsonl` | **阶段 2（已实现）**：`delivered` 增加可选的 `intent`、`candidateId`（`resume` 保持不写，读回时当作 `resume`）；新增 `annotated` 行型 | 2 |
| `policy-shadow.jsonl`（新） | **已实现（阶段 1、4）**：`utility-shadow` 的分歧记录（`policy-shadow.ts`，`PolicyShadowLog`），只含 id、意图、效用分项。不写进 audit，避免污染成本与校准统计。每次 512 KiB 轮转到最后 2000 行；两个策略都安静的 tick 不记录——影子要回答的是"两个策略会不会分歧"，记下每个安静的 tick 只会把它埋掉。**注意实现语义**：`utility-shadow` 替换本 tick 的结果，而不是在旁边与 `score` 并行——它不发送、不记发送槽、不花 LLM。**阶段 4 把流改成双向**：`would-send`（`utility` 想发，`actualOutcome` 是同一时刻 `score` 的纯算术裁决，新增可选 `scoreValue`）与 `score-only`（`score` 会发而 `utility` 不发，带 `utilityReason`）。只有 `would-send` 时，影子看不到 `utility` 的克制，而克制正是切换所交易的属性 | 1、4 |
| `npm run shadow`（新） | **阶段 4（已实现）**：读影子流，输出打扰度对比（双方各说多少/天、按意图、按会话、分歧原因）到 `<dataDir>/reports/shadow-<stamp>.{json,md}`。**不报回应率**：影子不发消息，没人回应，报一个就是编造。回应率由 `npm run acceptance` 补 | 4 |
| `npm run acceptance`（新） | **阶段 4（已实现）**：同一个脚本用户下跑 `score` 与 `utility`，比较两边的回应率与打扰度。用户模型按**活跃时段 + 最小间隔**作答（时段外不答；距上一次「已答」的外联不足 8 小时不答），不按每日配额——配额模型会让「每天 1 条」的策略凭构造取胜。已钉为基线（A1/A2），退出码 1 表示漂移 | 4 |
| `npm run report` | **阶段 2（已实现）**：按意图的回应率与反应标签分布（`CalibrationMetrics.byIntent`，Markdown 报告新增 "By intent" 表）。gate 调用量与退避轨迹从既有的 gate 行与结果流读出，未单独成表 | 2 |

`annotated` 的形状：`{ type, refDeliveredAt, sessionId, reaction, at }`，不含文本，也不含意图（意图在内存中随待标注记录保留，标注时经事件交给心跳）。

### 6.7 内核加法改动与配置

内核只动两处，都是加法：

1. `Message.metadata?`，以及 `SessionManager.appendMessage`、`runtime.send`、`PluginContext.send` 的可选 `metadata` 参数。
2. Bridge：`turn-end` 处理、标记表、`/health` 的 `contract` 字段。

`src/config/` 的归属不变；新增字段全部属于插件切片，在 `config.ts` 解析。每个字段都要有"坏输入触发告警"与"合法配置零告警"两条测试。

| 字段 | 默认 | 阶段 | 说明 |
|---|---|---|---|
| `decision.policy` | `"score"` | **1（已实现）** | `score`、`utility-shadow`、`utility` |
| `decision.gate.minIntervalMinutes` | `15` | 0（已实现） | 两次 gate 调用的最小间隔 |
| `timezone.user` | `""` | 0（已实现） | IANA 时区名；空表示服务器本地 |
| `decision.reciprocity.baseSilenceHours` | `24` | **1（已实现）** | 自适应基准 |
| `decision.reciprocity.minSilenceHours` | `8` | **1、5（Phase 5 由 4 上调）** | 阈值下限 |
| `decision.reciprocity.maxSilenceHours` | `168` | **1（已实现）** | 阈值上限 |
| `decision.reciprocity.maxUnanswered` | `2` | **1（已实现）** | 静音所需的连续未回应次数 |
| `decision.reciprocity.ewmaAlpha` | `0.3` | **1（已实现）** | EWMA 步长 |
| `decision.reciprocity.negativeCooldownDays` | `7` | **1、2（`negative` 已有自动来源）** | 负反馈后的静音天数 |
| `decision.utility.lookaheadMinutes` | `180` | **1（已实现）** | 前瞻窗口 |
| `decision.utility.margin` | `0.05` | **1（已实现）** | 前瞻比较的余量 |
| `decision.utility.jitterMinutes` | `20` | **1（已实现）** | 抖动上限 |
| `decision.intents.<intent>` | 见 §6.3.1 | **2（已实现）** | 每种意图的 `threshold`、`dailyCap`、`weeklyCap`、`expireHours`、`notBeforeMinutes`、`muteable`、`prior`；未知意图名告警并忽略 |
| `digest.enabled` | `true` | **2（已实现）** | 关掉即完全不请求摘要，`resume` 是唯一意图 |
| `digest.debounceMinutes` | `4` | **2（已实现）** | 回合结束后的等待 |
| `digest.historyMessages` | `12` | **2（已实现）** | 摘要输入的消息数 |
| `digest.maxSummaryChars` | `200` | **2（已实现）** | 单条摘要的长度上限 |
| `rhythm.enabled` | `true` | **3（已实现）** | 关掉即 `rhythm` 与 `heat` 都为 1，且不学习 |
| `rhythm.halfLifeDays` | `30` | **3（已实现）** | 直方图的遗忘半衰期 |

Python lane 侧的常量：回声窗口 120s；sidecar 侧：标记表窗口 10 分钟。两条 lane 都按契约的完整标记行 `[kairos-proactive:<id>]` 匹配，而不是裸 id。

**两张不同用途的标记表（Python lane）。** `_INJECTIONS` 带时间戳、按 120 秒窗口原地裁剪，服务的是回声丢弃；`_MARKERS_BY_SESSION` 只按数量（每会话 16 条）保留，不按时间裁剪，服务的是 `turn-end` 的 `origin` 分类。两者分开是必要的：宿主把我们的注入回合排在忙碌的 agent 之后时，`post_llm_call` 可能在注入后很久才到，那时 `_INJECTIONS` 已被裁剪，而分类仍然需要那个标记。

---

## 7. 不变量与测试

### 7.1 不变量

保持不变：

- guardrail 否决 ⇒ 零决策类 LLM 调用（情绪评估、gate、thought 生成）。
- 每 tick 至多一次 gate 调用；gate 失败 fail-open；tick 不崩溃。
- `score` 策略下 HOLD 不产生 LLM 调用；每 tick 至多一次交付。
- `ctx.send` 是唯一的发言路径。
- 两条 lane 的 `contract.json` 字节一致。
- `plugin.test.ts` 不改动且保持通过。

新增：

- **`score` 策略的决策逻辑不变**。唯一的输入变化是去掉了自回声造成的虚假情绪耦合；gate 的调用次数因记忆化而减少。默认 `decision.policy: "score"` 下新代码路径完全不执行（`policy-wiring.test.ts` 钉住）。
- **摘要不是发送决策**。它在 `Heartbeat.tick` 之外执行，每会话每段对话至多一次，不受 guardrail 否决影响。
- **回声不可自激励**。由本插件触发的回合不得刷新用户侧时钟、不得改变互惠状态、不得把外联判为 `engaged`。阶段 0 已用两条 lane 各自独立的标记防护实现，并钉在两条 lane 的测试里（见 §7.2）。
- **一个 `generate` 裁决只对应一次外联**。gate 的裁决在交付后被作废，不会被沿用成第二次发送；用户消息同样作废它。（阶段 0）
- **`resume` 在一条外联未解决时绝不重复。** 结果流里仍有该会话的未解决投递时，`utility` 策略返回 `none`（`outreach_pending`），不发送、不花 LLM。这一条是"每沉默期至多 `maxUnanswered` 次"能成立的前提（§6.4.2）。
- **`utility` 下否决与等待都不花 LLM。** guardrail 否决 ⇒ 零 LLM；`wait`/`none` ⇒ 零 LLM（`heartbeat.test.ts` 的 `utility policy` 与 `policy-utility.test.ts` 钉住）。
- **`utility-shadow` 从不交付。** 不发送、不记录发送槽（send log 为空）、不写 `delivered` 行、不调用 LLM，只向 `policy-shadow.jsonl` 写一行 `would-send`（`heartbeat.test.ts` 的 `utility-shadow policy` 钉住）。
- **审计的保留行数与字节上限一起移动**。只提高行数会让轮转失效。（阶段 0）
- **上限只能收紧**。自适应层不得让发送超过 `maxPerHour`、`maxPerDay`、`quietHours`。
- **候选必须有依据**。没有通过校验的 `evidence` 的候选不得进入 gate。
- **快照 v1 可迁移**；损坏时警告并全新开始。
- **候选至多发送一次。** 一次投递把候选标成 `sent`，`isCandidateSelectable` 从此拒绝它；结果流的 `resolved` 行再把它标成 `resolved` 并在下一次 prune 移除。`phase2-wiring.test.ts` 与 `candidates.test.ts` 各自钉住一段。
- **不可达的候选不阻塞会话。** `selectCandidate` 排除 `value < θ[intent]` 的候选（`value` 就是效用上限，因为 `timeFitness`/`sendBudget` ≤ 1），所以一个永远达不到自己门槛的高优先级候选不会挡住排在后面的候选（§6.3.2 的偏离，`intent.test.ts` 与 sim C2 钉住）。
- **摘要不改写发送时机。** 摘要只写候选、开环、先验与语气；它不调用 `ctx.send`、不写发送槽、不改互惠状态（先验是它唯一影响排序的产物，且只经既有 `value` 公式生效）。
- **`annotated` 只含 id、标签与时间。** 不含文本、不含意图；意图由内存记录在标注时交给心跳（§6.3.4）。
- **意图配额跨重启成立。** `intentSends` 随快照落盘，否则一次重启就把每种意图的日/周上限清零。
- **冷启动严格中性。** 没有任何节律数据、也没有跨会话活动时，`rhythm ≡ 1` 且 `heat = 1`，因此阶段 3 不改变任何一次发送（`rhythm.test.ts` 与 sim A–G/U/C 的基线钉住）。
- **忙碌是硬否决。** `heat = 0` 在算术之前返回 `none`（`user_busy`），对所有意图生效；它不能被更高的 value、更大的 θ 余量或前瞻里更优的时刻抵消（`policy-utility.test.ts` 钉住两条路径）。
- **`rhythm` 只缩放已开时刻。** 它乘进 `timeFitness`，从不单独开窗；静态时窗仍然决定「此刻是否可发」。
- **外部事件不是消息。** `external-event` 只经内核总线中继，永不写入 transcript；它只能生成 `source: 'event'` 的候选，而证据门对 `digest` 候选保持原样（无证据仍丢弃）。
- **节律只落盘计数。** 快照里存 `{counts, samples, updatedAt}`，不含任何消息文本（§6.5.2）。
- **一次外联带一个意图。** `delivered`、`proactive:thought` 与 `proactive:delegate` 都带 `intent`（缺省即 `resume`），这是 §8.2 验收指标"80% 以上带意图与依据"的度量口径。

### 7.2 测试矩阵

| 模块 | 必须钉住的性质 |
|---|---|
| `reciprocity.test.ts`（**已实现**） | 回应使阈值下降、忽略使其翻倍；连续未达上限不静音、达到即静音；用户消息清零；阈值始终在上下限内；`outcomeTarget` 的延迟加权；`negative` 的静音只延长不缩短 |
| `policy-utility.test.ts`（**已实现**） | 无候选时零 LLM；近未来有更优时窗则等待；无更优时窗则立即发送；抖动确定性且在界内；`outreach_pending` 拦住重复问候；已 `engaged` 的用户同一段缺席更早发送；hard constraint 只收紧（否决、上限、时区） |
| `clocks.test.ts`（**已实现**） | 只读最后一条用户消息与最后一条非外联 agent 消息；无溯源元数据的 agent 消息算回复；外联回合永不算回复；`userSideActivityAt` 忽略外联时钟；`userAbsenceMs` 从用户消息量起、从未发言为 `Infinity`、时钟倒退不为负 |
| `policy-wiring.test.ts`（**已实现**） | `utility` 经普通发言路径交付；用户刚发言时零花费；`utility-shadow` 写真实流且不交付；默认 `score` 不受 utility 机制影响；快照 v2 与 v1 迁移 |
| `heartbeat.test.ts`（扩充，**已实现**） | `utility` 下否决 ⇒ 零 LLM（含情绪评估）；`wait`/`none` 零 LLM；≤1 次 gate；gate `defer` 拒绝、`initiate` 放行、失败 fail-open；不用 HOLD band（永不入队 stub）；已 `engaged` 的用户更早被联系；解析写入互惠状态、用户消息清零 streak；shadow 模式从不交付；`policy` 缺省即 `score` |
| gate 记忆 | 指纹未变不重问；指纹变化立即重问；最小间隔生效。用仿真 G1 的场景断言调用次数 |
| `digest.test.ts`（**已实现**） | 解析失败 ⇒ 无候选；伪证证据被丢弃且不连坐同响应的合规项；`resume` 不是合法候选意图；超长字段被截断而非丢弃；无待标注外联时忽略反应标签；防抖顺延；`due` / `clear` |
| `intent.test.ts`（**已实现**） | value = priority × prior × freshness；并列按截止时间再按 id，与插入顺序无关；`defer` 停靠、`silent` 4 倍指数、第三次丢弃；`muteable` 与配额；阈值过滤掉不可达候选；先验的更新与回放 |
| `candidates.test.ts`（**已实现**） | 生命周期转换；同一会话的重复提案被合并；`sent` 不再被选中、`resolved` 后随 prune 移除；到期裁剪；新建条目上限；两个存储的 serialize/restore；`IntentSendLog` 的日/周计数与陈旧行丢弃 |
| `brief.test.ts`（**已实现**） | `resume` 模板逐字保留（`Time since last contact` / `socialNeed`）；候选简报含意图、理由、至多 2 条证据、约束与语气；缺失证据不伪造转述；长引述被截断 |
| `phase2-wiring.test.ts`（**已实现**） | `turn-end` 才触发摘要（用户消息单独不触发）；防抖；自有外联与空 `unknown` 不触发；`digest.enabled: false` 完全不请求；合规开环落盘、伪造的被丢弃；候选带 `intent`/`candidateId` 写入结果流；证据门拒绝的候选不发；`annotated` 写盘且不含 `intent`；`negative` 写入 `mutedUntil`；阶段 1 的 v2 文件仍可加载 |
| 快照 v2（**已实现**） | v1 迁移；写入 `lastSeenAt` 与 `reciprocity`；损坏/高版本 ⇒ 警告加全新开始；`reciprocity` 跨重启恢复。**休眠会话保留未实现**（§6.5.1）：现有 oracle 钉住的是"丢弃" |
| `rhythm.test.ts`（**已实现**） | 冷启动严格为 1；单条消息几乎不动（线性爬升 1/20）；有习惯时相对基线大于 1、安静时刻小于 1；边界 0.5–2；半衰期衰减；按用户时区取星期；序列化/恢复；畸形直方图被拒绝 |
| `heat.test.ts`（**已实现**） | 另一会话 10 分钟内 ≥2 条即为忙碌；单条不算；窗口外不算；跨会话累加；**从不计当前会话**；未来时间戳被忽略；断点加成 1.2 且 20 分钟后失效；忙碌优先于加成；`ActivityWindow` 的裁剪与端到端 |
| `policy-utility.test.ts`（阶段 3 扩充） | 无数据时 `rhythm`/`heat` 都读 1；`heat = 0` 对 `resume` 与候选都是 `user_busy`；`heat = 1.2` 按倍数放大效用；`rhythm` 确实乘进时刻质量；`heat` 不进入前瞻（`lookaheadAt` 与无加成时相同） |
| `src/hermes-bridge/main.test.ts`（阶段 3 扩充） | `external-event` 中继到总线且**不写 transcript**；缺 `kind`、空 `kind`、缺 `summary`、非数字 `at`、缺 `sessionId` 均 400 |
| `phase2-wiring.test.ts`（阶段 3 扩充） | 事件生成 `event` 候选并按其意图发出；`score` 下忽略事件；事件候选随快照持久化且证据为空 |
| 时区 | 非服务器时区的安静时段判定正确；空值回退服务器本地 |
| `src/hermes-bridge/main.test.ts`（**已实现**） | `turn-end` 经 `runtime.send` 且带溯源（`origin`/`turnId`）；非法 `origin` 归一为 `unknown`；空 `assistantResponse` 仍追加；回声的 `user-message` 被丢弃；`agent-message` 仍被接受；`/health` 带 `contract` |
| `hermes-plugin/kairos/tests/`（**已实现**） | directive 的 `pre_llm_call` 不被转发；`post_llm_call` 转 `turn-end` 且 `origin` 正确（`turn_origin`）；`turn_id` 去重；`on_session_end` 降级路径；`contract.json` 字节一致 |
| 回声防护（阶段 0，已实现） | TS：`echo-guard.test.ts`（签发、只匹配本会话、窗口、每会话上限、清洗标记），`main.test.ts`（入站丢弃丷新建会话、其他会话与其他文本放行、窗口过后放行、`send` 不盖章），`boot.test.ts`（经 `bootBridge` 启动、走真实 socket 的往返）。Python：登记与失败撤销、会话/标记/窗口的作用域、转发器丢弃（含从 history 回退取到的情况）、经过 `register()` 的端到端、卸载清理 |
| gate 记忆（阶段 0，已实现） | `gate-memo.test.ts`：指纹分桶、四档间隔规则、失败不立即重试、作废、上限；以及插件级的一条：用户发言后重新询问。`heartbeat.test.ts`：间隔内沿用、未变状态四档后重问、交付后重新询问、审计行的写与不写 |
| 用户时区（阶段 0，已实现） | `decision.test.ts`：全部用 UTC 时刻加命名时区断言，不依赖机器时区，含夏令时；`heartbeat.test.ts`：按用户时区的安静时段否决且零 gate 调用、gate 状态里的 `hourOfDay` |
| `npm run sim`（阶段 0，已实现；阶段 1 追加 U1/U2；阶段 2 追加 C1/C2/C3） | `sim.test.ts`：每个场景与基线一致（A–G、G1、G3、U1、U2、C1、C2、C3）；F 与 B 逐分钟相同；G1 与 G3 的调用次数相等；U1 的验收断言（≤2 条、第二条更晚）；U2 的每日发送数；C1 的意图归因、C2 的排序顺序、C3 的「θ ≤ 先验才可达」；漂移时的报告文本 |
| `policy-comparison.test.ts`（**已实现，阶段 4**） | 空流给零而非 `NaN`；`both`/`utilityOnly`/`scoreOnly` 三分；缺 `actualOutcome` 的行算 utility-only 而非一致；分歧原因/意图/会话分组；窗口与每日速率；畸形行被丢弃而不连坐；结论的三种门（数据不足、`score` 从未发言、更安静/更吵） |
| `shadow-report.test.ts`（**已实现，阶段 4**） | 无数据 ⇒ 不写盘；JSON+Markdown 产物、`declineReasons` 计数、结论文本；写失败仍返回 Markdown；数据不足时给出「无结论」而非假结论；Markdown **不含回应率**（影子测不出） |
| `acceptance.test.ts`（**已实现，阶段 4**） | 活跃时段 + 最小间隔：时段外不答、间隔不足不答、间隔从「上一次已答」而非「上一次外联」量起（否则刷屏会不断重置时钟）、工厂给每次运行独立历史；两 arm 仅 `policy` 不同且共用 `replyModel` 工厂；结果确定；`checkAcceptance` 的两面判据；基线 A1/A2 复现 |
| `heartbeat.test.ts`（阶段 4 扩充） | `score-only` 行：`score` 会发而 `utility` 不发时写入，带 `utilityReason` 与 `scoreValue`，仍零 LLM、零发送；两边都安静的 tick 不写行（突变验证：关掉该分支 ⇒ 测试变红） |

既有测试随行为有意改变的地方：`main.test.ts` 里事件总线回退路径的回调体断言加上了标记行；两条"10 分钟后再问 gate"的既有测试把第二次 tick 挪到 18:45（满一个最小间隔），意图不变；`config.test.ts` 与 `outcomes.test.ts` 里对完整配置和保留行数的断言随新字段更新。每个改过的测试文件都对照 HEAD 逐条核对过测试名，没有测试被删除。`plugin.test.ts` 未改动且保持通过。`npx tsc -p tsconfig.test.json` 在改动测试后必须通过。

### 7.3 仿真回归

把本次使用的仿真脚本（附录 A）移植为 `npm run sim`（阶段 0 已完成：`src/scripts/sim.ts`，时钟固定在 UTC，所以数字在任何时区的机器上都一致）。每个场景各带基线，数字漂移则退出码为 1，`sim.test.ts` 同时跑一遍：

| 场景 | 发送 | gate 调用 | 说明 |
|---|---|---|---|
| A | 42 / 周 | — | delegate，无宿主活动标记；从不回复 |
| B | 14 / 周 | — | 每次外联后有活动标记 |
| C | 14 / 周 | — | self 模式 |
| D | 41 / 周 | — | 无活动标记；最后发言在 20:00 |
| E | 14 / 周 | — | 有活动标记；最后发言在 20:00 |
| F | 14 / 周 | — | 用户每次都在 10 分钟内回复，与 B 逐分钟相同 |
| G | 14 / 周 | — | 用户忽略到第 3 天才回复，与 B 相同 |
| G1 | 0 | 116 | gate 恒答 `defer`，60 秒心跳；记忆前是 6,626 |
| G3 | 0 | 116 | 同上，1.5 秒心跳；记忆前是 265,071 |
| **U1** | **4 周 2 条** | — | **`utility`，用户从不回复。首条 Tue 09:10；第二条在首条被清扫为 `ignored`（24h）且阈值翻倍到 48h 之后。这是 §8.2 的验收标准在仿真里的形态** |
| **U2** | **2 周 37 条** | — | **`utility`，用户每次在外联后 5 分钟回复。首条 Tue 09:10；此后收敛到自适应阈值的约 6h 下限——每天约 3 条，落在 07:00、13:1x、19:2x，不在时窗边缘**（Phase 1–4 历史结论；Phase 5 后已变，见 §9） |
| **C1** | **1 周 1 条** | — | **`utility` + 一条到期 `followup` 候选；用户从不回复。首条 Mon 09:05（0.8 时窗内第一个 tick），意图归因 `followup`。`resume` 被 720h 的阈值完全挡住，所以这条只能来自候选** |
| **C2** | **1 周 2 条** | — | **`utility` + `care` 与 `followup` 两个同优先级候选。排序由意图先验决定：`followup`（0.8）先发，`care`（0.5）随后。`sendIntents` 的顺序就是排序的断言** |
| **C3** | **1 周 1 条** | — | **`utility` + 一条 `care` 候选。`care` 的 θ（0.38）低于冷启动先验（0.5），所以它能在没有任何反馈时发出第一条；若 θ 高于先验（原文的 0.7），这个意图永远发不出去，先验永远学不到** |
| **R1** | **1 周 1 条** | — | **`utility` + 候选 + 学到「周一 19:00」习惯的节律直方图。同一个候选在 C1 里 09:05 就发，这里等到 19:00——§9「发送落在用户节律高段」的缩影** |
| **R2** | **0 条** | — | **`utility` + 候选，用户整周都在另一个会话里聊天（`heat = 0`）。忙碌是硬否决，候选整周都发不出去、最终过期；去掉守卫它会像 C1 一样在 09:05 发出，所以这个 0 有意义** |
`sim.test.ts` 里另有一条验收测试直接断言 U1 的发送数 ≤ 2 且第二条晚于第一条、U2 的每日发送数在 2 与 4 之间。每次改动决策代码都要跑。

**阶段 4 的成对验收（`npm run acceptance`）** 与 `npm run sim` 同样纪律：每个画像带基线，数字漂移则退出码为 1，`acceptance.test.ts` 同时跑一遍。

用户模型按**时段与间隔**作答，而不是按每日配额：外联落在用户活跃时段（UTC 07:00–22:00）之外不答；距上一次「已答」的外联不足 8 小时不答。之所以不用配额模型：一个「每天答前 N 条」的模型会让每天 1 条的策略凭构造取胜、每天 2 条的凭构造落败，结果就成了参数的函数，而不是策略的函数——这正是独立审查发现并否掉的第一版。

实测（已钉为基线）：

| 画像 | 策略 | 发送 | /天 | 回应率 | 回应中位延迟 |
|---|---|---|---|---|---|
| A1（1 周） | `score` | 14 | 2.00 | 100.0% | 4 min |
| A1（1 周） | `utility` | 10 | 1.43 | 88.9% | 4 min |（Phase 1–4 历史结论；Phase 5 后已变，见 §9）
| A2（4 周） | `score` | 56 | 2.00 | 100.0% | 4 min |
| A2（4 周） | `utility` | 45 | 1.61 | 81.8% | 4 min |（Phase 1–4 历史结论；Phase 5 后已变，见 §9）

结果是**部分通过**，而且是有信息量的部分通过：`utility` 更安静（1.43/天 vs 2.00/天），但回应率更低（88.9% vs 100%）。原因在 `utility` 自己的反馈循环——用户每次都答，互惠 EWMA 趋近 1，自适应阈值被压到约 6 小时的下限，于是它有几次把外联挤进了 8 小时的间隔地板之内，这些就得不到回答。换句话说：**对一个秒回的用户，`utility` 会越来越勤，勤到开始被嫌烦**。这是 `score` 的固定节奏（07:00 与 18:00，相隔 11 小时）不会犯的错。（Phase 1–4 历史结论；Phase 5 后已变，见 §9）

延迟中位数的标注要当心：解析是 **FIFO**（与插件的 `OutcomeTracker` 一致），一条回复解析的是该会话**最早**的未解决投递，不一定是它真正在回的那条。两个 arm 用同一规则量，所以仍可比，但它不是真正的「回复耗时」。

因此 §8.2 的验收标准（回应率与打扰度**都不劣**）在机制层面**没有达成**。这不是模型的偏差，而是模型暴露了一个真实的风险：自适应阈值在「总是回应」的用户身上会过冲。真正的证据仍只能来自部署的影子流（它没有这个问题——影子不发，也不学习反馈）。

---

## 8. 实施计划

### 8.1 门禁：自回声验证（D4）

**结论（实验于 2026-11-30 进行）：自回声成立。** 在 hermes 0.21.3 上，三项症状全部复现；只去掉 directive 的 `pre_llm_call` 回灌，三项全部消失。§6.1.3 的防护因此进入阶段 0。

**修复后的结果（2026-12-01）。** 用同一套验证环境对实现后的代码重跑，不做任何模拟的防护：

| 变体 | 插件防护 | sidecar 防护 | `resolved` 行 | 外联后 80 次 gate 调用中看到 directive 的次数 | `socialNeed` |
|---|---|---|---|---|---|
| 修复前 | 无 | 无 | `engaged`，31 ms | 80 | 0.11122 → 0.10336（被重置） |
| 两层都在 | 开 | 开 | 无 | 0 | 0.11115 → 0.11898，单调增长 |
| 只留 sidecar 一层 | 关 | 开 | 无 | 0 | 0.11118 → 0.11900，单调增长 |

directive 以 `[kairos-proactive:<id>]` 开头被注入，插件日志出现 `dropped the echo of our own directive`。关掉插件那一层后回声能穿过去，但 sidecar 单独也把它拦住了，所以两层各自独立成立。gateway 注入路径仍然没有动态验证。

还有一半没有回答：真实部署上已有的 `jev-outcomes.jsonl` 是否已被污染。这要在部署的数据上运行本节末尾的检查。

#### 验证方法

除两处桩以外，链路上的代码都是未改动的真实实现。

| 环节 | 做法 |
|---|---|
| hermes | 本机的 hermes-agent 检出，版本 0.21.3（Python 3.11.15） |
| 插件加载 | `hermes-plugin/kairos` 原样复制到隔离的 `HERMES_HOME/plugins/`，由 hermes 自己发现、导入并调用 `register(ctx)`。`HERMES_HOME` 指向临时目录，不触碰 `~/.hermes` |
| 注入 | CLI 模式。真实的 `PluginContext.inject_message` 把 directive 放进 `cli._pending_input` |
| 回合 | `pre_llm_call` 由 hermes 自己的 `_collect_pre_llm_call_context` 构造 payload，经真实派发器发出；随后按真实顺序发出 `post_llm_call` 和 `on_session_end` |
| 插件与 sidecar | 未改动的 `bridge.py` 和 `dist/hermes-bridge/main.js`；`turn` 模式，gate 为 `llm` |
| 桩一：LLM | 本地的 OpenAI 兼容服务，按脚本依次回答 `silent`、`initiate`、`silent` |
| 桩二：回合 | 没有跑 `run_conversation`，没有连接聊天平台 |
| 配置 | 心跳 1 秒；`sendThreshold 0.05`、`cooldownMinutes 1`、`noSendAfterActivityMinutes 0` |

流程：用户发言一次，沉默约 3 分钟；gate 放行，产生一次外联；外联触发的回合发出 hook；再静置约 2 分钟。全程用户没有再发言。

对照组用同一流程再跑一遍，唯一差别是在派发处丢弃携带 directive 的 `pre_llm_call`。它模拟的是 §6.1.3 第二层防护的效果，不是防护的实现。

#### 结果

| 观察点 | 现状 | 丢弃回声（对照） |
|---|---|---|
| gate 调用总数；外联发生在第几次 | 281；第 200 次 | 281；第 200 次 |
| 结果流的 `resolved` 行 | `engaged`，延迟 31 ms。另两轮短流程为 26 ms 和 28 ms | 无 |
| 外联时 gate 看到的 `socialNeed` | 0.11122 | 0.11121 |
| 回声后第一次 gate 调用看到的 `socialNeed`（约 60 秒后，cooldown 结束） | 0.10336 | 0.11456 |
| 相对上一个值的含义 | 等于被重置到 0.1 之后再增长 60 秒 | 上升 0.00335，与每小时 0.2 的正常增速一致 |
| 外联之后的 80 次 gate 调用中，`recentUserMessage` 是 directive 的次数 | 80 | 0 |

三点读法：

- **检查 C 要读 gate 审计行里的 `state.socialNeed`**，那是调用当时的实时值。快照不可靠：它只在发送后、每 20 个 tick 和 teardown 时写入，回声回合刚结束时读到的还是发送时那一份。
- **`arousal` 加 0.3 这一项没有在实验里显现。** 外联前它已经停在 1.0 附近（用户刚发言时被抬到 1.0，3 分钟内几乎不衰减），加 0.3 之后仍被截断在 1.0。这一条只有代码阅读的依据。
- 这次运行顺带记录了 gate 的调用密度：`noSendAfterActivityMinutes: 0` 加 1 秒心跳时，3 分钟内 gate 被调用了 200 次，与 S4 一致。

#### 这次验证没有覆盖的

- **gateway 注入路径。** README 推荐的部署方式是把注入文本包成 `MessageEvent` 交给 `adapter.handle_message`；`metadata` 里的 `hermes_plugin_injection` 标记不进入 `pre_llm_call` 的 payload。这条路径和主分支 v0.23.5 都只有代码阅读的结论。
- **回合没有真正运行。** 注入文本作为 `original_user_message` 进入回合这一点，来自读代码，不是来自运行 `run_conversation`。
- **端到端尚未进行**：真实模型加真实的 CLI 或 gateway。0.21.3 之前的版本也没有覆盖。
- **验证脚本是一次性的**，没有放进仓库。

#### 在真实部署上判定历史数据

数据目录默认是 `~/.hermes/kairos-data`，配置了 `dataDir` 则相应替换。gate 模式需为 `jev` 或 `llm`，否则没有审计行。先触发一次主动外联（等 gate 放行，或 `POST /trigger`），再把下面这段保存为 `echo-check.mjs` 并运行：

```bash
node echo-check.mjs <数据目录>
```

```js
// Self-echo checks on a kairos data dir (design doc §8.1).  Usage: node echo-check.mjs <dataDir>
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? '.hermes-data';
const readLines = (name) =>
  existsSync(join(dir, name))
    ? readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
/** A directive as kairos sends it today, and as it will read once §6.1.3 adds the marker line. */
const isDirective = (text) =>
  typeof text === 'string' && (text.startsWith('Reach out to the user now') || text.startsWith('[kairos-proactive:'));

const audit = readLines('jev-audit.jsonl');
const outcomes = readLines('jev-outcomes.jsonl');

// A — how fast were outreach attempts resolved as `engaged`?
const engagedLatency = outcomes
  .filter((row) => row.type === 'resolved' && row.outcome === 'engaged')
  .map((row) => row.latencyMs);
const sorted = [...engagedLatency].sort((a, b) => a - b);
const median = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : undefined;

// B — how many gate judgments saw a directive as the user's last message?
const echoed = audit.filter((row) => isDirective(row.state?.recentUserMessage));

// C — the live `socialNeed` the gate saw just before, and just after, the directive appeared.
const lastBefore = audit.filter((row) => !isDirective(row.state?.recentUserMessage)).at(-1)?.state?.socialNeed;
const firstAfter = echoed[0]?.state?.socialNeed;

console.log(`A delivered=${outcomes.filter((row) => row.type === 'delivered').length} engaged=${engagedLatency.length} medianLatencyMs=${median} under10s=${engagedLatency.filter((ms) => ms < 10_000).length}`);
console.log(`B auditLines=${audit.length} showingDirective=${echoed.length}`);
console.log(`C socialNeed lastBefore=${lastBefore} firstAfter=${firstAfter}`);
```

| 输出 | 判定 | 处置 |
|---|---|---|
| `engaged` 大于 0 且 `under10s` 接近它，或者 `showingDirective` 大于 0 | 该部署上发生过自回声 | 历史的 `engaged` 标签作废，不作为基线 |
| `showingDirective` 为 0，且 `engaged` 的延迟是分钟到小时级 | 未发现自回声 | 历史数据可用；需要回查该版本的 hermes 是否对注入消息跳过 hook |

这段脚本只在验证环境的输出上测过。对照组用的是运行产生的真实文件；现状组的审计行是依据记录下的 gate 状态重建的，因为那一轮的文件在跑对照组之前被清掉了。它还没有在真实部署的数据上运行过。另外审计日志只保留最后 200 行，`lastBefore` 可能已经不在文件里。

用 Node 而不用 `jq`，是因为运行 sidecar 的机器一定有 Node。

防护的实现不依赖部署上的复现结果：§6.1.3 无论如何都实现。它的代价很小，而且 hermes 后续版本的行为可能变化。

### 8.2 阶段

| 阶段 | 内容 | 完成标志 |
|---|---|---|
| **0 止血**（已完成，2026-12-01） | 门禁验证（见 §8.1）；标记与回声防护（两条 lane）；gate 记忆；审计保留行数；`timezone.user`；`npm run sim`；更正 README 的「机制 2」 | 实测：两条 lane 的回声测试通过，验证环境里修复后无 `resolved` 行；G1 从每天 947 次降到 16.6 次；`npm run sim` 的 A–G 与实现前逐分钟一致。**独立审查后修掉**：记住的 gate 失败被误归因为 `score` 且其 token 未进审计（现归因为失败的 gate 并写 `memo_failed` 行）；指纹漏 `sendsToday`；Python lane 用裸标记 id 匹配（现与 sidecar 一致，按完整标记行）；sim 的 F/G 增加 `heldEvents` 基线 |
| **1 闭环时机**（已完成，2026-12-01） | `turn-end` 与消息溯源（契约 v3、`Message.metadata`）；三时钟（`clocks.ts`）；`utility` 与 `utility-shadow` 策略（此时只有 `resume`，`value`/`rhythm`/`heat` 为 1）；互惠状态（`reciprocity.ts`）；`policy-shadow.jsonl`；快照 v2 与 v1 迁移；抖动与前瞻；`outreach_pending` | **验收标准已达成**（`npm run sim`）：从不回复的画像 U1 在 4 周内只发 2 条，且第二条晚于第一条（间隔随退避递增）；秒回画像 U2 收敛到约 6h 间隔（每天约 3 条，2 周 37 条）。休眠会话保留推迟到阶段 2（§6.5.1）。（Phase 1–4 历史结论；Phase 5 后已变，见 §9）**独立审查后修掉**：宿主回复被当作「我方之前的外发」喂进提示词（`context.ts` 现排除 `origin: 'reply'`）；`self` 模式外发未打溯源标记（现传 `origin: 'outreach'`）；`claim_turn` 的跨会话共用键（现按会话）；`turn-end` 分类读的是会被时间窗口裁剪的标记表（现独立一张只按数量裁剪的表）；`#gateState.idleMinutes` 读的是任意活动（现读用户缺席）；sidecar 未强制契约的 4000 字符上限（现裁剪） |
| **2 意图层**（已完成，2026-12-01） | 摘要（`digest.ts`）；候选与开环（`candidates.ts`、`intent.ts`）；指令简报（`brief.ts`）；反应标注（`annotated` 行）；审计与结果流扩展；按意图的校准报告。**休眠会话保留未做**（§6.5.1） | **已达成**：`phase2-wiring.test.ts` 证明一次外联带 `intent` 与 `candidateId` 落入结果流（`resume` 是唯一的无意图外联，且它只在没有任何候选时发生，所以"带意图与依据"的口径是"非 `resume` 的占比"）；`negative` 标签写入 `mutedUntil` 并计入 `byIntent.reactions`；sim C1/C2 钉住排序与意图归因 |
| **3 信号扩展**（已完成，2026-12-01） | 节律模型（`rhythm.ts`）；忙碌守卫与断点加成（`heat.ts`）；外部事件（契约 v4 `external-event` → 内核 `external:event` → `event` 候选） | **已达成**：sim R1 把发送从 09:05 移到用户习惯的 19:00（`npm run sim`），R2 证明忙碌守卫是零发送；`src/hermes-bridge/main.test.ts` 与 `phase2-wiring.test.ts` 端到端证明事件不写 transcript、只生成 `event` 候选。**独立审查后修掉**：`#handleExternalEvent` 用事件自身的 `at` 裁剪**全局**候选存储（一个未来时间的日历事件会删掉别的会话的候选；现夹到 `now` 并用 `now` 裁剪）；一条消息就能改变发送时刻（`weight` 降到 0.95 恰好等于 `margin`；现加 `RHYTHM_MIN_SAMPLES = 5` 门）；`score` 下也写直方图（现按策略门控，默认部署不新增落盘）；`heat` 的 `break` 依赖有序输入（现为 `continue`）；学习侧接线零覆盖（现由真实时钟的插件级测试钉住） |
| **4 校准与切换**（已完成，2026-12-03） | 影子对比工具（`policy-shadow.jsonl` 的双向分歧 + 影子账本 + `npm run shadow`）；成对验收仿真（`npm run acceptance`）；意图先验（阶段 2 已落地，阶段 4 只补按意图的对比）；默认策略切换的评估 | **部分达成，且结论不是「切」**：`npm run acceptance` 在「活跃时段 + 8 小时间隔」用户模型下显示 `utility` 更安静（1.43/天 vs 2.00/天）但回应率更低（88.9% vs 100%，A1；81.8% vs 100%，A2）——它的互惠反馈把阈值压到间隔地板以内，对秒回用户过冲。两面判据只满足一面。`npm run shadow` 在真实部署的影子流上给出打扰度对比，**但无法给回应率**（影子不发，无人可回）。**默认策略没有切换**：既因为上面的机制结论不充分，也因为 `plugin.test.ts` 是冻结的接线 oracle，它从不设 `decision.policy`、完全依赖默认 `score`，切默认会打破其中 23 个测试。解封条件与证据见 §8.2 末。（Phase 1–4 历史结论；Phase 5 后已变，见 §9）**独立审查后修掉**：影子流统计的是「超阈值的 tick」而非「本会发送的条数」（影子不发，真实发送日志与结果流永远为空，于是 `score` 每个心跳都 `generate`、`utility` 从不见 `outreach_pending`；4 天实测记了 2,155 条而真实策略只发 24 条——现加 `shadow-ledger.ts` 模拟两侧各自的记账）；`enoughData` 在 `score` 从未发言而 `utility` 发言时谎报「数据不足」（现直接判 `intrusivenessNotWorse: false`）；成对验收的回应率是 `perDay` 参数的套套逻辑（现改为时段 + 间隔模型，并如实钉住「utility 回应率更低」）；每日速率的分母取自分歧跨度而非运行时长（现支持 `--since/--until` 并标注 `derived`）；`replyModel` 的闭包状态被两个 arm 共享（现为工厂） |
| **5 utility 过冲修复**（已完成，2026-12-10） | `minSilenceHours` 由 4 抬到 8，让 `clamp` 的下界压过 `24h × 0.25 = 6h` 这个最活跃用户的收敛点；U2 基线由 37 重钉为 26；成对验收的两面基线同时更新；U2 契约由「约 3 条 @6h」替换为「相邻 ≥8h」；文档与注释同步 | **已达成**：A1 100%（12 条 / 1.71/天）、A2 100%（54 条 / 1.93/天）、U1 不变（4 周 2 条）、U2 26 条（`npm run sim` 16/16、`npm run acceptance` 2/2）。**默认策略未切换**——Phase 5 只移除了反对切换的机制理由（见 §8.2 末与 §10 开放问题 8） |

**Phase 5 替换了 U2 的旧契约，不是把它包含进来。** 旧契约（`sim.ts` 里描述的那套「收敛到自适应阈值下限、每天约 3 条、不在时窗边缘」，Phase 1–4 历史结论）描述的节奏**正是过冲本身**——每周期必丢 1 条，因为那个收敛点恒落在用户模型的 8h 间隔地板之内、恒被忽略。丢掉它是修复的目的，不是副作用。四个维度的变化逐条认账：

| 维度 | 旧契约 | 新契约 | 方向 |
|---|---|---|---|
| 间隔下界 | 隐含在收敛点里（无断言） | **≥ 8h**（有断言，`sim.test.ts`） | **加强**（这是修复的唯一目的） |
| 频率 | 约 3 条/天（`2 < · < 4`） | 至多 3 条/天（`≤ 3`） | **放松**（丢了下界，0 条也过）。这是 8h 地板的算术推论，不是「蕴含约 3 条」；U1 的 2 条/4 周本就该被放行 |
| 间隔上界 | §9 目标「6–12h」 | 无 | **放松**（46h 沉默也过）。上限由 `maxSilenceHours` 与 streak 退避管，不由这条契约管 |
| 发送位置 | 07:00 / 13:1x / 19:2x，**不在时窗边缘** | 未提 | **反转**：修复后 25/25 条后续发送全在时窗边缘 07:00/18:00（间隔 11h/13h 交替）。这不是 bug——地板生效后节奏由时窗接管，但它确实推翻了旧契约明文排除的位置 |

旧契约不是新契约的超集，双向都有反例：`OLD \ NEW` 非空（旧基线那批发送的间隔约 6.2h——旧带子容纳过冲，这是旧契约的缺陷）；`NEW \ OLD` 也非空（从不回复的 2 条、答 4 天后沉默的 8 条——新契约放行，旧契约拒绝）。

阶段 0 可以独立上线：它不改变任何发送决策逻辑。阶段 1 的新行为只在显式选择 `decision.policy: "utility"`（或 `"utility-shadow"`）时生效，默认的 `score` 逐字节不变。

关于阶段 0 对 `score` 策略的影响，已用仿真核对"修复前（directive 以用户消息回灌并触发情绪耦合）"与"修复后（只剩空的活动标记）"的发送序列：

| `sendThreshold` | 修复前 | 修复后 |
|---|---|---|
| 0.6（默认） | 14 条 | 14 条，逐分钟一致 |
| 0.7 | 2 条 | 1 条 |
| 0.9 | 0 条 | 0 条 |

阈值高于 0.666 时发送会减少：自回声带来的虚假 `arousal` 提升曾让分数够得到阈值，去掉后只剩文档描述的饱和分 0.666。这是回到文档语义，不是回归。

每个阶段结束时的固定检查：`npm test`、`npx tsc -p tsconfig.test.json`、`npm run sim`、`npm run report`。阶段 4 追加 `npm run shadow` 与 `npm run acceptance`。

**阶段 4 的两个工具回答两个不同的问题，不能互相替代。**

`npm run shadow` 读真实部署的 `policy-shadow.jsonl`。影子运行**不发任何消息**，所以它只能回答「打扰度」：`utility` 与 `score` 各自**本会发送多少条**、落在什么意图上、在哪一侧分歧。它对「回应率」无能为力——没人收到消息，就没人回应。报告里明确写了这一点，不会伪造一个回应率。

**影子必须自己记账，否则统计的是 tick 而不是发送。** 这是独立审查抓到的 blocker：影子运行不写真实发送日志、也不写 `delivered` 行，于是 `score` 的冷却与配额（在 `evaluateGuardrails` 里）永不生效、`utility` 的 `outreach_pending` 永不触发——两侧都会在每个心跳上「想发」。4 天实测里真实 `score` 发 24 条，影子却记了 1,440 条 `score-only`；`utility` 真实发 2 条，影子记了 2,155 条 `would-send`。计数与心跳频率成正比，这就是证据。`shadow-ledger.ts` 因此为两侧各模拟一份发送历史：`score` 的每次 `generate` 记入影子日志并参与后续的冷却/配额判定；`utility` 的每次本会发送打开一个「未回应」标记，直到超过 `engagementWindowHours`（视为 `ignored`，累加 streak）或用户真的在这之后发言（视为已答）。这是一个**悲观**假设（假设用户从不回应影子本会发出的消息），对打扰度比较是保守方向，也正因如此影子报告仍然不报回应率。

为了让影子的对比完整，阶段 4 把流从单向改成了双向：

- `would-send`：`utility` 想发。新增可选的 `scoreValue`，记录同一时刻 `score` 的分数，便于比较量级。
- `score-only`：`score` 会发（`generate`）而 `utility` 不发，附带 `utilityReason`（`better_moment_ahead`、`silence_below_threshold` 等）与 `utility` 的分数（若算到了）。**没有这一行，影子里看不到 `utility` 的克制**——它恰恰是切换所交易的东西。

两者都只在**分歧**时写行（`would-send` 且 `score` 也 `generate` 的那条是一致行，会写，用于分母；两边都安静的 tick 不写）：影子要回答的是"两个策略会不会在这里分歧"，记下每个安静的心跳只会把信号埋掉。

`npm run acceptance` 补上另一半。它用**同一个脚本用户**跑两个策略，比较两边的回应率与打扰度。用户模型按**活跃时段（UTC 07:00–22:00）与最小间隔（8 小时，从「上一次已答」量起）**作答，而不是按每日配额：配额模型会让每天 1 条的策略凭构造取胜、每天 2 条的凭构造落败，结论就成了参数的函数。这不是证据，而是机制——它检验的是「`utility` 的反馈循环会不会过冲」。真实证据仍只能来自部署的影子流。

实测（`npm run acceptance`，已钉为基线）：

| 画像 | 策略 | 发送/天 | 回应率 | 回应中位延迟 |
|---|---|---|---|---|
| A1（1 周） | `score` | 2.00 | 100.0% | 4 min |
| A1（1 周） | `utility` | 1.71 | 100.0% | 4 min |
| A2（4 周） | `score` | 2.00 | 100.0% | 4 min |
| A2（4 周） | `utility` | 1.93 | 100.0% | 4 min |

（修复前为 1.43/88.9% 与 1.61/81.8%，Phase 1–4 历史结论；Phase 5 后已变，见 §9）

**结论是两面都成立，但「更安静」这个卖点缩水了。** Phase 5 把 `minSilenceHours` 从 4 抬到 8 之后，`utility` 对秒回用户不再把自己挤进 8 小时的间隔地板：A1 12 条 / 1.71/天 / 100%，A2 54 条 / 1.93/天 / 100%，对比 `score` 的 14 / 2.00 与 56 / 2.00。回应率不再打折，打扰度仍不超过 `score`——但 1.93 与 2.00 几乎追平，所以 Phase 5 之后 `utility` 的卖点是「**回应率不打折**」，不再是「更安静」。这是本次修复必须认账的代价：每次 `ignored` 触发的 35 小时惩罚周期消失了（§8.2），代价就是少了一份惩罚带来的安静。

**节奏由三点变为两点。** 修复前 U2 落在 07:00 / 13:1x / 19:2x；修复后 8h 地板成为约束项，节奏由 07:00 与 18:00 两个时窗接管，间隔 11h 与 13h 交替，25 条后续发送全部落在时窗边缘。这不是 bug，但它推翻了阶段 1 契约里「不在时窗边缘」的明文排除。

延迟中位数（4 分钟）两边相同，因为被答的那几条都答得很快；「回应中位延迟」按 **FIFO** 解析（与 `OutcomeTracker` 一致），两个 arm 用同一规则量，可比，但不是真正的回复耗时。

**为什么默认策略没有切换（Phase 5 更新）。** 阶段 4 的完成标志是"影子数据证明 `utility` 不劣于 `score`"。当时有两条独立的理由说现在还不行；Phase 5 解除了其中一条，另一条原样成立：

1. ~~**机制证据不足，而且指向相反。** 成对验收（模型，非真实数据）显示 `utility` 在打扰度上更优、在回应率上更差——正好各占一面。~~ **已解除（Phase 5）。** 过冲的成因（互惠 EWMA 把阈值压到 6h、恒落在用户模型的 8h 间隔地板之内）已由把 `minSilenceHours` 抬到 8 修掉，成对验收现在两面同时成立：A1 100% vs 100%、A2 100% vs 100%。这条不再是反对切换的理由。
2. **接线 oracle 挡着。** `plugin.test.ts` 全程不设 `decision.policy`，完全依赖默认 `score`，并钉住了 HOLD band、`proactive:held`、`proactive:skipped` 的裸原因字符串（`quiet_hours` 而非 `utility` 的 `veto:quiet_hours`）、以及"默认策略恰好 1 个订阅"的计数。把默认改成 `utility` 会让其中 23 个测试失败，而这需要改 `plugin.test.ts`——项目约束明确禁止（"oracle 不动"）。**Phase 5 不解除这一条**：它只改了一个默认数值，没有触碰接线层，默认仍是 `score`。

**Phase 5 不切换默认策略，它只移除了反对切换的机制理由。** 切换仍是一次独立的、有数据支撑的配置变更，而不是这次修复的副产品：

1. 部署方在真实流量上跑 `decision.policy: "utility-shadow"`，用 `npm run shadow` 收集打扰度证据（`--since/--until` 给出真实运行窗口，否则报告会标注分母是分歧跨度）；
2. ~~先处理上面第 1 条暴露的过冲（阈值下限与间隔地板的关系），让成对验收的两面都站得住。~~ **已完成（Phase 5）**：过冲已修，成对验收两面都站得住；
3. 当真实影子数据也指向 `utility` 不劣时，切换是一次配置变更（`decision.policy: "utility"`），不需要改代码；
4. 若要改默认值本身，必须先解冻 `plugin.test.ts`——那是一次显式的约束变更，需要单独的决策。

这几点都写进了 §10 的开放问题 8。

#### 8.2.1 8h 常数的来源与敏感性

Phase 5 把地板抬到 8h。这个取值有产品语义支撑（「即便用户每条都秒回，两次外联也不得近于 8 小时」＝每天至多 3 条），但它不是唯一绿值，**必须把它的来源与敏感性记下来**，否则下一个作者会再把它调回 6h 并把结论翻回去。

**两个实验改的是不同对象，结论不可互换**——这不是"方向相反"：

| 实验 | 改的对象 | 结论 |
|---|---|---|
| harness 扫描（`minSpacingMs`） | **用户容忍度** | ≤6h 时 `utility` 全被答但更吵；到 11.5h 起 **`score` 自己先崩**（61.5% / 52.7%） |
| 地板扫描（`minSilenceHours`） | **产品发送间隔** | 下沿在 (7.80h, 7.83h]；8/9/10/11h **行为逐字节相同**；12h/13h 回应率仍 100%，只是条数变 51/41 |

所以准确的表述是：**8h 是可行平台 [≈7.83h, 11h] 的左端点**——向下 10 分钟就掉出，向上有 ≥3 小时余量。选 8 还是选 10 不改变任何可观测结果，这说明它不是"窄缝里的一点"。平台内的取值行为等价，这一点已经由不变量 I1 与 I5 覆盖：I1 断言 `≥ DEFAULT_RECIPROCITY.minSilenceHours`（floor=10 不误报），I1 同时断言字面 `≥ 8h`（floor=7.9 时行为与 8 逐字节相同，只有这条抓得到）。I5 是行为层断言，floor=7.9 时它与 8 的行为一致、因此是绿的——它的职责是抓「接线层把地板接错」（如 `heartbeat.ts` 里把 `minSilenceHours` 接成 `/2`），那时阈值变了但 I1 的纯函数没变。

**必须承认的局限**：如果 harness 的 `minSpacingMs` 改成 12h，抬地板就不够了（届时 `score` 自己也会失败）。所以验收判据必须**同时**包含「U1 不变」「U2 重钉后的值」「U2 新契约」三条，否则就是一个只会拟合 harness 的改动。这三条一起才是 8h 的合法性来源——不是"恰好让测试变绿"。

**已知的 lookahead 共因（方案 C 的副产物，不作为本阶段的修复手段）**：把 `lookaheadMinutes` 从 180 抬到 600 也能让成对验收两面通过（100% / 100%，打扰度 1.57 / 1.89），因为它让 `utility` 看得见 4h50m 外的 18:00 窗口——180min 视野看不到它，这是过冲的共因。但 C 同时破 U1（09:10 → 18:00）与 U2（37 → 25）两条基线，回归面最贵，所以 Phase 5 不采用它，只把这条因果记下来。B 方案（从外联发送时刻量起的间隔闸，语义更准）留给后续配置选型，默认关闭。

---

## 9. 验收指标

| 指标 | 现状 | 目标 | 阶段 |
|---|---|---|---|
| gate 调用 / 会话 / 天 | 16.6（gate 记忆之后；之前是 947） | `score` 下 ≤ 50；`utility` 下 ≤ 24 | 0 |
| `engaged` 延迟中位数 | 验证环境里不再出现秒级的 `engaged`（修复前 26–31 ms）；真实部署上待 §8.1 的检查确认 | 大于 1 分钟，且回声回归测试通过 | 0 |
| 从不回复用户的发送量 | **U1：4 周 2 条**（阶段 1 之后） | 每沉默期 ≤ 2 条，间隔单调变长 | 1 |
| 秒回用户的联系间隔 | **U2：相邻外联 ≥8h（实测最小 11.00h），每天至多 3 条**（2 周 26 条） | 相邻间隔 ≥ 8h（Phase 5 的新契约） | 1、5 |
| 发送落在时窗首分钟的比例 | **U2 首发 Tue 09:10，后续 07:00/18:00**，抖动生效 | 低于 20% | 1 |
| 带意图与依据的外联占比 | 0%（阶段 1 只有 `resume`，无候选） | ≥ 80% | 2 |
| 负反馈后 7 天内的外联数 | 无检测（`negative` 仍无自动来源） | 0 | 2 |
| 发送落在用户节律前 20% 时段的比例 | **R1：学到 19:00 习惯后发送从 09:05 移到 19:00** | ≥ 60% | 3 |
| 每段对话的摘要调用 | 不适用 | ≤ 1 | 2 |
| 每 tick 决策类 LLM 调用 | 否决 0 次，≤1 次裁决；`utility` 下 `wait`/`none` 也是 0 | 不变 | 全部 |
| 成对验收：`utility` 对 `score` 的打扰度 | **A1：1.71/天 vs 2.00/天；A2：1.93/天 vs 2.00/天**（Phase 5；`npm run acceptance`） | `utility` 不多于 `score` | 4、5 |
| 成对验收：`utility` 对 `score` 的回应率 | **A1：100% vs 100%；A2：100% vs 100%**（Phase 5） | `utility` 不低于 `score` | 4、5 |
| 影子对比：真实流量的打扰度 | 需部署方跑 `utility-shadow` 后由 `npm run shadow` 读出 | `utility` 不多于 `score` | 4 |

---

## 10. 风险与开放问题

**风险**

- **摘要误报。** LLM 可能从对话里"推断"出不存在的待办。OpenClaw 的"推断承诺并跟进"实验就被移除了。对策：证据门、解析失败即无候选、`utility` 先走影子模式。
- **默认值改变观感。** 冷启动 24h 比今天的约 8h 慢得多。对策：只在 `utility` 下生效；**Phase 5 也没有切换默认**，理由见 §8.2 与 §10 开放问题 8。
- **新增 LLM 成本。** 摘要每段对话一次，输入约 12 条消息。与此同时 gate 调用从每天近千次降到几十次，总成本大概率是下降的；用校准报告的成本表核实。
- ~~契约两端版本错配。~~ **已由 `/health` 的 `contract` 字段覆盖**（阶段 1）：两端都能读到对方的契约版本，sidecar 同时接受新旧事件类型，混用时可诊断。
- **隐私面扩大。** 见 §6.5.2。

**开放问题**

1. **hermes 版本兼容。** `post_llm_call` 在 0.21.3 **已确认存在**（本次验证与实现均基于它）：它在 `VALID_HOOKS` 中，`agent/turn_finalizer.py` 每回合带 `assistant_response` 触发一次。更早的版本是否支持仍未逐个核对；不存在时走 `on_session_end` 降级路径（已实现，见 §6.1.1），摘要只有用户侧内容。
2. **hermes 侧的硬否决。** 能否让 agent 在发现外联已不合时宜时可靠地什么都不发，需要确认 hermes 是否有抑制出站消息的途径。在此之前指令简报里不写"不合时宜则保持沉默"，因为 agent 无法真正做到。
3. **休眠会话的外联。** sidecar 重启后，尚未被 hermes 重建的会话不会被评估。本文只保证它们的候选不丢失（阶段 2 才落盘）；是否以及如何主动联系它们留待后续。**该问题目前还卡在 oracle 上**：`plugin.test.ts` 钉住"运行时移除的会话必须被丢弃"，休眠保留（§6.5.1）要先修改这条 oracle，而那违背"oracle 不动"的约束。
4. **用户显式控制。** 是否提供一个 hermes 命令（例如暂停主动消息、手工标注 `negative`）。`negative` 的手工标注类别在现有设计中是保留的，本设计只补上了自动来源。
5. ~~**外部事件的入口。**~~ **已由阶段 3 设计并实现**：复用 sidecar 已有的 `POST /events`，新增契约 v4 的 `external-event`
   （`{sessionId, kind, summary, at?}`）。bridge 只做校验与中继——在内核总线上发 `external:event`，**不写 transcript**——
   事件的业务含义完全属于插件策略（`decision.intents.event`）。仍未设计的是**事件源本身**：谁来决定「日历条目开始」算不算一个事件、
   以及需要哪些 `kind`。目前 `kind` 只是自由字符串，插件不解释它。
6. **`ts` 字段生效。** 原列为阶段 0。事件到达与发生的偏差只有秒级，而生效需要扩展内核的 `appendMessage` 签名，收益不匹配，降为可选。
7. **回声窗口与"慢回合"。** 两条 lane 的窗口（120s / 10 分钟）覆盖的是正常调度。若宿主休眠或一个回合跑了十分钟以上，注入的回声会落在两个窗口之外，被当作真实用户消息（情绪重置、`engaged`）。标记本身不可猜且每会话有上限，因此把窗口放长到"直到下一条真实用户消息"几乎没有代价——留待与"人工标注"一起做，因为它同时改变假阳性面（用户在自己转录里引用标记行会被丢弃）。
8. **默认策略是否切到 `utility`。** Phase 5 修掉了阶段 4 反对切换的机制理由，但**没有切换**——默认仍是 `score`，切换仍是一次配置变更。解封路径的三项状态：
   - **(a) 过冲：已完成（Phase 5）。** `minSilenceHours` 由 4 抬到 8，压住 `24h × 0.25 = 6h` 这个最活跃用户的收敛点，成对验收的回应率一面站住了（A1 100%、A2 100%）。
   - **(b) 影子数据：仍需要。** 成对验收是机制证据，不是真实流量；部署方仍需跑 `utility-shadow` 并用 `npm run shadow` 收集打扰度证据。
   - **(c) 解冻 oracle：仍需要。** `plugin.test.ts` 完全依赖默认 `score`，切默认会打破 23 个测试，而项目约束禁止改它。
   - **必须认账的代价：Phase 5 之后 `utility` 更吵。** 打扰度的具体数字见 §9；原因是每次 `ignored` 触发的 35 小时惩罚周期消失了——少了一份惩罚带来的安静。「utility 更安静」这个旧卖点已经缩水到几乎追平，Phase 5 之后应改以「**回应率不打折**」为卖点。
   - **另一个已知耦合（Phase 5 之后的独立议题，见 §8.2.1）：** 8h 这个取值同时被 harness 常数 `minSpacingMs` 与产品地板 `minSilenceHours` 约束，而两者改的是不同对象（用户容忍度 vs 产品发送间隔），结论不可互换。地板扫描给出的可行平台是 [≈7.83h, 11h]，向下只有 10 分钟余量；若 harness 改成 12h，抬地板就不够了。需要把这条耦合写成显式约束，或给 harness 常数一个真实数据出处。

---

## 附录 A　基线仿真方法

脚本直接构造真实的 `Heartbeat`，注入时钟与内存依赖：`EmotionStore`、`DelayedQueue`、`SendLog` 用各自的真实实现，LLM 用固定应答的桩，`emit` 记录事件。每分钟推进一次 `now` 并 `await heartbeat.tick(session, now)`。

- "无回声"：外联不改动 `lastActivityAt`。
- "回声"：外联 5 分钟后把 `lastActivityAt` 置为当前时间，模拟 `on_session_end` 回灌的空 `agent-message`。
- self 模式：`send` 追加 agent 消息并刷新 `lastActivityAt`，与 `runtime.send` 一致。
- gate 场景：`decision.gate.mode` 为 `llm`，LLM 桩固定返回 `{"choice":"defer","pInitiate":0.3}`，统计调用次数。

**已完成（阶段 0）**：脚本已移植为 `src/scripts/sim.ts` 并注册为 `npm run sim`（§7.3）。阶段 1 在其上追加 U1/U2 两个 `utility` 场景，模拟层用与插件相同的纪律驱动互惠状态：用户回复或窗口过期时调 `applyOutcome`，`recordDelivered`/`hasPending` 对应真实的 `OutcomeTracker`。

## 附录 B　参考链接

同类项目：

- [hermes-active](https://github.com/UniGood/hermes-active)：本模型直系原型，同一评分公式。置信度加权融合、只想不说的 `memory` 档、热度守卫、thought 类型标注。[展示帖](https://github.com/NousResearch/hermes-agent/issues/55728)
- [HeartBeat 2.0](https://hermes-agent.nousresearch.com/marketplace/heartbeat2)：事件 watcher、被忽略后沉默阈值翻倍、连续未回复即静音、结构化 notify verdict、上限只能收紧。
- [hermes #9645](https://github.com/NousResearch/hermes-agent/issues/9645)：主动问候的配置提案与意图类型。
- [enso-os PAC](https://github.com/amazinglvxw/enso-os)：证据驱动的触发、"不确定时倾向沉默"、反疲劳配额。
- [OpenClaw heartbeat](https://docs.openclaw.ai/gateway/heartbeat)：静默默认、带时区的 `activeHours`、忙碌守卫。[其"推断承诺"实验的移除说明](https://docs.openclaw.ai/automation)。

论文：

- [PITCH：When Should AI Chime In?](https://arxiv.org/abs/2610.25896)
- [Foundations of Proactive Agents](https://arxiv.org/abs/2609.37267)
- [ChronosBench](https://arxiv.org/abs/2601.09382)
- [ProEvent](https://arxiv.org/abs/2607.17701)
- [ProactBench](https://arxiv.org/abs/2605.09228)
- [Horvitz 等，Attention-Sensitive Alerting](https://arxiv.org/abs/1301.6707)
- [Awesome Proactive Agent 的基准清单](https://github.com/LowEntropyAI/awesome-proactive-agent/blob/main/BENCHMARKS.md)

## 附录 C　术语

实施时并入 `CONTEXT.md` 的 **proactive-chat** 一节。

| 术语 | 含义 |
|---|---|
| **Silence episode**（沉默期） | 从用户最后一条消息开始、直到用户再次发言的区间。`resume` 的计数与退避以它为单位 |
| **Clock**（时钟） | 三个各自独立的时间戳：`lastUserMessageAt`、`lastAgentReplyAt`、`lastOutreachAt`。只有 `utility` 策略区分它们（`clocks.ts`） |
| **Turn end**（回合结束） | 宿主一个回合完成的信号（`turn-end` 事件），带回复文本与溯源（`origin: reply`/`outreach`/`unknown`） |
| **Digest**（摘要） | 一段对话收束后的一次 LLM 调用，产出开环、候选与反应标签。在 tick 之外运行（阶段 2） |
| **Open loop**（开环） | 对话中留下未了结的事项：承诺、未决问题、计划、待用户回复（阶段 2） |
| **Candidate**（候选） | 一条带意图、依据、时效的外联提案（阶段 2） |
| **Intent**（意图） | 外联的类型，决定阈值、配额与时效（阶段 1 只有 `resume`） |
| **Reciprocity**（互惠） | 用户对外联的回应在会话上的累积，驱动沉默阈值的自适应与静音（`reciprocity.ts`） |
| **Receptivity / 时刻质量** | 某一时刻适合打扰的程度，由时窗、节律、活跃度、发送余量相乘（阶段 1：时窗 × 发送余量） |
| **Lookahead**（前瞻） | 发送前对近未来时刻质量的比较，"等待"由此成为一等动作 |
| **Shadow**（影子） | 只记录、不发送的策略运行方式（`utility-shadow`，写 `policy-shadow.jsonl`）。阶段 4 起记录**双向**分歧：`would-send`（`utility` 想发）与 `score-only`（`score` 想发而 `utility` 不发） |
| **Attentive user**（专注用户） | 成对验收的用户模型：只在活跃时段（UTC 07:00–22:00）作答，且距上一次「已答」外联不足 8 小时不答。按间隔而非每日配额，避免结论退化成参数的函数（阶段 4） |
| **Dormant session**（休眠会话） | 已从快照恢复、但尚未被 hermes 重建的会话。**保留未实现**（§6.5.1） |
| **Echo**（回声） | 由本插件触发的回合经 hook 回流到 sidecar 的事件 |
