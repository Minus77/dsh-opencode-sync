/**
 * Browser half of dsh-opencode-sync: one card in the Models settings footer.
 *
 * Why it exists. This plugin serves the `opencode-go` route from its own
 * adapter, so the profile's `llm-pi-ai` row must stop declaring that route.
 * DSH's Models page renders only providers the settings document still
 * configures, so the built-in OpenCode Go row disappears at hand-over even
 * though the route keeps serving. The user then sees the provider they
 * configured vanish from Settings while the model picker still lists it.
 *
 * The card closes that gap without touching anyone's configuration: it appears
 * only while this plugin owns the route and the built-in row cannot render,
 * shows the live/key state, and writes nothing but the API-key credential.
 * `llm-pi-ai` is never read into or written back from this module.
 *
 * Self-contained on purpose: DSH serves built client bundles, and a package
 * outside the Harness repository ships this file as its `./client` export. It
 * takes React from the host module table and uses no other import.
 */
window.__ModuleLoader__.load({
  id: 'dsh-opencode-sync',
  factory(require) {
    const React = require('react')
    const { useSyncExternalStore } = React
    const h = React.createElement

    /** Locale namespace owned by this module. */
    const NS = 'opencode-go-sync'
    /** Route this plugin owns. */
    const ROUTE = 'opencode-go'
    /** Credential reference used when the plugin row configures none. */
    const DEFAULT_API_KEY_ENV = 'OPENCODE_GO_API_KEY'
    /** Profile entry id this plugin is mounted as. */
    const PLUGIN_NAMESPACE = 'opencode-go-sync'
    /** Namespace that would own the built-in row. */
    const PI_AI_NAMESPACE = 'llm-pi-ai'

    const LOCALES = {
      en: {
        'title': 'OpenCode Go',
        'owned': 'Served by this plugin',
        'explain': 'The OpenCode Go route is served by dsh-opencode-sync, so its model catalog follows the official gateway. The built-in provider row no longer appears because this plugin owns the route; your API key is kept.',
        'keyLabel': 'API key',
        'keySaved': 'Key saved for {ref}',
        'keyMissing': 'No key stored for {ref}',
        'keyPlaceholder': 'Paste the OpenCode Go API key',
        'save': 'Save key',
        'saving': 'Saving…',
        'saved': 'Saved',
        'invalid': 'Enter a key without spaces, quotes, or an NAME= prefix.',
        'loadFailed': 'Could not read the model settings state: {error}',
        'refresh': 'Recheck',
      },
      zh: {
        'title': 'OpenCode Go',
        'owned': '由本插件提供服务',
        'explain': 'OpenCode Go 路由由 dsh-opencode-sync 接管，模型列表跟随官方网关。由于路由已由本插件提供，内置的提供商标行不再显示；你的 API Key 会保留。',
        'keyLabel': 'API Key',
        'keySaved': '已保存密钥：{ref}',
        'keyMissing': '尚未保存密钥：{ref}',
        'keyPlaceholder': '粘贴 OpenCode Go 的 API Key',
        'save': '保存密钥',
        'saving': '保存中…',
        'saved': '已保存',
        'invalid': '密钥不能包含空格、引号，也不能是 NAME= 形式。',
        'loadFailed': '无法读取模型设置状态：{error}',
        'refresh': '重新检查',
      },
    }

    /** Read one namespace's projected user value. */
    function namespaceValue(namespaces, ns) {
      if (!Array.isArray(namespaces)) return undefined
      const match = namespaces.find((candidate) => candidate?.ns === ns)
      return match?.value
    }

    /**
     * Derive the card's state from the page's live facts.
     *
     * Visibility is deliberately narrow: the card appears only while this
     * plugin serves the route AND the built-in row cannot render. Showing it
     * beside a configured `llm-pi-ai` profile would duplicate the provider,
     * and showing it while the route is unclaimed would claim a takeover that
     * has not happened.
     *
     * @param input - joined page facts.
     * @param input.namespaces - `settings.describe()` namespace views.
     * @param input.providers - `llm.listProviders()` registered routes.
     * @param input.credential - redacted `credentials.describe()` entry for `ref`.
     * @returns the card's state.
     */
    function settingsCardState({ namespaces, providers, credential }) {
      const piAi = namespaceValue(namespaces, PI_AI_NAMESPACE)
      const piAiProviders = piAi !== null && typeof piAi === 'object' ? piAi.providers : undefined
      const builtinProfile = piAiProviders !== null && typeof piAiProviders === 'object'
        ? piAiProviders[ROUTE]
        : undefined
      const plugin = namespaceValue(namespaces, PLUGIN_NAMESPACE)
      const configuredRef = plugin !== null && typeof plugin === 'object' ? plugin.apiKeyEnv : undefined
      const ref = typeof configuredRef === 'string' && configuredRef.length > 0
        ? configuredRef
        : DEFAULT_API_KEY_ENV
      const live = Array.isArray(providers) && providers.some((provider) => provider?.id === ROUTE)
      return {
        visible: live && builtinProfile === undefined,
        live,
        builtinConfigured: builtinProfile !== undefined,
        ref,
        keyConfigured: credential?.configured === true,
        masked: typeof credential?.masked === 'string' ? credential.masked : undefined,
        writable: credential?.writable === true,
      }
    }

    /** Whether a typed key is a plausible single header value. */
    function keyFailure(value) {
      if (value.length === 0) return 'invalid'
      if (!/^[\x21-\x7E]+$/.test(value)) return 'invalid'
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return 'invalid'
      if (/^(["']).*\1$/.test(value)) return 'invalid'
      return undefined
    }

    /** Minimal external store: one snapshot, explicit subscribers. */
    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        update: (next) => {
          snapshot = { ...snapshot, ...next }
          for (const listener of listeners) listener()
        },
      }
    }

    /**
     * Join the three Remote reads the card needs.
     * @param ctx - client context with the remote namespaces injected.
     * @returns the store plus its loader.
     */
    function createController(ctx) {
      const store = createStore({
        status: 'loading', state: undefined, error: undefined, busy: false, notice: undefined,
      })
      const load = async () => {
        try {
          const [providers, settings] = await Promise.all([
            ctx.remote.llm.listProviders(),
            ctx.remote.settings.describe(),
          ])
          if (!providers.ok) throw new Error(providers.error.message)
          if (!settings.ok) throw new Error(settings.error.message)
          const draft = settingsCardState({
            namespaces: settings.value.namespaces,
            providers: providers.value,
            credential: undefined,
          })
          const credentials = await ctx.remote.credentials.describe([draft.ref])
          if (!credentials.ok) throw new Error(credentials.error.message)
          const state = settingsCardState({
            namespaces: settings.value.namespaces,
            providers: providers.value,
            credential: credentials.value[draft.ref],
          })
          store.update({ status: 'ready', state, error: undefined })
        } catch (error) {
          store.update({ status: 'error', error: String(error?.message ?? error) })
        }
      }
      const save = async (value) => {
        const current = store.getSnapshot().state
        if (current === undefined) return
        const failure = keyFailure(value)
        if (failure !== undefined) {
          store.update({ notice: failure })
          return
        }
        store.update({ busy: true, notice: undefined })
        try {
          const written = await ctx.remote.credentials.set(current.ref, value)
          if (!written.ok) throw new Error(written.error.message)
          await load()
          store.update({ busy: false, notice: 'saved' })
        } catch (error) {
          store.update({ busy: false, notice: String(error?.message ?? error) })
        }
      }
      return { store, load, save }
    }

    /** Render the card, or nothing while it does not apply. */
    function OpenCodeGoCard({ controller, t }) {
      const snapshot = useSyncExternalStore(controller.store.subscribe, controller.store.getSnapshot)
      const [typed, setTyped] = React.useState('')
      React.useEffect(() => { void controller.load() }, [])
      const state = snapshot.state
      if (snapshot.status === 'error') {
        return h('p', { role: 'alert', style: { color: 'var(--dsw-alias-label-error, #c0392b)', fontSize: 12.5 } },
          t('loadFailed').replace('{error}', () => snapshot.error ?? ''))
      }
      if (state === undefined || state.visible !== true) return null
      const notice = snapshot.notice === undefined
        ? undefined
        : snapshot.notice === 'saved' ? t('saved')
          : snapshot.notice === 'invalid' ? t('invalid')
            : snapshot.notice
      const keyText = typed.trim()
      return h('section', {
        'aria-label': t('title'),
        style: {
          marginTop: 12,
          padding: '14px 16px',
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: 12,
          background: 'var(--dsw-alias-bg-layer-2)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)', fontSize: 13.5 } }, t('title')),
        h('span', {
          style: {
            fontSize: 11.5,
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid var(--dsw-alias-border-l2)',
            color: 'var(--dsw-alias-label-secondary)',
          },
        }, t('owned'))),
      h('p', { style: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' } }, t('explain')),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
        h('span', {
          'aria-hidden': true,
          style: {
            width: 7, height: 7, borderRadius: '50%',
            background: state.keyConfigured ? 'var(--dsw-alias-label-success, #2e7d32)' : 'var(--dsw-alias-label-warning, #b26a00)',
          },
        }),
        h('span', undefined, state.keyConfigured
          ? t('keySaved').replace('{ref}', () => state.masked ?? state.ref)
          : t('keyMissing').replace('{ref}', () => state.ref))),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('input', {
          type: 'password',
          autoComplete: 'new-password',
          'aria-label': t('keyLabel'),
          placeholder: t('keyPlaceholder'),
          value: typed,
          disabled: snapshot.busy,
          onChange: (event) => { setTyped(event.target.value) },
          style: {
            flex: '1 1 220px',
            minWidth: 180,
            padding: '6px 10px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-base)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: 12.5,
          },
        }),
        h('button', {
          type: 'button',
          disabled: snapshot.busy || keyText.length === 0,
          onClick: () => {
            void controller.save(keyText).then(() => { setTyped('') })
          },
          style: {
            padding: '6px 12px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: 12.5,
            cursor: snapshot.busy ? 'default' : 'pointer',
          },
        }, snapshot.busy ? t('saving') : t('save'))),
      notice === undefined
        ? null
        : h('p', { role: 'status', style: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, notice))
    }

    return {
      name: NS,
      inject: ['slots', 'locale', 'remote', 'remote.llm', 'remote.credentials', 'remote.settings'],
      // Exposed for tests: the card's decision logic and its Remote join.
      settingsCardState,
      createController,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, LOCALES), `${NS}: copy dictionaries`)
        const t = ctx.locale.bind(NS)
        const controller = createController(ctx)
        const Card = () => h(OpenCodeGoCard, { controller, t })
        ctx.effect(() => {
          const refresh = () => { void controller.load() }
          const disposers = []
          for (const event of ['llm/adapters-updated', 'settings/document-updated', 'credentials/reference-updated', 'credentials/record-updated']) {
            try {
              disposers.push(ctx.remote.$on(event, refresh))
            } catch {
              // An older Host may not forward one of these; the card still loads on mount.
            }
          }
          return () => { for (const dispose of disposers) dispose() }
        }, `${NS}: settings invalidations`)
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'dsh-opencode-sync',
          order: 20,
        }, Card))
      },
    }
  },
})
