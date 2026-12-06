/**
 * DSH 模型自动切换 —— 浏览器端（Web GUI）。
 *
 * 两个入口，一套编辑器
 * --------------------
 * 1. **输入框里的小图标**：注册在 `conversation.input.right` 插槽里。DSH 的输入框
 *    把这个插槽渲染在模型名称按钮的**左边**（`InputBar.tsx`：先
 *    `renderSlot('conversation.input.right')`，后 `renderSlot('conversation.input.model')`），
 *    所以图标正好显示在模型名称前面。点它弹出一个浮层，里面就是路由链编辑器。
 * 2. **设置页**：`settings.section` 里的一格，显示同一个路由链编辑器。
 *
 * 首选自动识别，备选手动配置
 * --------------------------
 * 用户**不需要**配置首选：插件自动识别当前正在使用的模型，把它当作首选。
 * 用户只需要依次配置 **备选 1、备选 2、备选 3……**，每一项都**必须指定一个具体模型**：
 *
 * ```yaml
 * backups:
 *   - provider: openai-codex     # 备选 1
 *     model: gpt-6.2-sol
 *   - provider: anthropic        # 备选 2
 *     model: claude-sonnet-4
 * ```
 *
 * 切换顺序是「当前模型 → 备选 1 → 备选 2 → 备选 3 → …」。如果用户手动把会话切到了
 * 某个备选上，就从那里继续往下走。
 *
 * 剩余量阈值
 * ----------
 * 还可以设置「剩余量低于多少就提前切换」：主窗口（5 小时窗口）默认低于 2% 就切，
 * 避免等到额度彻底耗尽才反应。
 *
 * 数据与写入
 * ----------
 * 状态放在自有的 store 里，通过 slot 的 `hooks.snapshot` 交给渲染器：渲染器把它变成
 * `useSnapshot` 这个 prop，组件因此能在数据变化时重新渲染。（`inject` 返回的对象会被
 * 渲染器缓存、只求值一次，所以会变的数据不能放在 `inject` 里；`hooks.snapshot` 才是
 * 活数据的通道。）
 *
 * 所有写入都走 `ctx.configForms.get(命名空间)`：这是 DSH 设置界面自己的写入通道，
 * 由 Host 校验并持久化到 profile 的 patch 层，本插件不自己碰配置文件。
 *
 * 组件只使用 React 与原生 HTML 元素，不 import 任何 Harness 客户端包：
 * `dsh.client.inject` 里的条目只负责排序激活顺序。
 */

window.__ModuleLoader__.load({
  id: 'dsh-model-auto-switch',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    /** 本插件在 profile 里的配置条目 id，也是设置界面的命名空间。 */
    const NAMESPACE = 'model-auto-switch'

    /** 本插件的文案命名空间。 */
    const NS = 'settings.modelAutoSwitch'

    /** 文案字典。key 与 t() 的调用一一对应。 */
    const en = {
      nav: 'Model auto switch',
      title: 'Model auto switch',
      intro: 'The current model is detected automatically and used as the preferred one. When its quota runs out — or its remaining quota drops below the threshold — the session moves to the next backup and retries the failed step.',
      backups: 'Backups',
      backupsHint: 'Backups are tried in order. Each one must name a concrete model. The detected current model is the preferred entry; the first backup takes over when it runs out.',
      backupsEmpty: 'No backup configured yet. A quota exhaustion ends the step as an error.',
      sessionCustom: 'Custom for this conversation',
      sessionInherited: 'Using defaults · edits apply only here',
      sessionReset: 'Use defaults',
      globalDefaults: 'Default backups for conversations',
      current: 'In use now',
      currentUnknown: 'Unknown',
      currentHint: 'Detected from the session: this is the preferred entry. When its quota runs out, the first backup takes over.',
      preferred: 'Preferred',
      backup: 'Backup',
      backupIndex: (index) => `Backup ${index}`,
      addBackup: 'Add a backup',
      remove: 'Remove',
      moveUp: 'Move up',
      moveDown: 'Move down',
      options: 'Options',
      failover: 'Failover rules',
      failoverHint: 'When the current model runs out of quota, the session moves to the next backup and retries the failed step.',
      threshold: 'Switch when remaining quota is below (%)',
      thresholdHint: 'The main window (5 hours for MiniMax and Codex). 0 waits for the quota to run out instead of switching early.',
      thresholdWeekly: 'Weekly window threshold (%)',
      thresholdWeeklyHint: 'Leave at 0 to only watch the main window.',
      persistDefault: 'Also save the backup as the default model',
      persistDefaultHint: 'Off by default: a failover should not quietly change your long-term default.',
      cooldown: 'Cooldown (seconds)',
      cooldownHint: 'How long a provider stays excluded after its quota runs out.',
      verifyTarget: 'Verify the target before switching',
      verifyTargetHint: 'Checks that the backup provider and model are actually available.',
      loadFailed: 'Could not read the model catalog',
      noProviders: 'No model provider is registered yet.',
      saving: 'Saving…',
      saveFailed: 'Could not save',
      chooseModel: 'Choose a model…',
      modelPlaceholder: 'Type a model id',
      pickProvider: 'Choose a provider…',
      openSettings: 'Model auto switch settings',
      iconLabel: 'Model auto switch',
      iconStatus: (position, total) => `Model auto switch · backup ${position}/${total}`,
      noBackups: 'No backups',
      route: 'Route',
      routeHint: 'The session travels from the detected model down this list.',
      close: 'Close',
    }

    const zh = {
      nav: '模型自动切换',
      title: '模型自动切换',
      intro: '自动识别当前使用的模型作为首选。它的额度耗尽——或剩余量低于阈值——时，会话切到下一个备选并重试失败的那一步。',
      backups: '备选模型',
      backupsHint: '备选按顺序生效，每一项都要指定一个具体模型。当前识别到的模型就是首选；它额度耗尽时由备选 1 顶上。',
      backupsEmpty: '还没有配置备选。额度耗尽时该步骤会直接报错结束。',
      sessionCustom: '本对话自定义',
      sessionInherited: '继承默认备选 · 修改仅作用于本对话',
      sessionReset: '恢复默认',
      globalDefaults: '对话默认备选',
      current: '当前使用',
      currentUnknown: '未知',
      currentHint: '从会话里识别到的：这就是首选，它额度耗尽时由备选 1 顶上。',
      preferred: '首选',
      backup: '备选',
      backupIndex: (index) => `备选 ${index}`,
      addBackup: '添加备选',
      remove: '移除',
      moveUp: '上移',
      moveDown: '下移',
      options: '选项',
      failover: '故障转移规则',
      failoverHint: '当前模型额度耗尽时，会话顺着下面的备选列表往下走，并重试失败的那一步。',
      threshold: '剩余量低于（%）就切换',
      thresholdHint: '针对主窗口（MiniMax 与 Codex 的 5 小时窗口）。填 0 表示不提前切换，等额度耗尽才切。',
      thresholdWeekly: '周窗口阈值（%）',
      thresholdWeeklyHint: '保持 0 表示只看主窗口。',
      persistDefault: '同时把备选模型保存为默认模型',
      persistDefaultHint: '默认关闭：故障转移不应该悄悄改变你的长期默认设置。',
      cooldown: '冷却时间（秒）',
      cooldownHint: '某个模型商额度耗尽后，多久之内不再切回它。',
      verifyTarget: '切换前校验目标',
      verifyTargetHint: '检查备选的模型商与模型确实可用。',
      loadFailed: '读取模型目录失败',
      noProviders: '还没有注册任何模型商。',
      saving: '保存中…',
      saveFailed: '保存失败',
      chooseModel: '选择模型…',
      modelPlaceholder: '输入模型 id',
      pickProvider: '选择模型商…',
      openSettings: '模型自动切换设置',
      iconLabel: '模型自动切换',
      iconStatus: (position, total) => `模型自动切换 · 备选 ${position}/${total}`,
      noBackups: '无备选',
      route: '路由链',
      routeHint: '会话会从识别到的当前模型，沿这张表依次往下走。',
      close: '关闭',
    }

    /**
     * 页面自己的状态容器。
     *
     * 它实现一个最小可观察对象（getSnapshot / subscribe），交给渲染器变成
     * `useSnapshot`；同时它持有对配置表单的引用，读写都经过设置界面的通道。
     */
    class AutoSwitchStore {
      constructor(ctx, form) {
        this.ctx = ctx
        this.form = form
        this.listeners = new Set()
        this.state = {
          status: 'loading',
          error: null,
          catalog: null,
          saving: false,
          sessionCurrent: null,
        }
        this.formSnapshot = form.getSnapshot()
        this.formUnsubscribe = form.subscribe(() => {
          this.formSnapshot = form.getSnapshot()
          this.publish()
        })
      }

      /** 当前快照。 */
      getSnapshot = () => this.state

      /** 订阅快照变化。 */
      subscribe = (listener) => {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      }

      /** 通知订阅者。 */
      publish() {
        for (const listener of this.listeners) listener()
      }

      /** 合并一段新状态并通知订阅者。 */
      setState(patch) {
        this.state = { ...this.state, ...patch }
        this.publish()
      }

      /** 配置表单的当前值。 */
      config() {
        return this.formSnapshot.value ?? {}
      }

      /**
       * 订阅某个会话的「当前模型」。
       *
       * `modelCatalog()` 返回的 `default` 是部署默认模型，不是会话真正在用的模型；
       * 会话模型由客户端的 `modelDirectories` 服务持有（输入框下方的模型名就是它
       * 渲染的）。这里订阅它的快照，随会话切换模型同步更新。
       *
       * @param {string} sessionId - 会话 id。
       * @returns {() => void} 取消订阅的函数。
       */
      watchSession(sessionId) {
        const resolver = this.ctx.modelDirectories
        if (resolver === undefined || sessionId === undefined) return () => {}
        let directory
        try {
          directory = resolver.directoryFor(sessionId)
        } catch (error) {
          return () => {}
        }
        const apply = () => {
          const current = directory.store.getSnapshot().current ?? null
          this.setState({ sessionCurrents: { ...this.state.sessionCurrents, [sessionId]: current } })
        }
        apply()
        const unsubscribe = directory.store.subscribe(apply)
        return () => { unsubscribe() }
      }

      /** 读取模型目录。 */
      async load() {
        this.setState({ status: 'loading', error: null })
        try {
          const response = await this.ctx.remote.session.modelCatalog()
          if (!response.ok) {
            this.setState({ status: 'error', error: response.error.message })
            return
          }
          this.setState({ status: 'ready', catalog: response.value, error: null })
        } catch (error) {
          this.setState({
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      /** 通过设置界面的写入通道提交一次字段变更。 */
      async write(ops) {
        this.setState({ saving: true, error: null })
        try {
          const accepted = await this.form.mutate(ops)
          if (!accepted) this.setState({ error: 'the host refused the change' })
          return accepted
        } catch (error) {
          this.setState({ error: error instanceof Error ? error.message : String(error) })
          return false
        } finally {
          this.setState({ saving: false })
        }
      }

      /** 释放订阅。 */
      dispose() {
        this.formUnsubscribe()
        this.listeners.clear()
      }
    }

    /** 一个带主题色的下拉选择。 */
    function Select(props) {
      const { value, options, onChange, disabled, placeholder, label } = props
      return h(
        'select',
        {
          className: 'mas-select',
          value: value ?? '',
          disabled,
          'aria-label': label,
          onChange: (event) => onChange(event.target.value),
        },
        h('option', { value: '', disabled: true }, placeholder ?? ''),
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      )
    }

    /**
     * 把备选列表移动一位。
     * @param {object[]} list - 备选列表。
     * @param {number} index - 移动的项下标。
     * @param {number} delta - 位移（-1 上移，+1 下移）。
     * @returns {object[]} 移动后的新数组；越界时返回原数组。
     */
    function move(list, index, delta) {
      const next = [...list]
      const target = index + delta
      if (target < 0 || target >= next.length) return list
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      return next
    }

    /**
     * 序号圆点：路由链的顺序锚点。
     *
     * @param {object} props - 组件属性。
     * @returns {React.ReactElement} 序号元素。
     */
    function StepBadge(props) {
      const { tone, children } = props
      const suffix = tone === 'current' ? ' mas-step-current'
        : tone === 'muted' ? ' mas-step-muted'
        : tone === 'plus' ? ' mas-step-plus'
        : ''
      return h('span', { className: `mas-step${suffix}` }, children)
    }

    /**
     * 路由链：当前模型 + 备选，串成一条从上到下的链。
     *
     * 顶部一行是「当前使用」——会话此刻真正在用的模型（从会话的模型目录读，
     * 不是部署默认值）。下面是备选，每条一行：序号 + 模型商 + 模型 + 操作。
     *
     * @param {object} props - 组件属性。
     * @returns {React.ReactElement} 路由链。
     */
    function RouteChain(props) {
      const { t, store, useSnapshot, current, sessionId } = props

      const state = useSnapshot((snapshot) => snapshot)
      const config = store.config()
      const overrides = config.sessionBackups ?? {}
      const customized = Boolean(sessionId && Object.hasOwn(overrides, sessionId))
      const backups = (customized ? overrides[sessionId] : config.backups) ?? []
      const path = sessionId ? ['sessionBackups', sessionId] : ['backups']

      const groups = useMemo(() => state.catalog?.groups ?? [], [state.catalog])

      const writeBackups = (next) => {
        if (!state.saving) void store.write([{ op: 'set', path, value: next }])
      }

      const modelsFor = useCallback(
        (providerId) => groups.find((group) => group.id === providerId)?.models ?? [],
        [groups],
      )

      const groupName = useCallback(
        (id) => groups.find((group) => group.id === id)?.name ?? id,
        [groups],
      )

      // 目录里还没有的模型商也列出来（可能没登录或没装对应插件），
      // 用户仍然可以手填模型 id。
      const knownProviders = useMemo(() => {
        const known = groups.filter((group) => backups.some((backup) => backup.provider === group.id))
        const extra = backups
          .filter((backup) => !groups.some((group) => group.id === backup.provider))
          .map((backup) => ({ id: backup.provider, name: backup.provider, models: [] }))
        return [...known, ...extra]
      }, [groups, backups])

      // 当前会话正在用的模型商不能同时当备选 —— 备一个同商的模型没意义，
      // 额度还是同一个池子。所以它从「可添加的模型商」里排除掉。
      const currentProvider = current?.provider ?? null

      const unusedProviders = useMemo(
        () => groups.filter(
          (group) => !backups.some((backup) => backup.provider === group.id)
            && group.id !== currentProvider,
        ),
        [groups, backups, currentProvider],
      )

      const update = useCallback(
        (index, patch) => {
          writeBackups(backups.map((backup, i) => (i === index ? { ...backup, ...patch } : backup)))
        },
        [backups, writeBackups],
      )

      // 换模型商时，之前选的模型 id 未必在新模型商里存在，清掉它让用户重选。
      const changeProvider = useCallback(
        (index, provider) => {
          const first = modelsFor(provider)[0]
          update(index, { provider, model: first?.id ?? '' })
        },
        [modelsFor, update],
      )

      const isCurrentBackup = (backup) => current !== null
        && current.provider === backup.provider
        && current.model === backup.model

      return h(
        'div',
        { className: 'mas-chain' },
        sessionId ? h('div', { className: 'mas-actions' },
          h('small', null, t(customized ? 'sessionCustom' : 'sessionInherited')),
          customized ? h('button', { type: 'button', className: 'mas-button', disabled: state.saving,
            onClick: () => void store.write([{ op: 'unset', path }]) }, t('sessionReset')) : null,
        ) : h('small', null, t('globalDefaults')),
        // 当前使用：会话此刻真正在跑的模型。
        h(
          'div',
          { className: 'mas-now' },
          h('span', { className: 'mas-now-dot' }),
          h(
            'span',
            { className: 'mas-now-name' },
            current === null
              ? t('currentUnknown')
              : `${groupName(current.provider)} · ${current.model}`,
          ),
          h('span', { className: 'mas-now-tag' }, t('current')),
        ),

        backups.length === 0
          ? h('p', { className: 'mas-empty' }, t('backupsEmpty'))
          : h(
              'ol',
              { className: 'mas-rows' },
              backups.map((backup, index) => {
                const available = modelsFor(backup.provider)
                const active = isCurrentBackup(backup)
                return h(
                  'li',
                  { key: `${backup.provider}#${index}`, className: 'mas-row' },
                  h(
                    'span',
                    { className: active ? 'mas-step mas-step-current' : 'mas-step' },
                    String(index + 1),
                  ),
                  h(
                    'select',
                    {
                      className: 'mas-select mas-select-provider',
                      value: backup.provider,
                      'aria-label': `${t('backupIndex')(index + 1)} ${t('pickProvider')}`,
                      onChange: (event) => changeProvider(index, event.target.value),
                    },
                    // 当前会话正在用的模型商不能出现在备选里（同一个额度池，备了也没用）。
                    // 已经配了同商备选的行要保留它自己的选项，否则下拉会变空。
                    knownProviders
                      .filter((group) => group.id !== currentProvider || group.id === backup.provider)
                      .map((group) => h(
                        'option',
                        { key: group.id, value: group.id },
                        group.name,
                      )),
                  ),
                  available.length > 0
                    ? h(
                        'select',
                        {
                          className: 'mas-select mas-select-model',
                          value: backup.model,
                          'aria-label': `${groupName(backup.provider)} ${t('chooseModel')}`,
                          onChange: (event) => update(index, { model: event.target.value }),
                        },
                        available.map((model) => h(
                          'option',
                          { key: model.id, value: model.id },
                          model.name === model.id ? model.id : model.name,
                        )),
                      )
                    : h('input', {
                      className: 'mas-input mas-input-model',
                      value: backup.model,
                      placeholder: t('modelPlaceholder'),
                      'aria-label': `${groupName(backup.provider)} ${t('chooseModel')}`,
                      onChange: (event) => update(index, { model: event.target.value }),
                    }),
                  h(
                    'span',
                    { className: 'mas-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'mas-button mas-icon-btn',
                        disabled: index === 0,
                        'aria-label': t('moveUp'),
                        title: t('moveUp'),
                        onClick: () => writeBackups(move(backups, index, -1)),
                      },
                      '↑',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'mas-button mas-icon-btn',
                        disabled: index === backups.length - 1,
                        'aria-label': t('moveDown'),
                        title: t('moveDown'),
                        onClick: () => writeBackups(move(backups, index, 1)),
                      },
                      '↓',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'mas-button mas-icon-btn mas-danger',
                        'aria-label': t('remove'),
                        title: t('remove'),
                        onClick: () => writeBackups(backups.filter((_, i) => i !== index)),
                      },
                      '×',
                    ),
                  ),
                )
              }),
            ),

        unusedProviders.length > 0
          ? h(
              'div',
              { className: 'mas-add' },
              h(
                'select',
                {
                  className: 'mas-select',
                  value: '',
                  'aria-label': t('addBackup'),
                  onChange: (event) => {
                    const chosen = event.target.value
                    if (!chosen) return
                    const first = modelsFor(chosen)[0]
                    writeBackups([...backups, { provider: chosen, model: first?.id ?? '' }])
                    event.target.value = ''
                  },
                },
                h('option', { value: '' }, t('addBackup')),
                unusedProviders.map((group) => h('option', { key: group.id, value: group.id }, group.name)),
              ),
            )
          : null,
      )
    }

    /**
     * 故障转移规则：阈值、冷却、开关。
     *
     * 每个规则一行：左边标题+说明，右边控件。窄屏时控件折到下一行。
     *
     * @param {object} props - 组件属性。
     * @returns {React.ReactElement} 规则列表。
     */
    function FailoverRules(props) {
      const { t, store, useSnapshot } = props
      const state = useSnapshot((snapshot) => snapshot)
      const config = store.config()

      const writeField = useCallback(
        (field, next) => { void store.write([{ op: 'set', path: [field], value: next }]) },
        [store],
      )

      const numberField = (field, value, options) => h(
        'div',
        { className: 'mas-number' },
        h('input', {
          type: 'number',
          className: 'mas-input mas-input-number',
          min: String(options.min),
          ...(options.max === undefined ? {} : { max: String(options.max) }),
          step: String(options.step),
          value: String(value),
          'aria-label': options.label,
          onChange: (event) => {
            const next = Number(event.target.value)
            if (!Number.isFinite(next) || next < options.min) return
            writeField(field, next)
          },
        }),
        h('span', { className: 'mas-unit' }, options.unit),
      )

      const checkField = (field, value, label, hint) => h(
        'div',
        { className: 'mas-rule mas-rule-check' },
        h(
          'label',
          { className: 'mas-check' },
          h('input', {
            type: 'checkbox',
            checked: value,
            onChange: (event) => writeField(field, event.target.checked),
          }),
          h('span', { className: 'mas-option-title' }, label),
        ),
        h('p', { className: 'mas-hint' }, hint),
      )

      return h(
        'div',
        { className: 'mas-rules' },
        h(
          'div',
          { className: 'mas-rule' },
          h(
            'div',
            { className: 'mas-rule-main' },
            h('span', { className: 'mas-rule-title' }, t('threshold')),
            h('p', { className: 'mas-hint' }, t('thresholdHint')),
          ),
          numberField('thresholdPercent', config.thresholdPercent ?? 2, {
            min: 0, max: 100, step: 0.5, unit: '%', label: t('threshold'),
          }),
        ),
        h(
          'div',
          { className: 'mas-rule' },
          h(
            'div',
            { className: 'mas-rule-main' },
            h('span', { className: 'mas-rule-title' }, t('thresholdWeekly')),
            h('p', { className: 'mas-hint' }, t('thresholdWeeklyHint')),
          ),
          numberField('thresholdWeeklyPercent', config.thresholdWeeklyPercent ?? 0, {
            min: 0, max: 100, step: 0.5, unit: '%', label: t('thresholdWeekly'),
          }),
        ),
        h(
          'div',
          { className: 'mas-rule' },
          h(
            'div',
            { className: 'mas-rule-main' },
            h('span', { className: 'mas-rule-title' }, t('cooldown')),
            h('p', { className: 'mas-hint' }, t('cooldownHint')),
          ),
          numberField('cooldownMs', Math.round((config.cooldownMs ?? 60000) / 1000), {
            min: 0, step: 1, unit: 's', label: t('cooldown'),
          }),
        ),
        checkField('persistDefault', config.persistDefault === true, t('persistDefault'), t('persistDefaultHint')),
        checkField('verifyTarget', config.verifyTarget !== false, t('verifyTarget'), t('verifyTargetHint')),
        state.saving ? h('p', { className: 'mas-notice mas-saving' }, t('saving')) : null,
      )
    }

    /**
     * 备选模型编辑器：设置页与输入框浮层共用。
     *
     * @param {object} props - 组件属性。
     * @returns {React.ReactElement} 编辑器。
     */
    function BackupEditor(props) {
      const { t, store, useSnapshot, compact } = props
      const state = useSnapshot((snapshot) => snapshot)
      const current = props.current ?? null

      return h(
        'div',
        { className: compact === true ? 'mas-editor mas-compact' : 'mas-editor' },
        compact !== true
          ? h(
              'section',
              { className: 'mas-block' },
              h(
                'header',
                { className: 'mas-block-head' },
                h('h3', { className: 'mas-subtitle' }, t('route')),
                h('p', { className: 'mas-hint' }, t('routeHint')),
              ),
              h(RouteChain, { t, store, useSnapshot, current, sessionId: props.sessionId }),
            )
          : null,
        compact === true
          ? h(RouteChain, { t, store, useSnapshot, current, sessionId: props.sessionId })
          : null,
        compact !== true
          ? h(
              'section',
              { className: 'mas-block' },
              h(
                'header',
                { className: 'mas-block-head' },
                h('h3', { className: 'mas-subtitle' }, t('failover')),
                h('p', { className: 'mas-hint' }, t('failoverHint')),
              ),
              h(FailoverRules, { t, store, useSnapshot }),
            )
          : null,
        state.status === 'error' && compact === true
          ? h('p', { className: 'mas-notice mas-error' }, `${t('loadFailed')}: ${state.error}`)
          : null,
      )
    }


    /** 设置页面主体。 */
    function AutoSwitchSection(props) {
      const { t, store, useSnapshot } = props
      const state = useSnapshot((snapshot) => snapshot)

      return h(
        'div',
        { className: 'mas-section' },
        h('h2', { className: 'mas-title' }, t('title')),
        h('p', { className: 'mas-intro' }, t('intro')),
        state.status === 'error'
          ? h('p', { className: 'mas-notice mas-error' }, `${t('loadFailed')}: ${state.error}`)
          : null,
        state.error !== null && state.status !== 'error'
          ? h('p', { className: 'mas-notice mas-error' }, `${t('saveFailed')}: ${state.error}`)
          : null,
        h(BackupEditor, { t, store, useSnapshot }),
      )
    }

    /**
     * 把浮层面板贴到锚点按钮下面。
     *
     * 用原生 Popover API：面板进入 top layer，不会被输入框的裁剪影响；
     * 位置由锚点的 `getBoundingClientRect()` 算出来，并跟随滚动/缩放更新。
     *
     * @param {object} options - 选项。
     * @returns {{ position: { left: number, top: number } | null }} 面板位置。
     */
    function useAnchoredPosition({ open, anchorRef, panelRef, gap = 6, margin = 12 }) {
      const [position, setPosition] = useState(null)

      useLayoutEffect(() => {
        const anchor = anchorRef.current
        const panel = panelRef.current
        if (!open || !anchor || !panel) {
          setPosition(null)
          return undefined
        }
        const win = anchor.ownerDocument.defaultView
        const viewport = win.visualViewport
        const update = () => {
          const { left, right, top, bottom } = anchor.getBoundingClientRect()
          const { width, height } = panel.getBoundingClientRect()
          const minLeft = (viewport?.offsetLeft ?? 0) + margin
          const minTop = (viewport?.offsetTop ?? 0) + margin
          const maxLeft = minLeft + (viewport?.width ?? win.innerWidth) - width - margin * 2
          const maxTop = minTop + (viewport?.height ?? win.innerHeight) - height - margin * 2
          const above = top - height - gap
          const below = bottom + gap
          let x = left
          let y = below > maxTop && above >= minTop ? above : below
          if (x + width > maxLeft) x = Math.max(minLeft, maxLeft)
          const next = {
            left: Math.max(minLeft, Math.min(x, maxLeft)),
            top: Math.max(minTop, Math.min(y, maxTop)),
          }
          setPosition((previous) =>
            previous?.left === next.left && previous?.top === next.top ? previous : next,
          )
        }
        update()
        win.addEventListener('resize', update)
        win.addEventListener('scroll', update, true)
        viewport?.addEventListener('resize', update)
        viewport?.addEventListener('scroll', update)
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined
        observer?.observe(anchor)
        observer?.observe(panel)
        return () => {
          observer?.disconnect()
          win.removeEventListener('resize', update)
          win.removeEventListener('scroll', update, true)
          viewport?.removeEventListener('resize', update)
          viewport?.removeEventListener('scroll', update)
        }
      }, [open, anchorRef, panelRef])

      return position
    }

    /**
     * 用原生 Popover API 打开/关闭浮层。
     * @param {object} refs - 面板 ref。
     * @param {boolean} open - 是否展开。
     */
    function usePopover(panelRef, open) {
      useLayoutEffect(() => {
        const panel = panelRef.current
        if (!open || typeof panel?.showPopover !== 'function') return undefined
        panel.showPopover()
        return () => {
          if (panel.isConnected) panel.hidePopover()
        }
      }, [panelRef, open])
    }

    /**
     * 输入框里的小图标 + 它的浮层编辑器。
     *
     * 注册在 `conversation.input.right` 里，DSH 会把它渲染在模型名称按钮的左边。
     *
     * @param {object} props - 组件属性。
     * @returns {React.ReactElement} 图标按钮（浮层用原生 popover 承载）。
     */
    function ComposerIcon(props) {
      const { t, store, useSnapshot, sessionId } = props
      const state = useSnapshot((snapshot) => snapshot)

      const [open, setOpen] = useState(false)
      const anchorRef = useRef(null)
      const panelRef = useRef(null)

      usePopover(panelRef, open)
      const position = useAnchoredPosition({ open, anchorRef, panelRef })

      const config = store.config()
      const backups = config.sessionBackups?.[sessionId] ?? config.backups ?? []
      const current = state.sessionCurrents?.[sessionId] ?? null

      // 订阅会话的当前模型：会话切模型时，这里的「当前使用」跟着变。
      useEffect(() => store.watchSession(sessionId), [store, sessionId])

      // 图标上标出当前用的是第几个备选（首选不计）。
      const position_ = useMemo(() => {
        if (current === null) return 0
        const index = backups.findIndex(
          (backup) => backup.provider === current.provider && backup.model === current.model,
        )
        return index >= 0 ? index + 1 : 0
      }, [backups, current])

      // 点面板外面或 Esc 时关掉。原生 popover 默认会处理 Esc，这里补 pointerdown。
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (!anchorRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) {
            setOpen(false)
          }
        }
        const doc = anchorRef.current?.ownerDocument ?? document
        doc.addEventListener('pointerdown', onPointerDown, true)
        return () => doc.removeEventListener('pointerdown', onPointerDown, true)
      }, [open])

      const title = backups.length > 0
        ? `${t('iconLabel')} · ${t('iconStatus')(position_ || 1, backups.length)}`
        : t('iconLabel')

      return h(
        React.Fragment,
        null,
        h(
          'button',
          {
            type: 'button',
            ref: anchorRef,
            className: 'mas-trigger',
            'aria-label': t('iconLabel'),
            'aria-expanded': open ? 'true' : 'false',
            title,
            'data-mas-open': open ? 'true' : 'false',
            onClick: () => setOpen((value) => !value),
          },
          h(
            'span',
            { className: 'mas-trigger-icon' },
            h(
              'svg',
              {
                viewBox: '0 0 24 24',
                width: 17,
                height: 17,
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.9,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                'aria-hidden': true,
              },
              h('path', { d: 'M4 7h9' }),
              h('path', { d: 'M4 12h16' }),
              h('path', { d: 'M4 17h11' }),
              h('circle', { cx: '19', cy: '7', r: '2.4' }),
            ),
          ),
        ),
        h(
          'div',
          {
            ref: panelRef,
            className: 'mas-popover',
            popover: 'auto',
            'data-mas-open': open ? 'true' : 'false',
            style: position === null
              ? undefined
              : { position: 'fixed', left: `${position.left}px`, top: `${position.top}px` },
            onKeyDown: (event) => {
              if (event.key === 'Escape') setOpen(false)
            },
          },
          h(
            'div',
            { className: 'mas-popover-head' },
            h('span', { className: 'mas-popover-title' }, t('title')),
            h(
              'button',
              {
                type: 'button',
                className: 'mas-button',
                'aria-label': t('close'),
                onClick: () => setOpen(false),
              },
              '×',
            ),
          ),
          h(BackupEditor, { t, store, useSnapshot, compact: true, current, sessionId }),
        ),
      )
    }

    /** 本插件客户端需要的 cordis 服务。 */
    const inject = ['slots', 'locale', 'remote', 'remote.session', 'configForms', 'modelDirectories']

    /**
     * 页面样式。颜色一律走 `--dsw-alias-*` 主题变量，浅色/深色主题都能正确显示。
     * 样式在插件激活时注入，随插件卸载一起移除。
     */
    const STYLE_ID = 'dsh-model-auto-switch/styles'

    const CSS = `
.mas-section { display:flex; flex-direction:column; gap:14px; max-width:720px; color:var(--dsw-alias-label-primary); }
.mas-editor { display:flex; flex-direction:column; gap:12px; }
.mas-compact { gap:8px; }
.mas-title { margin:0; font-size:16px; line-height:24px; font-weight:500; color:var(--dsw-alias-label-primary); }
.mas-subtitle { margin:0; font-size:13px; line-height:20px; font-weight:600; letter-spacing:0.01em; color:var(--dsw-alias-label-primary); }
.mas-intro { margin:0; font-size:13px; line-height:21px; color:var(--dsw-alias-label-secondary); }
.mas-hint { margin:2px 0 0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.mas-empty { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.mas-notice { margin:0; font-size:12px; line-height:18px; }
.mas-error { color:var(--dsw-alias-state-error-primary); }
.mas-saving { color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }

/* 分块：每个区块一张带标题的卡片，标题与内容之间留白呼吸。 */
.mas-block { display:flex; flex-direction:column; gap:10px; padding:14px 16px; border:0.5px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.mas-block-head { display:flex; flex-direction:column; gap:2px; }

/* 路由链：紧凑的表格式列表。 */
.mas-chain { display:flex; flex-direction:column; gap:6px; }
.mas-rows { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:4px; }

/* 当前使用：一行摘要，绿点 + 模型名 + 标签。 */
.mas-now { display:flex; align-items:center; gap:7px; padding:5px 9px; border-radius:8px; background:var(--dsw-alias-bg-layer-2); border:0.5px solid var(--dsw-alias-border-l1); }
.mas-now-dot { width:6px; height:6px; flex:0 0 6px; border-radius:50%; background:var(--dsw-alias-state-success-primary, #3ba55d); }
.mas-now-name { flex:1; min-width:0; font-size:12px; line-height:17px; color:var(--dsw-alias-label-primary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mas-now-tag { flex:0 0 auto; font-size:10px; line-height:15px; color:var(--dsw-alias-label-secondary); border:0.5px solid var(--dsw-alias-border-l1); border-radius:999px; padding:0 6px; }

/* 备选行：序号 + 模型商 + 模型 + 操作，一行排开。 */
.mas-row { display:flex; align-items:center; gap:6px; min-width:0; }
.mas-step { width:18px; height:18px; flex:0 0 18px; border-radius:50%; display:inline-flex; align-items:center; justify-content:center; font-size:10px; line-height:1; font-weight:600; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); border:0.5px solid var(--dsw-alias-border-l1); }
.mas-step-current { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-focus); }

/* 表单控件 */
.mas-select, .mas-input { font-size:12px; line-height:18px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); border:0.5px solid var(--dsw-alias-border-l1); border-radius:7px; padding:3px 6px; min-width:0; transition:border-color 140ms ease, background-color 140ms ease; }
.mas-select:focus, .mas-input:focus { outline:none; border-color:var(--dsw-alias-border-focus); }
.mas-select-provider { flex:0 1 46%; max-width:170px; }
.mas-select-model, .mas-input-model { flex:1 1 auto; }
.mas-input-number { flex:0 0 88px; width:88px; }
.mas-actions { display:flex; align-items:center; gap:3px; flex:0 0 auto; }
.mas-button { font-size:12px; line-height:16px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); border:0.5px solid var(--dsw-alias-border-l1); border-radius:7px; padding:3px 8px; cursor:pointer; transition:background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease; }
.mas-button:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); }
.mas-button:disabled { opacity:0.3; cursor:default; }
.mas-danger { color:var(--dsw-alias-state-error-primary); }
.mas-icon-btn { width:22px; height:22px; padding:0; display:inline-flex; align-items:center; justify-content:center; font-size:12px; line-height:1; border-radius:6px; }
.mas-add { display:flex; }
.mas-add .mas-select { max-width:220px; }

/* 故障转移规则：一行一条，标题说明在左，控件在右。 */
.mas-rules { display:flex; flex-direction:column; gap:0; }
.mas-rule { display:flex; align-items:center; justify-content:space-between; gap:14px; padding:8px 0; border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.mas-rule:first-child { padding-top:0; }
.mas-rule:last-child { border-bottom:0; padding-bottom:0; }
.mas-rule-main { display:flex; flex-direction:column; gap:1px; min-width:0; }
.mas-rule-title { font-size:13px; line-height:19px; color:var(--dsw-alias-label-primary); }
.mas-rule-check { flex-direction:column; align-items:flex-start; gap:2px; }
.mas-check { display:flex; align-items:center; gap:8px; font-size:13px; line-height:19px; color:var(--dsw-alias-label-primary); cursor:pointer; }
.mas-option-title { font-weight:400; }
.mas-number { display:flex; align-items:center; gap:6px; flex:0 0 auto; }
.mas-unit { font-size:12px; color:var(--dsw-alias-label-secondary); }

/* 输入框触发器：只留一个图标按钮，高对比、够大，绝不换行挤成两行。 */
.mas-trigger { display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; width:28px; height:28px; padding:0; border-radius:8px; border:0.5px solid transparent; background:transparent; color:var(--dsw-alias-label-primary); cursor:pointer; transition:background-color 140ms ease, border-color 140ms ease, color 140ms ease; }
.mas-trigger:hover { background:var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); }
.mas-trigger[data-mas-open="true"] { background:var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); border-color:var(--dsw-alias-border-l1); }
.mas-trigger:focus-visible { outline:2px solid var(--dsw-alias-border-focus); outline-offset:1px; }
.mas-trigger-icon { display:inline-flex; align-items:center; justify-content:center; }

/* 浮层：紧凑。 */
.mas-popover { position:fixed; z-index:1000; margin:0; padding:10px; width:min(400px, calc(100vw - 24px)); max-height:min(70vh, 520px); overflow:auto; border:0.5px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); box-shadow:0 6px 22px rgba(0,0,0,0.16); }
.mas-popover::backdrop { background:transparent; }
.mas-popover-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; }
.mas-popover-title { font-size:13px; line-height:18px; font-weight:600; color:var(--dsw-alias-label-primary); }

/* 窄屏（手机、远程网页端）收紧间距，控件换行也不挤。 */
@media (max-width: 640px) {
  .mas-block { padding:12px; }
  .mas-rule { flex-direction:column; align-items:flex-start; gap:6px; }
  .mas-number { align-self:flex-start; }
  .mas-select-provider { flex:0 1 38%; }
}`

    /** 注册设置页面与输入框图标。 */
    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined
        const existing = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)
        if (existing !== null) return undefined
        const tag = document.createElement('style')
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => { tag.remove() }
      }, 'model-auto-switch: styles')

      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'model-auto-switch: copy')
      const t = ctx.locale.bind(NS)

      const form = ctx.configForms.get(NAMESPACE)
      const store = new AutoSwitchStore(ctx, form)
      ctx.effect(() => () => store.dispose(), 'model-auto-switch: store')

      // 页面第一次打开时读取模型目录。
      ctx.effect(() => {
        void store.load()
      }, 'model-auto-switch: load catalog')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'model-auto-switch',
        order: 30,
        label: () => t('nav'),
        inject: () => ({
          t,
          store,
          // `hooks.snapshot` 是活数据的通道：渲染器把它变成 useSnapshot prop。
          // （`inject` 返回的普通字段会被缓存，只有 hooks 里的可观察对象是活的。）
          hooks: { snapshot: store },
        }),
      }, AutoSwitchSection))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'model-auto-switch',
      }, ({ size }) => h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M3 12h4l2-5 3 10 2-5h7' }),
      )))

      // 输入框里的小图标：DSH 把 `conversation.input.right` 渲染在模型名称按钮的左边。
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'model-auto-switch',
        order: 20,
        label: () => t('nav'),
        inject: (sessionId) => ({
          t,
          store,
          sessionId,
          hooks: { snapshot: store },
        }),
      }, ComposerIcon))
    }

    return { inject, apply }
  },
})
