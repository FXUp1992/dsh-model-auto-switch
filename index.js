/**
 * DSH 模型自动切换 —— 当当前模型商的额度（配额）快用完或用尽时，自动把会话切到备用模型商。
 *
 * 设计：首选自动识别，备用手动配置
 * -----------------------------------
 * 用户不需要配置「首选」。插件**自动识别当前正在使用的模型**，把它当作首选；
 * 用户只需要依次配置 **备选 1、备选 2、备选 3……**，每一项都**必须指定一个具体模型**：
 *
 * ```yaml
 * backups:
 *   - provider: openai-codex     # 备选 1：codex 的 gpt-6.2-sol
 *     model: gpt-6.2-sol
 *   - provider: anthropic        # 备选 2
 *     model: claude-sonnet-4
 * ```
 *
 * 切换顺序是「当前模型 → 备选 1 → 备选 2 → 备选 3 → …」。如果用户手动把会话切到了
 * 某个备选上，就从那里继续往下走；如果当前模型既不是识别到的首选、也不在任何备选里，
 * 则从**备选 1** 开始。
 *
 * 额度信号：两个来源
 * ------------------
 * 1. **失败信号（兜底，永远有效）**
 *    监听 DSH 的 `agent/request-error` 水瀑布事件。当一次模型请求因为额度耗尽而失败
 *    （DSH 归一化后的失败码 `QUOTA` / `ACCOUNT_QUOTA` / `QUOTA_EXCEEDED`）时接管这次
 *    恢复，切到下一个备选，并让失败的那一步原地重试。这一条对所有走 DSH LLM 适配器
 *    的模型商都有效，不需要为每家单独写正则。
 *
 * 2. **剩余量阈值（提前切换）**
 *    插件在 Host 侧定期读取当前模型商的额度余量；当余量低于用户设定的阈值时**提前**
 *    切换，不等额度彻底耗尽。例如 MiniMax 的 5 小时窗口剩余低于 2% 就切走。
 *
 *    阈值判定用的是**同一个「当前窗口」**，各家模型商的窗口定义不同：
 *    - MiniMax：`current_interval_used_percent` / `current_weekly_used_percent`
 *      （interval 窗口经实测正好是 5 小时）
 *    - Codex：`rate_limit.primary_window`（`limit_window_seconds: 18000`，也是 5 小时）
 *      与 `secondary_window`（7 天）
 *
 *    阈值默认对**主窗口**（MiniMax 的 interval / Codex 的 primary，即 5 小时窗口）
 *    生效；`thresholdWeekly` 可以另外给周窗口设一个阈值。
 *
 * 已知的 DSH 行为约束
 * --------------------
 * 一个 step 内部的 retry 复用该 step 在 `agent/pre-step` 阶段固定下来的
 * `modelSelection`，所以同一步里的重试仍然打向原来的模型商；切换后的模型会在
 * **下一个 step / 下一个 turn** 生效。这是 DSH 自身的语义（`agent.model.select()`
 * 文档写明「applies from the Agent's next model step」），插件不去绕过它。
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/**
 * 判定「额度耗尽」的失败码。
 *
 * `QUOTA` 与 `ACCOUNT_QUOTA` 是 DSH 的规范失败码（见 `@deepseek-ai/dsh-llm` 的
 * `LLM_FAILURE_CODES`）；`QUOTA_EXCEEDED` 是第三方适配器常直接透出的同义码，
 * 一并接受，避免某个适配器没走归一化就漏判。
 */
const QUOTA_FAILURE_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'QUOTA_EXCEEDED'])

/**
 * 一个备选模型：模型商路由名 + 该模型商使用的模型 id。
 *
 * 模型是**必填**的：备选必须落到一个具体模型，不能只写模型商。
 *
 * `model` 用 `default('')` 而不是直接 `z.string().min(1)`：schemastery 对缺失的键
 * 会直接放过（读到 undefined），而 `default('')` 会让「缺了 model」这一项也落到
 * `min(1)` 的校验上并报错——备选缺模型时必须让用户看见，而不是静默切到一个空模型。
 */
const Backup = z.object({
  /** 模型商路由名，例如 `openai-codex`、`anthropic`。 */
  provider: z.string().min(1),
  /** 该模型商使用的模型 id，例如 `gpt-6.2-sol`。 */
  model: z.string().min(1).default(''),
})

/**
 * 插件标识。cordis 的 loader 用它识别插件行，必须与 profile 里的 `name` 一致。
 */
export const name = 'dsh-model-auto-switch'

/**
 * 插件依赖的 Host 服务。
 *
 * `llm` 用来校验目标路由是否可用，`agents` 用来巡检活跃会话，
 * `agentDefaultModel` 用来在 `persistDefault` 打开时改写默认模型。
 */
export const inject = ['llm', 'agents', 'agentDefaultModel']

/**
 * 插件配置。
 *
 * 所有字段都声明为 volatile：volatile 字段可以被「设置」界面直接编辑，
 * 并且改动会就地生效（不需要重启插件）。普通配置项只能改 `cordis.patch.yml`，
 * 改动会触发插件重启。
 */
export const Config = z.object({
  /**
   * 有序的备用模型列表：备选 1、备选 2、备选 3……
   *
   * 每一项都必须指定一个具体模型。额度耗尽（或剩余量低于阈值）时，按这个顺序
   * 依次切换。首选不需要在这里配置——插件自动识别当前使用的模型。
   */
  backups: z.array(Backup).default([]).volatile(),
  sessionBackups: z.dict(z.array(Backup)).default({}).volatile(),

  /**
   * 主窗口（5 小时窗口）剩余量低于这个百分比就提前切换。
   *
   * `0` 表示不按剩余量切换，只等额度耗尽（失败信号）。默认 2，与用户的例子一致。
   */
  thresholdPercent: z.number().default(2).volatile(),

  /**
   * 周窗口剩余量低于这个百分比就提前切换。`0` 表示不对周窗口设阈值。
   */
  thresholdWeeklyPercent: z.number().default(0).volatile(),

  /**
   * 是否在切换后同时把「默认模型」也改成备用模型商（写回 profile 配置）。
   *
   * 打开后，后续新建的会话默认也会用备用模型商；关掉则只影响当前会话。
   * 默认关闭：自动切换属于故障转移，不应该悄悄改变用户的长期默认设置。
   */
  persistDefault: z.boolean().default(false).volatile(),

  /**
   * 同一个模型商在多少毫秒内不再重复触发切换（冷却）。
   * 避免上游刚刚重置额度时在两个模型商之间来回抖动。
   */
  cooldownMs: z.number().default(60_000).volatile(),

  /**
   * 多久检查一次剩余量（毫秒）。默认 60 秒。
   */
  quotaCheckIntervalMs: z.number().default(60_000).volatile(),

  /**
   * 是否在切换之前校验目标路由确实可用（模型商已注册、模型在目录中）。
   * 打开更稳妥；关闭则切换更快，但可能切到一个没配好的模型商。
   */
  verifyTarget: z.boolean().default(true).volatile(),

  /**
   * 可选的推理强度（reasoning effort）。留空表示跟随模型商/适配器的默认值。
   */
  reasoningEffort: z.string().volatile(),
})

/**
 * 插件在 Host 侧提供的服务。
 *
 * 对外暴露只读状态（当前模型、备用列表、最近一次切换原因），方便 UI 与排障使用；
 * 真正的切换动作由 `agent/request-error` 水瀑布与额度巡检完成。
 */
export class ModelAutoSwitch extends Service {
  /**
   * 构造插件服务。
   * @param {Context} ctx - Host 插件上下文。
   * @param {object} config - 插件配置，schema 默认值已由 Loader 套用。
   */
  constructor(ctx, config) {
    super(ctx, 'modelAutoSwitch')
    this.config = config
    /** 最近一次切换的记录。 @type {{ from: string, to: string, reason: string, at: number } | undefined} */
    this.lastSwitch = undefined
    /** 最近一次读到的额度余量。 @type {{ provider: string, remainingPercent: number, weeklyRemainingPercent: number | undefined, windowSeconds: number | undefined, at: number } | undefined} */
    this.lastQuota = undefined
    /** 当前会话正在使用的模型（由插件跟踪）。 @type {{ provider: string, model: string } | undefined} */
    this.currentModel = undefined
  }

  /**
   * 读取备用模型列表。
   * @returns {{ provider: string, model: string }[]} 一个新数组，顺序即切换顺序。
   */
  backups(sessionId) {
    const overrides = this.config.sessionBackups?.get() ?? {}
    const list = sessionId && Object.hasOwn(overrides, sessionId) ? overrides[sessionId] : this.config.backups.get()
    return list.map((backup) => ({ ...backup }))
  }

  /**
   * 找出当前模型在备用列表里的位置。
   *
   * 先按 provider+model 精确匹配，再退回按 provider 匹配；都没有则返回 -1。
   *
   * @param {string} provider - 当前使用的模型商路由名。
   * @param {string} model - 当前使用的模型 id。
   * @returns {number} 列表里的下标；不在列表中时为 -1。
   */
  indexOf(provider, model) {
    const backups = this.backups()
    const exact = backups.findIndex((backup) => backup.provider === provider && backup.model === model)
    if (exact >= 0) return exact
    return backups.findIndex((backup) => backup.provider === provider)
  }
}

/**
 * 判定一次模型请求失败是不是「额度耗尽」。
 * @param {{ code?: string } | undefined} failure - DSH 归一化后的失败事实。
 * @returns {boolean} 失败码属于额度类时为 true。
 */
function isQuotaFailure(failure) {
  const code = failure?.code
  return typeof code === 'string' && QUOTA_FAILURE_CODES.has(code)
}

/**
 * 读取 Agent 当前实际使用的模型。
 *
 * `agent.model.current()` 返回该会话投影里的选择：优先是尚未生效的 pending，
 * 其次是最近一次请求真正用过的 lastUsed，最后退回 Agent 自身的默认选项。
 *
 * @param {object} agent - DSH 的 Agent 实例。
 * @returns {{ provider: string, model: string } | undefined} 当前使用的模型；读取不到时为 undefined。
 */
function currentModelOf(agent) {
  try {
    const current = agent?.model?.current?.()
    if (current === undefined || current === null) return undefined
    if (typeof current.provider !== 'string' || typeof current.model !== 'string') return undefined
    return { provider: current.provider, model: current.model }
  } catch {
    return undefined
  }
}

/**
 * 按备用列表的顺序挑下一个目标。
 *
 * - 当前模型在列表里：取它的**下一项**（这就是「依次切换」）。
 * - 当前模型不在列表里：取**备选 1**（用户手动换了个没配置的模型商时的兜底）。
 *
 * @param {{ provider: string, model: string }[]} backups - 有序的备用列表。
 * @param {{ provider: string, model: string }} current - 当前正在使用的模型。
 * @returns {{ provider: string, model: string } | undefined} 选中的目标，没有可用目标时为 undefined。
 */
function pickNext(backups, current) {
  if (backups.length === 0) return undefined

  const exact = backups.findIndex((backup) => backup.provider === current.provider && backup.model === current.model)
  const index = exact >= 0 ? exact : backups.findIndex((backup) => backup.provider === current.provider)

  // 当前模型在列表里：走下一格。
  if (index >= 0) {
    const next = backups.slice(index + 1).find((backup) => backup.provider !== current.provider)
    return next === undefined ? undefined : { provider: next.provider, model: next.model }
  }

  // 当前模型不在列表里：退回备选 1。
  return { provider: backups[0].provider, model: backups[0].model }
}

/**
 * 校验目标路由是否真的可用。
 *
 * @param {Context} ctx - Host 插件上下文。
 * @param {{ provider: string, model: string }} target - 目标模型商与模型。
 * @param {boolean} enabled - 是否执行校验。
 * @returns {Promise<{ ok: boolean, reason?: string }>} 校验通过时 ok 为 true，否则带上原因。
 */
async function verifyTarget(ctx, target, enabled) {
  if (!enabled) return { ok: true }
  const llm = ctx.get('llm')
  if (llm === undefined) return { ok: false, reason: 'the llm service is not available' }
  try {
    // resolveCallConfig 会检查模型商已注册、模型在目录里、参数受支持，
    // 并在适配器上解析默认的输出上限等控制项。
    await llm.resolveCallConfig({ provider: target.provider, model: target.model })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 读取 MiniMax 桌面端保存的 OAuth 凭据。
 *
 * MiniMax 桌面端把自己的登录态写在 `<HOME>/.minimax/auth/prod/<region>/mcode-public/auth.json`，
 * 额度接口认的是这个 access token（不是 DSH 里配置的 API secret key）。
 *
 * @param {string} region - 区域，`cn` 或 `global`。
 * @returns {Promise<string | undefined} access token；读不到时为 undefined。
 */
async function readMiniMaxToken(region) {
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')
  const { readFile } = await import('node:fs/promises')
  const dataDir = process.env.MINIMAX_DATA_DIR ?? process.env.MAVIS_DATA_DIR ?? join(homedir(), '.minimax')
  const path = join(dataDir, 'auth', 'prod', region, 'mcode-public', 'auth.json')
  try {
    const text = await readFile(path, 'utf8')
    const document = JSON.parse(text)
    const records = document?.records
    if (records === undefined || records === null) return undefined
    const first = Object.values(records)[0]
    const token = first?.accessToken
    return typeof token === 'string' && token.length > 0 ? token : undefined
  } catch {
    return undefined
  }
}

/**
 * 读取 MiniMax 的额度余量。
 *
 * 走 MiniMax 桌面端自己的额度接口 `token_plan/remains_percent`，
 * 取 `model_remains` 里 `model_name === 'general'` 那一项：
 * - `current_interval_used_percent`：5 小时窗口的**已用**百分比
 * - `current_weekly_used_percent`：周窗口的已用百分比
 * - `current_interval_status === 3`：不限量
 *
 * @param {string} region - 区域，`cn` 或 `global`。
 * @returns {Promise<QuotaReading | undefined} 读到的余量；读不到时为 undefined。
 */
async function readMiniMaxQuota(region) {
  const token = await readMiniMaxToken(region)
  if (token === undefined) return undefined

  const hosts = region === 'global'
    ? ['https://api.minimax.io', 'https://www.minimax.io']
    : ['https://api.minimaxi.com', 'https://www.minimaxi.com']

  for (const host of hosts) {
    try {
      const response = await fetch(
        `${host}/backend/account/token_plan/remains_percent?business=Agent&device_platform=desktop`,
        { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } },
      )
      if (!response.ok) continue
      const payload = await response.json()
      const rows = payload?.model_remains
      if (!Array.isArray(rows)) continue
      const general = rows.find((row) => row?.model_name === 'general') ?? rows[0]
      if (general === undefined) continue

      const used = percentOf(general.current_interval_used_percent)
      if (used === undefined) continue
      const weeklyUsed = percentOf(general.current_weekly_used_percent)
      const windowSeconds = windowLengthSeconds(general.start_time, general.end_time)
      // status 3 = 不限量，没必要因为「剩余量」去切换。
      if (general.current_interval_status === 3) return undefined
      return {
        remainingPercent: Math.max(0, 100 - used),
        weeklyRemainingPercent: weeklyUsed === undefined ? undefined : Math.max(0, 100 - weeklyUsed),
        windowSeconds,
      }
    } catch {
      // 瞬时网络抖动：同一个 host 再试一次，再不行就换下一个 host。
      try {
        const response = await fetch(
          `${host}/backend/account/token_plan/remains_percent?business=Agent&device_platform=desktop`,
          { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } },
        )
        if (!response.ok) continue
        const payload = await response.json()
        const rows = payload?.model_remains
        if (!Array.isArray(rows)) continue
        const general = rows.find((row) => row?.model_name === 'general') ?? rows[0]
        if (general === undefined) continue
        const used = percentOf(general.current_interval_used_percent)
        if (used === undefined) continue
        const weeklyUsed = percentOf(general.current_weekly_used_percent)
        if (general.current_interval_status === 3) return undefined
        return {
          remainingPercent: Math.max(0, 100 - used),
          weeklyRemainingPercent: weeklyUsed === undefined ? undefined : Math.max(0, 100 - weeklyUsed),
          windowSeconds: windowLengthSeconds(general.start_time, general.end_time),
        }
      } catch {
        // 试下一个 host。
      }
    }
  }
  return undefined
}

/**
 * 读取 Codex（ChatGPT 订阅）的 OAuth access token。
 *
 * Codex 的凭据有两个存放位置，优先级跟 Codex 插件自己一致：
 * 1. 多账号保险库 `codex-subscription/accounts` 里的**当前账号**（多账号模式下启用）；
 * 2. 旧的单值引用 `OPENAI_CODEX_SUBSCRIPTION_OAUTH`。
 *
 * @param {Context} ctx - Host 插件上下文。
 * @returns {Promise<string | undefined} access token；读不到时为 undefined。
 */
async function readCodexToken(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined) return undefined

  // 1) 多账号保险库：payload.accounts 里 id === payload.activeId 的那一个。
  try {
    if (typeof credentials.readRecord === 'function') {
      const record = await credentials.readRecord('codex-subscription/accounts')
      const payload = record?.payload
      if (payload !== undefined && payload !== null) {
        const accounts = Array.isArray(payload.accounts) ? payload.accounts : []
        const active = accounts.find((account) => account?.id === payload.activeId)
          ?? accounts.find((account) => account?.credential?.access !== undefined)
        const access = active?.credential?.access
        if (typeof access === 'string' && access.length > 0) return access
      }
    }
  } catch {
    // 保险库不可用就退回单值引用。
  }

  // 2) 单值引用：存的是一整段 JSON，取其中的 access。
  try {
    const resolved = await credentials.resolve('OPENAI_CODEX_SUBSCRIPTION_OAUTH')
    const raw = resolved?.value
    if (typeof raw !== 'string' || raw.length === 0) return undefined
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed?.access === 'string' && parsed.access.length > 0) return parsed.access
    } catch {
      // 不是 JSON，就当它本身就是 token。
    }
    return raw
  } catch {
    return undefined
  }
}

/**
 * 读取 Codex（ChatGPT 订阅）的额度余量。
 *
 * 用 OAuth access token 请求 ChatGPT 的用量接口，
 * 取 `rate_limit.primary_window`（5 小时窗口）与 `secondary_window`（周窗口）。
 *
 * @param {Context} ctx - Host 插件上下文。
 * @returns {Promise<QuotaReading | undefined} 读到的余量；读不到时为 undefined。
 */
async function readCodexQuota(ctx) {
  const access = await readCodexToken(ctx)
  if (access === undefined) return undefined

  // chatgpt.com 偶尔会把 TLS 连接掐断（UND_ERR_SOCKET / ECONNRESET）。
  // 一次瞬时抖动不该让整轮巡检丢掉这个信号，所以失败时重试一次。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
        headers: {
          authorization: `Bearer ${access}`,
          accept: 'application/json',
          'user-agent': 'codex_cli_rs/0.0.0',
        },
      })
      if (!response.ok) return undefined
      const payload = await response.json()
      const rateLimit = payload?.rate_limit
      const primary = rateLimit?.primary_window
      if (primary === undefined || primary === null) return undefined
      const used = typeof primary.used_percent === 'number' ? primary.used_percent : percentOf(primary.used_percent)
      if (used === undefined) return undefined
      const secondary = rateLimit?.secondary_window
      const secondaryUsed = secondary === undefined || secondary === null
        ? undefined
        : (typeof secondary.used_percent === 'number' ? secondary.used_percent : percentOf(secondary.used_percent))
      return {
        remainingPercent: Math.max(0, 100 - used),
        weeklyRemainingPercent: secondaryUsed === undefined ? undefined : Math.max(0, 100 - secondaryUsed),
        windowSeconds: typeof primary.limit_window_seconds === 'number' ? primary.limit_window_seconds : undefined,
      }
    } catch {
      // 第一次失败：再试一次。第二次还失败就放弃这一轮。
      if (attempt === 1) return undefined
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  return undefined
}

/**
 * 解析 "16%" / "16" 这类百分比写法。
 * @param {unknown} value - 原始值。
 * @returns {number | undefined} 0..100 的数字；解析不出来时为 undefined。
 */
function percentOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const parsed = Number.parseFloat(value.replace('%', '').trim())
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 由窗口的起止时间算出窗口长度（秒）。
 * @param {unknown} start - 起始时间戳（毫秒）。
 * @param {unknown} end - 结束时间戳（毫秒）。
 * @returns {number | undefined} 窗口秒数；算不出来时为 undefined。
 */
function windowLengthSeconds(start, end) {
  if (typeof start !== 'number' || typeof end !== 'number') return undefined
  const seconds = (end - start) / 1000
  return seconds > 0 ? seconds : undefined
}

/**
 * 插件入口。
 *
 * @param {Context} ctx - Host 插件上下文。
 * @param {object} config - 插件配置，schema 默认值已由 Loader 套用。
 */
export function apply(ctx, config) {
  const service = new ModelAutoSwitch(ctx, config)

  // 每个模型商一份冷却状态：某个模型商刚判定为额度耗尽后，不马上再切一次。
  const cooldownUntil = new Map()

  /**
   * 切换到下一个备选。
   *
   * @param {object} agent - DSH 的 Agent 实例。
   * @param {{ provider: string, model: string }} current - 当前使用的模型。
   * @param {string} reason - 切换原因，写进日志。
   * @returns {Promise<boolean>} 切换成功时为 true。
   */
  async function switchToNext(agent, current, reason) {
    const now = Date.now()
    const until = cooldownUntil.get(JSON.stringify([agent.id, current.provider]))
    if (until !== undefined && now < until) return false

    const backups = service.backups(agent.id)
    const target = pickNext(backups, current)
    if (target === undefined) return false

    // 目标校验：模型商必须已注册、模型必须在该模型商的目录里。
    const verified = await verifyTarget(ctx, target, config.verifyTarget.get())
    if (!verified.ok) {
      ctx.logger.warn(
        `model-auto-switch: fallback ${target.provider}/${target.model} is unavailable (${verified.reason}); keeping ${current.provider}`,
      )
      return false
    }

    // 冷却记在「被放弃的模型商」上：额度耗尽的信号来自它，
    // 冷却窗口内不再因为同一个失败重复切换。
    cooldownUntil.set(JSON.stringify([agent.id, current.provider]), now + config.cooldownMs.get())

    const effort = config.reasoningEffort.get()
    const selection = {
      provider: target.provider,
      model: target.model,
      ...effort === undefined || effort.length === 0 ? {} : { reasoningEffort: effort },
    }

    // 记录切换（写入会话日志，下一个 model step 起生效）。
    try {
      agent.model.select(selection)
    } catch (error) {
      // 切换写不进去时不要吞掉原始错误：交回默认链路，让它按原样失败。
      ctx.logger.warn(
        `model-auto-switch: could not switch ${current.provider} -> ${target.provider}: ${String(error)}`,
      )
      return false
    }

    service.lastSwitch = { from: current.provider, to: target.provider, reason, at: now }
    service.currentModel = { provider: target.provider, model: target.model }
    ctx.logger.info(
      `model-auto-switch: ${current.provider} ${reason}, switching to ${target.provider}/${target.model}`,
    )

    // 可选：同时把 profile 的默认模型也改成备用模型商。
    if (config.persistDefault.get()) {
      const defaultModel = ctx.get('agentDefaultModel')
      if (defaultModel !== undefined) {
        void defaultModel.saveSelection(selection).catch((error) => {
          ctx.logger.warn(
            `model-auto-switch: switched the session but could not save the default model: ${String(error)}`,
          )
        })
      }
    }
    return true
  }

  const disposeListener = ctx.on(
    'agent/request-error',
    async (payload, next) => {
      // 只接管额度耗尽；其他失败一律交回默认链路（llm-retry 等插件照常工作）。
      if (!isQuotaFailure(payload.failure)) return next()

      // 失败这一步实际使用的模型：它才是「现在这一格」。
      const current = currentModelOf(payload.agent) ?? { provider: payload.provider, model: '' }
      const switched = await switchToNext(payload.agent, current, 'is out of quota')
      if (!switched) return next()

      // 让失败的那一步原地重试。本次 turn 因此不会因为额度耗尽直接报错。
      return { kind: 'retry' }
    },
    true,
  )

  ctx.effect(() => () => {
    disposeListener()
    cooldownUntil.clear()
  }, 'model-auto-switch: listener and cooldown state')

  // 清理过期冷却条目，避免长时间运行后 Map 无限增长。
  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const [key, until] of cooldownUntil) {
        if (now >= until) cooldownUntil.delete(key)
      }
    }, 60_000)
    return () => clearInterval(timer)
  }, 'model-auto-switch: cooldown sweeper')

  // ---- 剩余量巡检：低于阈值就提前切换 --------------------------------------
  //
  // 巡检需要拿到当前活跃的 Agent。DSH 的 `agents` 服务（`ctx.get('agents')`）
  // 提供 `list()`，返回所有活跃 Agent（注册顺序）。
  /**
   * 列出当前所有活跃的 Agent。
   * @returns {object[]} 活跃 Agent 列表。
   */
  function liveAgents() {
    const service = ctx.get('agents')
    if (service === undefined) return []
    try {
      const list = service.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  /**
   * 读取某个模型商的额度余量。
   *
   * @param {string} provider - 模型商路由名。
   * @returns {Promise<QuotaReading | undefined} 读到的余量；该模型商不支持或读不到时为 undefined。
   */
  async function readQuota(provider) {
    if (provider === 'minimaxcode') return readMiniMaxQuota('cn')
    if (provider === 'openai-codex') return readCodexQuota(ctx)
    return undefined
  }

  // 巡检循环：定期读额度，低于阈值就切换。
  const sweep = async () => {
    const threshold = config.thresholdPercent.get()
    const weeklyThreshold = config.thresholdWeeklyPercent.get()
    if (threshold <= 0 && weeklyThreshold <= 0) return

    for (const agent of liveAgents()) {
      if (service.backups(agent.id).length === 0) continue
      const current = currentModelOf(agent)
      if (current === undefined) continue
      const reading = await readQuota(current.provider)
      if (reading === undefined) continue

      service.lastQuota = {
        provider: current.provider,
        remainingPercent: reading.remainingPercent,
        weeklyRemainingPercent: reading.weeklyRemainingPercent,
        windowSeconds: reading.windowSeconds,
        at: Date.now(),
      }

      const mainLow = threshold > 0 && reading.remainingPercent <= threshold
      const weeklyLow = weeklyThreshold > 0
        && reading.weeklyRemainingPercent !== undefined
        && reading.weeklyRemainingPercent <= weeklyThreshold
      if (!mainLow && !weeklyLow) continue

      const reason = mainLow
        ? `remaining quota ${reading.remainingPercent.toFixed(1)}% <= ${threshold}%`
        : `weekly remaining quota ${reading.weeklyRemainingPercent?.toFixed(1)}% <= ${weeklyThreshold}%`
      await switchToNext(agent, current, reason)
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      void sweep().catch(() => {})
    }, Math.max(5_000, config.quotaCheckIntervalMs.get()))
    return () => clearInterval(timer)
  }, 'model-auto-switch: quota sweeper')

  // 首次也跑一次。
  void sweep().catch(() => {})
}
