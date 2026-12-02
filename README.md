# `pi-model-groups`

> **给你的 Pi 模型配一支跨协议「替补天团」**：谁罢工下一位直接顶上，老掉链子的先冷静，绝不半路拼脏话。

面向 [Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi) 的**跨协议能力分组与模型级熔断调度插件**。不新增任何花哨斜杠命令，原生融入 `/model` 与 `Ctrl+L`。

---

## 为什么用它？

- **原生 `/model` & `Ctrl+L` 体验**：通过 `pi.registerProvider` 将能力分组注册为虚拟模型（默认 `group/coding`、`group/reasoning`、`group/fast-long`），直接沿用 Pi 原生默认模型持久化。
- **跨协议无感接力**：一个分组里随便混编 `anthropic-messages`、`openai-responses`、`openai-completions`、`google-generative-ai`——高顺位在**首包有效输出前**遇到 429、5xx、网络波动或超时，**同一请求内**直接换下一位继续，对话零中断、无需重发消息。
- **三条安全底线**：
  - **流中防脏拼接**：一旦上游已输出文本增量（`text_delta`）、思考增量（`thinking_delta`）或工具调用起始（`toolcall_start`），中途报错立即停止切换，绝不拼出损坏上下文。
  - **错误过滤与中止透传**：用户主动取消（Abort）直接透传不回退；命中 `ignorePatterns`（如 HTTP 400 参数错误）默认既不计熔断也不无效回退（行为均可按需配置）。
  - **全失败透传原始错误**：若组内所有实际调用过的候选均失败，直接原样透传**最后一次调用失败**的上游错误信息，排查问题不绕弯。
- **会话级候选偏好**：首次请求按配置顺序尝试；如果 A 失败而 B 成功，同一会话下次请求该组时先尝试 B，再按原顺序尝试其余可用候选。中途失败或取消不会更改偏好。
- **运行时共享模型级熔断**：
  - 按底层真实模型 `provider/id` 跨分组共享健康状态，不重复殴打已宕机节点。
  - 达到 `failureThreshold` 后跳过该模型。首次冷却使用 `cooldownMs`；连续再次进入冷却时等待时间翻倍，单次最多 30 分钟。模型成功完成一次请求后重置；取消、跳过和仅仅等到冷却到期都不重置。
  - 冷却到期后不发送后台探测，只放行一个真实请求；失败计数仍按 `decayStrategy` 衰减。共享同一 Pi 运行时的会话共享熔断状态，独立运行时互不影响。
- **模型选择超灵活**：既可以直接写 `provider/id`、只写模型 ID，也可以用**正则**批量捞模型（自动按顺序优先级去重，且自动排除虚拟 Provider 防递归）。
- **外部配置防抖热更新**：改完 `~/.pi/agent/model-groups.json` 保存即刷新（兼容编辑器原子保存）；启动时配置缺失或无法解析会使用内置默认值；已有有效配置后，热重载读取或解析失败将保留上一份有效配置并提示。

---

## 工作原理

```mermaid
flowchart LR
    U["/model 选择 group/coding"] --> R["跨协议流式路由器"]
    R --> CB{"熔断器检查\n(按 provider/id 在运行时内共享)"}
    CB -->|"冷却期内"| Skip["直接跳过"]
    CB -->|"活跃 / 冷却到期衰减复出"| M1["候选 1\nanthropic-messages"]
    M1 -->|"首包前 429/5xx/超时"| M2["同请求内无感 Fallback\nopenai-responses"]
    M1 -->|"已吐出首个有效输出后报错"| Stop["停止切换，防脏拼接"]
    M2 -->|"首包到达 -> 透传流式事件"| Pi["Pi 对话流"]
```

---

## 30 秒快速上手

### 1. 安装插件

```bash
pi install /path/to/pi-model-groups
```

或将该目录软链至 `~/.pi/agent/extensions/pi-model-groups`（也可以直接把路径写进 `~/.pi/agent/settings.json` 的 `packages` 数组）。

### 2. 创建配置文件

复制示例配置到 `~/.pi/agent/model-groups.json`（也可通过环境变量 `PI_MODEL_GROUPS_CONFIG` 指定其他路径）：

```bash
mkdir -p ~/.pi/agent
cp model-groups.example.json ~/.pi/agent/model-groups.json
```

### 3. 直接在 Pi 里切换分组

启动 `pi`，输入 `/model` 或按 `Ctrl+L`，选中 `group/xxx` 即可开跑；以后每次修改保存 `model-groups.json` 都会自动热刷新。

---

## 配置指南

### 模型选择器写法（`groups.<id>.models`）

支持以下 3 种写法自由混编，按声明顺序决定优先级并自动去重：

| 写法类型 | 示例 | 匹配规则 |
| --- | --- | --- |
| **精确 `provider/id`** | `"aether-claude/claude-opus-5-5"` | 精确匹配指定供应商下的指定模型 |
| **直接写模型 ID** | `"gpt-6.2-sol"` 或 `{ "id": "gpt-6.2-sol" }` | 按 `model.id` 精确匹配所有供应商的同名模型（对象形式可加 `"provider"` 限定供应商） |
| **正则匹配** | `"/sol/i"`、`"regex:^o3(-mini)?$"`、`{ "pattern": "^gemini-", "flags": "i", "provider": "aether-gemini" }` | 不含 `/` 的正则精确匹配 `model.id`；含 `/` 时匹配 `provider/id`；自动剔除有状态 `g`/`y` 标志 |

### 示例配置

```json
{
  "provider": "group",
  "watchDebounceMs": 300,
  "showStatusBar": false,
  "defaults": {
    "thinkingLevel": "medium",
    "circuitBreaker": {
      "failureThreshold": 3,
      "cooldownMs": 60000,
      "decayStrategy": "half"
    },
    "fallback": {
      "maxRetries": 0,
      "fallbackDelayMs": 100,
      "firstOutputTimeoutMs": 30000,
      "ignorePatterns": [
        "\\b400\\b",
        "invalid_request_error",
        "context_length_exceeded",
        "bad request",
        "invalid argument"
      ],
      "ignoreBehavior": {
        "countCircuit": false,
        "fallback": false
      }
    }
  },
  "groups": {
    "coding": {
      "name": "Coding (Cross-Protocol)",
      "thinkingLevel": "medium",
      "models": [
        "anthropic/claude-sonnet-4-5",
        "gpt-5.2-codex",
        "/^claude-sonnet-4/i",
        { "pattern": "^gemini-2\\.5-pro", "flags": "i", "provider": "google" }
      ]
    },
    "fast": {
      "name": "Fast & Light",
      "thinkingLevel": "off",
      "models": ["/sol/i", "/flash/i", "/sonnet/i"]
    }
  }
}
```

### 完整配置项参考

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `provider` | `string` | `"group"` | 虚拟 Provider 名称，注册为 `<provider>/<groupId>` |
| `watchDebounceMs` | `number` | `300` | 配置文件热更新防抖时间（ms） |
| `showStatusBar` | `boolean` | `false` | 是否在 footer 下方展示当前命中模型与熔断计数（默认隐藏，可随时设为 `true` 热重载开启） |
| `defaults.thinkingLevel` | `ThinkingLevel` | `"medium"` | 默认思考深度（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`） |
| `defaults.circuitBreaker.failureThreshold` | `number` | `3` | 连续失败触发熔断的阈值 |
| `defaults.circuitBreaker.cooldownMs` | `number` | `60000` | 首次熔断冷却时长（ms），再次熔断翻倍；首次和后续均不超过 30 分钟 |
| `defaults.circuitBreaker.decayStrategy` | `"half" \| "threshold-edge" \| "reset"` | `"half"` | 冷却到期重回活跃列时的失败计数衰减策略：`half`（减半缓冲）/ `threshold-edge`（保持 `threshold - 1`，再错一次立即重开）/ `reset`（完全清零） |
| `defaults.fallback.maxRetries` | `number` | `0` | 单模型默认不重试（`0`），直接交由组内 Fallback 切换 |
| `defaults.fallback.fallbackDelayMs` | `number` | `100` | 组内模型调用失败后切换到下一个候选模型前的等待间隔（ms） |
| `defaults.fallback.firstOutputTimeoutMs` | `number` | `30000` | 首包有效输出前超时阈值（ms，`0` 表示关闭） |
| `defaults.fallback.ignorePatterns` | `string[]` | 400/参数错误等正则 | 忽略错误正则列表（大小写不敏感） |
| `defaults.fallback.ignoreBehavior` | `{ countCircuit, fallback }` | `{ false, false }` | 命中 `ignorePatterns` 时是否计入熔断 / 是否触发 Fallback |
| `groups.<id>.name` | `string` | `<id>` | 在 `/model` 选择器中的显示名称 |
| `groups.<id>.models` | `Array<string \| object>` | — | 有序模型候选选择器链（支持 `provider/id`、模型 ID 与正则） |
| `groups.<id>.thinkingLevel` | `ThinkingLevel` | 继承 `defaults` | 选中该分组时自动应用的思考深度 |
| `groups.<id>.capabilities` | `object` | 保守聚合 | 显式覆写 `contextWindow` / `maxTokens` / `reasoning` / `input`；未配置时自动对命中候选保守聚合（`min` / `every` / 交集） |
| `groups.<id>.circuitBreaker` | `object` | 继承 `defaults` | 分组级熔断参数覆写 |
| `groups.<id>.fallback` | `object` | 继承 `defaults` | 分组级超时与错误过滤参数覆写 |

---

## 开发与验证

### 自动化测试

```bash
npm install
npm run typecheck
npm test
```

### 手工验证清单

1. **列表与热更新**：保存 `~/.pi/agent/model-groups.json` 后执行 `/model` 或 `Ctrl+L`，确认出现 `group/xxx`；增删分组并保存，确认无需额外命令自动刷新；故意写入非法 JSON，确认弹出提示并保留上次有效配置。
2. **跨协议无感 Fallback**：同一分组混编不同协议模型，令首顺位返回 429/5xx，确认单次对话内自动切至次顺位协议模型并拿到完整回复；若全部调用失败，确认返回最后一次上游失败的真实错误信息。
3. **熔断与免探测复出**：调小 `failureThreshold: 2`、`cooldownMs: 15000`（可临时开启 `showStatusBar: true` 观察计数），连续失败 2 次后确认后续请求直接跳过故障模型；等待冷却到期后直接发正常请求，确认期间零探测请求且模型重新参与调度并按 `decayStrategy` 更新计数。
