# dsh-model-auto-switch

当前模型的额度耗尽——或剩余量掉到阈值以下——时，自动把会话切到下一个备选模型。

## 它解决什么问题

DSH 默认使用某一个模型商（例如 MiniMax）。当这个模型商的 5 小时额度用满后，
请求会带着「额度耗尽」的失败返回，会话就此报错中断。`dsh-model-auto-switch`
接管这次失败，把会话切到下一个备选，并向 DSH 请求重试；不保证同一步立即改用新模型。

它也可以**提前**切换：额度还没用完，但主窗口（5 小时窗口）的剩余量已经低于
你设定的百分比（例如 2%）时，就先切走，不等彻底报错。

## 首选自动识别，备用手动配置

**首选不需要配置。** 插件自动识别当前会话正在使用的模型
（`agent.model.current()`：会话投影里「尚未生效的选择」或「最近一次请求真正
用过的模型」），把它当作首选。

你只需要依次配置 **备选 1、备选 2、备选 3……**，每一项都**必须指定一个具体
模型**（不能只写模型商）：

```yaml
backups:
  - provider: openai-codex     # 备选 1：Codex 的模型
    model: gpt-6.2-sol
  - provider: anthropic        # 备选 2
    model: claude-sonnet-4
```

备选可以放**任意多个**。切换顺序是「当前模型 → 备选 1 → 备选 2 → 备选 3 → …」：

1. 找出当前模型在备选列表里的位置（先按 provider + model 精确匹配，再按
   provider 匹配）。
2. 选择之后第一个不同模型商的备选，并请求 DSH 重试；切换生效时机见下文。
3. 如果当前模型不在备选列表里（例如你手动换了一个没配置的模型商），则退回
   备选 1。
4. 已经是最后一个备选时不再切换，失败照常报错。

## 剩余量阈值（提前切换）

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `thresholdPercent` | `2` | 主窗口（5 小时窗口）剩余量低于这个百分比就提前切换。`0` 表示不提前切，只等额度耗尽。 |
| `thresholdWeeklyPercent` | `0` | 周窗口剩余量低于这个百分比就提前切换。`0` 表示不看周窗口。 |

插件定期读取当前模型商的额度余量。阈值判定的**窗口口径各家不同**，但主窗口
都是 5 小时：

- **MiniMax**（`minimaxcode`）：桌面端 OAuth 登录态 +
  `GET https://api.minimaxi.com/backend/account/token_plan/remains_percent`，
  取 `model_remains` 里 `model_name === 'general'` 的
  `current_interval_used_percent`（5 小时窗口，实测窗口长度正好 5.0 小时）与
  `current_weekly_used_percent`。`current_interval_status === 3` 表示不限量，
  此时不按剩余量切换。
- **Codex**（`openai-codex`）：多账号保险库 `codex-subscription/accounts` 里
  当前账号的 OAuth token + `GET https://chatgpt.com/backend-api/wham/usage`，
  取 `rate_limit.primary_window`（`limit_window_seconds: 18000`，也是 5 小时）
  与 `secondary_window`（7 天）。

读不到额度余量的模型商不会因为阈值被切换——阈值只是提前切换的额外信号，
额度耗尽的失败信号对所有模型商都有效。

## 两个可视化入口

**输入框里的小图标**：插件在模型名称**前面**放了一个小图标（DSH 把
`conversation.input.right` 插槽渲染在模型按钮的左边）。点它弹出一个浮层，里面
就是备选编辑器：增删备选、选模型商与具体模型（用实时模型目录里的下拉框）、
上下调整顺序。浮层顶部那一栏是**自动识别出来的当前模型（首选）**，只读。
修改只保存到当前对话。未自定义的对话继承默认备选；清空本对话列表会停用该对话的自动切换，点「恢复默认」才重新继承。

**设置页**：**设置 > 模型自动切换** 里编辑全局默认备选，外加阈值、是否一并保存
为默认模型、是否在切换前校验目标、冷却秒数等选项。

页面上的每一次改动都通过 DSH 设置界面自己的写入通道
（`ctx.configForms.get('model-auto-switch')`）提交，由 Host 校验后持久化到
profile 的 patch 层；插件自己不写配置文件。

## 工作方式

### 1. 失败信号（兜底，永远有效）

1. 插件监听 DSH 的 `agent/request-error` 水瀑布事件（以 `prepend` 方式注册，
   因此在默认重试链路之前拿到机会）。
2. 判定失败是否属于「额度耗尽」。判定依据是 DSH 归一化后的失败码
   `QUOTA` / `ACCOUNT_QUOTA`（以及同义的 `QUOTA_EXCEEDED`）。这些码由
   `@deepseek-ai/dsh-llm` 统一产生：上游「余额不足 / 额度用尽 / usage limit」
   等措辞都会被归一化，因此 MiniMax、Codex、OpenAI 兼容接口等所有走 DSH
   LLM 适配器的模型商都能被同一段逻辑覆盖。
3. 按上面「备选列表」的规则挑出下一个目标，并校验它确实可用（模型商已注册、
   模型在目录中）。
4. 调用 `agent.model.select()` 切换，并返回 `{ kind: 'retry' }`，
   向 DSH 请求重试；不保证同一步立即改用新模型。

### 2. 剩余量阈值（提前切换）

插件按 `quotaCheckIntervalMs`（默认 60 秒）巡检活跃会话的当前模型余量；
低于阈值时走同一条切换路径（原因不同，行为一样）。

## 配置

所有配置项都是 **volatile**：在设置页面上改完立即生效，不需要重启插件。
页面对应的配置命名空间是 `model-auto-switch`。

底层配置写在 profile 的 patch 层（`~/.dsh/profiles/<profile>/cordis.patch.yml`）：

```yaml
- id: model-auto-switch
  name: 'dsh-model-auto-switch'
  config:
    # 首选自动识别，这里只列备选 1、备选 2……
    backups:
      - provider: openai-codex
        model: gpt-6.2-sol
    thresholdPercent: 2
```

| 字段 | 说明 |
| --- | --- |
| `backups` | 有序的备选列表，每项 `{ provider, model }`。`provider` 必须是 DSH 已注册的模型商路由名（可在 **设置 → 模型** 里看到）；`model` 必填，必须是一个具体模型。 |
| `thresholdPercent` | 默认 `2`。主窗口剩余量低于该百分比就提前切换。 |
| `thresholdWeeklyPercent` | 默认 `0`。周窗口剩余量低于该百分比就提前切换。 |
| `quotaCheckIntervalMs` | 默认 `60000`。多久巡检一次剩余量。 |
| `reasoningEffort` | 可选。切换后使用的推理强度；留空跟随模型商默认值。 |
| `persistDefault` | 默认 `false`。打开后切换还会把 profile 的默认模型一并改成备选模型商。 |
| `cooldownMs` | 默认 `60000`。同一个模型商在冷却窗口内不再重复触发切换，避免两个模型商之间来回抖动。 |
| `verifyTarget` | 默认 `true`。切换前校验目标模型商与模型确实可用。 |

## 行为说明与限制

- **切换何时生效**：DSH 的 `agent.model.select()` 语义是「从该 Agent 的下一个
  model step 起生效」。一个 step 内部的 retry 复用该 step 在 `agent/pre-step`
  阶段固定下来的模型路由，所以同一步里的重试仍会打向原来的模型商；切换后的
  模型在下一个 step / 下一个 turn 生效。插件不去绕过 DSH 的这个语义。
- **切换是持久的**：切换会作为 `model/selection` 事件写进会话日志，
  可以在会话里追溯，也可以随会话一起恢复。
- **不改动默认模型**：除非显式打开 `persistDefault`，插件只影响发生切换的
  那一个会话，不会改变 profile 的长期默认设置。
- **其他失败不受影响**：非额度类的失败（认证失败、上下文超限、网络错误等）
  一律交回 DSH 默认的重试链路处理。
- **阈值只覆盖已知模型商**：剩余量阈值依赖各家自己的额度接口，目前支持
  MiniMax 与 Codex。其余模型商仍然可以用「额度耗尽」信号切换，只是不会提前切。

## 本地安装

克隆仓库后，在 DSH 的插件管理中安装本地 bundle，目标填写 `file:/绝对路径/dsh-model-auto-switch`，再刷新 Web 页面。无需构建。

基础检查：`node --check index.js && node --check client.js`。

## 依赖

- DSH `>=0.2.0`
- 已注册至少两个可用的模型商路由（例如 `dsh-connect-minimaxcode` 与
  `dsh-codex-subscription` 提供的 `minimaxcode` 与 `openai-codex`）
- 想用「剩余量阈值」提前切换，还需要对应模型商的登录态可用（MiniMax 桌面端
  登录过 / Codex 已登录）
