window.__ModuleLoader__.load({
  id: 'dsh-balance-pill',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'balance-pill';
    const ROUTE = '/dsh-balance-pill/balance';
    const REFRESH_INTERVAL_MS = 60 * 1000;
    const REQUEST_TIMEOUT_MS = 20 * 1000;
    const SLOT = 'conversation.composer.dock';

    /**
     * Plugin context, kept so the model directory service can be resolved
     * lazily: `modelDirectories` may register after this plugin's `apply`, and
     * the dock entry renders long after both.
     */
    let pluginCtx = undefined;

    /**
     * Resolve the client `modelDirectories` service without throwing.
     *
     * @returns {any} The service or `undefined`.
     */
    function resolveModelDirectories() {
      if (modelDirectories !== undefined) return modelDirectories;
      try {
        if (pluginCtx !== undefined && typeof pluginCtx.get === 'function') {
          modelDirectories = pluginCtx.get('modelDirectories');
        }
      } catch {
        modelDirectories = undefined;
      }
      return modelDirectories;
    }

    const zh = {
      label: '余额',
      loading: '余额读取中…',
      unavailable: '余额不可用',
      notSignedIn: '未登录账号',
      refreshHint: '点击刷新余额',
      refreshNow: '立即刷新余额',
      bonus: '赠金',
      sourceAccount: '账号余额',
      sourceApi: 'API 余额',
      missingKey: '未配置 API Key',
      unsupported: '该模型源无余额',
    };
    const en = {
      label: 'Balance',
      loading: 'Loading balance…',
      unavailable: 'Balance unavailable',
      notSignedIn: 'Not signed in',
      refreshHint: 'Click to refresh the balance',
      refreshNow: 'Refresh balance now',
      bonus: 'Bonus',
      sourceAccount: 'Account balance',
      sourceApi: 'API balance',
      missingKey: 'No API key configured',
      unsupported: 'No balance for this source',
    };

    const CSS = [
      '.dsh-balance-pill-group{display:inline-flex;align-items:center;gap:0;font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}',
      '.dsh-balance-pill{appearance:none;border:0;background:transparent;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;padding:1px 8px;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);font:inherit;font-size:inherit;line-height:inherit;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer}',
      '.dsh-balance-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.dsh-balance-pill:focus-visible{outline:2px solid var(--dsw-alias-label-tertiary);outline-offset:2px}',
      '.dsh-balance-pill[data-phase="loading"]{opacity:.72}',
      '.dsh-balance-pill-icon{display:block;flex:none;opacity:.75}',
      '.dsh-balance-pill-label{display:inline-block;max-width:34ch;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-balance-pill-refresh{appearance:none;border:0;background:transparent;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);cursor:pointer;flex:none}',
      '.dsh-balance-pill-refresh:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.dsh-balance-pill-refresh:focus-visible{outline:2px solid var(--dsw-alias-label-tertiary);outline-offset:2px}',
      '.dsh-balance-pill-refresh[data-busy="true"]{opacity:.75}',
      '.dsh-balance-pill-refresh[data-busy="true"] svg{animation:dsh-balance-pill-spin .9s linear infinite}',
      '@keyframes dsh-balance-pill-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion: reduce){.dsh-balance-pill-refresh[data-busy="true"] svg{animation:none}}',
    ].join('');

    /**
     * Inject the pill stylesheet once; removed again when the plugin is disposed.
     *
     * @returns {() => void} Cleanup callback.
     */
    function ensureStyles() {
      if (typeof document === 'undefined') return () => {};
      const selector = 'style[data-plugin-css="dsh-balance-pill"]';
      let tag = document.querySelector(selector);
      const owned = tag === null;
      if (tag === null) {
        tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-balance-pill';
        tag.dataset.pluginCss = 'dsh-balance-pill';
        tag.textContent = CSS;
        document.head.appendChild(tag);
      }
      return () => {
        if (owned && tag.parentNode !== null) tag.parentNode.removeChild(tag);
      };
    }

    /**
     * Read the model provider the user has selected for one session, straight
     * from the shared model directory. `pending` is set the moment the user
     * clicks a model and is cleared once the selection round-trip settles, so
     * it always describes the freshest intent.
     *
     * @param {string} sessionId - Owning session id.
     * @returns {{ selection: any, store: any }} The provider selection and the
     *   subscribing store (both may be `undefined` when unavailable).
     */
    function readModelSelection(sessionId) {
      const directories = resolveModelDirectories();
      if (directories === undefined || sessionId === '') return { selection: undefined, store: undefined };
      try {
        if (typeof directories.directoryFor !== 'function') return { selection: undefined, store: undefined };
        const directory = directories.directoryFor(sessionId);
        const store = directory !== null && typeof directory === 'object' ? directory.store : undefined;
        const snapshot = store !== undefined && typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined;
        const selection = snapshot?.pending ?? snapshot?.current;
        return { selection, store };
      } catch {
        return { selection: undefined, store: undefined };
      }
    }

    /**
     * Format one wallet amount for the pill.
     *
     * @param {{ currency?: string, balance?: string|number }} wallet - Wallet entry.
     * @returns {string} Human-readable amount, e.g. `¥12.34`.
     */
    function formatWallet(wallet) {
      const currency = String(wallet?.currency ?? '').toUpperCase();
      const symbol = currency === 'USD' ? '$' : currency === 'CNY' || currency === '' ? '¥' : `${currency} `;
      const raw = wallet?.balance;
      const amount = Number(raw);
      if (raw === undefined || raw === null || !Number.isFinite(amount)) return symbol + String(raw ?? '?');
      const absolute = Math.abs(amount);
      if (absolute > 0 && absolute < 0.01) return `${amount < 0 ? '-' : ''}${symbol}<0.01`;
      const text = absolute.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return `${amount < 0 ? '-' : ''}${symbol}${text}`;
    }

    /**
     * @param {{ balance?: string|number }} wallet - Wallet entry.
     * @returns {boolean} Whether the wallet holds a positive amount.
     */
    function isPositive(wallet) {
      const amount = Number(wallet?.balance);
      return Number.isFinite(amount) && amount > 0;
    }

    /**
     * Localized name of the source a payload came from.
     *
     * @param {string|undefined} source - `account`, `api`, or anything else.
     * @param {(key: string) => string} t - Bound translator.
     * @returns {string} Source label.
     */
    function sourceLabel(source, t) {
      if (source === 'api') return t('sourceApi');
      if (source === 'account') return t('sourceAccount');
      return t('label');
    }

    /**
     * Build the visible label and the tooltip detail for one state.
     *
     * @param {any} state - Pill state.
     * @param {(key: string) => string} t - Bound translator.
     * @returns {{ text: string, title: string, phase: string }} Renderable summary.
     */
    function describe(state, t) {
      if (state.phase === 'ready') {
        const wallets = Array.isArray(state.wallets) ? state.wallets : [];
        const bonuses = (Array.isArray(state.bonusWallets) ? state.bonusWallets : []).filter(isPositive);
        const main = wallets.map(formatWallet).join(' / ') || '—';
        let text = `${t('label')} ${main}`;
        if (bonuses.length > 0) text += ` · ${t('bonus')} ${bonuses.map(formatWallet).join(' / ')}`;
        const lines = [sourceLabel(state.source, t)];
        for (const wallet of wallets) lines.push(`${wallet?.currency ?? '?'} ${wallet?.balance ?? '?'}`);
        if (bonuses.length > 0) lines.push(`${t('bonus')}: ${bonuses.map(formatWallet).join(' / ')}`);
        if (typeof state.provider === 'string' && state.provider !== '') lines.push(state.provider);
        lines.push(t('refreshHint'));
        return { text, title: lines.join('\n'), phase: 'ready' };
      }
      if (state.phase === 'error') {
        let text;
        if (state.code === 'not-signed-in') text = t('notSignedIn');
        else if (state.code === 'missing-api-key') text = t('missingKey');
        else if (state.code === 'unsupported-provider') text = t('unsupported');
        else text = t('unavailable');
        const source = state.source === 'api' || state.source === 'account' ? `${sourceLabel(state.source, t)} · ` : '';
        return { text: `${t('label')} ${text}`, title: `${source}${text} · ${t('refreshHint')}`, phase: 'error' };
      }
      return { text: t('loading'), title: t('refreshHint'), phase: 'loading' };
    }

    /** Small wallet glyph matching the neighbouring stat pills. */
    function WalletIcon() {
      return h(
        'svg',
        {
          className: 'dsh-balance-pill-icon',
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('rect', { x: 2, y: 4.5, width: 12, height: 8.5, rx: 2 }),
        h('path', { d: 'M2 7h12' }),
        h('circle', { cx: 11, cy: 10.5, r: 0.9, fill: 'currentColor', stroke: 'none' }),
      );
    }

    /** Small circular-arrow glyph used by the explicit refresh button. */
    function RefreshIcon() {
      return h(
        'svg',
        {
          className: 'dsh-balance-pill-refresh-icon',
          viewBox: '0 0 16 16',
          width: 13,
          height: 13,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.61-3.89' }),
        h('path', { d: 'M13.5 2.5v3.2h-3.2' }),
      );
    }

    /**
     * Balance pill rendered inside the composer dock.
     *
     * The displayed amount follows the model source selected for the session
     * the composer belongs to. Two signals are combined:
     *
     * 1. The client model directory (`modelDirectories.directoryFor`) carries
     *    the user's click immediately (`pending`), so a switch re-queries the
     *    balance right away instead of waiting for the next request.
     * 2. The host resolves the same provider again from the session's
     *    `modelSelection` projection, which is authoritative once the switch
     *    has been committed.
     *
     * The pill also polls every 60s, refreshes on window focus, and exposes an
     * explicit ⟳ button that bypasses the host-side cache.
     */
    function BalancePill(props) {
      const t = props.t;
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const [state, setState] = React.useState({ phase: 'loading' });
      const [busy, setBusy] = React.useState(false);
      const aliveRef = React.useRef(false);
      const busyRef = React.useRef(false);
      const sessionRef = React.useRef(sessionId);
      const providerRef = React.useRef('');
      sessionRef.current = sessionId;

      const load = React.useCallback(async (options) => {
        const force = options === true || (options !== null && typeof options === 'object' && options.force === true);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
        }, REQUEST_TIMEOUT_MS);
        if (force) {
          busyRef.current = true;
          if (aliveRef.current) setBusy(true);
        }
        try {
          const locale =
            typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language !== ''
              ? navigator.language
              : 'zh-CN';
          const query = new URLSearchParams({ locale });
          if (sessionRef.current !== '') query.set('sessionId', sessionRef.current);
          if (providerRef.current !== '') query.set('provider', providerRef.current);
          if (force) query.set('refresh', '1');
          const response = await fetch(`${ROUTE}?${query.toString()}`, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          });
          const body = await response.json().catch(() => null);
          if (!aliveRef.current) return;
          if (body !== null && typeof body === 'object' && body.ok === true) {
            setState({
              phase: 'ready',
              source: body.source,
              provider: body.provider,
              wallets: Array.isArray(body.wallets) ? body.wallets : [],
              bonusWallets: Array.isArray(body.bonusWallets) ? body.bonusWallets : [],
            });
          } else {
            const code =
              body !== null && typeof body === 'object' && body.error && typeof body.error.code === 'string'
                ? body.error.code
                : `http-${response.status}`;
            const source =
              body !== null && typeof body === 'object' && typeof body.source === 'string' ? body.source : undefined;
            setState({ phase: 'error', code, source });
          }
        } catch {
          if (aliveRef.current) setState({ phase: 'error', code: timedOut ? 'timeout' : 'network' });
        } finally {
          clearTimeout(timer);
          if (force) {
            busyRef.current = false;
            if (aliveRef.current) setBusy(false);
          }
        }
      }, []);

      /** Re-read the selected provider and reload when it changed. */
      const syncProvider = React.useCallback(() => {
        const { selection } = readModelSelection(sessionRef.current);
        const provider = typeof selection?.provider === 'string' ? selection.provider : '';
        if (provider !== providerRef.current) {
          providerRef.current = provider;
          return true;
        }
        return false;
      }, []);

      // Track the model directory so a click on another source reloads the pill
      // immediately, before any message is sent.
      React.useEffect(() => {
        syncProvider();
        let unsubscribe;
        try {
          const { store } = readModelSelection(sessionRef.current);
          if (store !== undefined && typeof store.subscribe === 'function') {
            unsubscribe = store.subscribe(() => {
              if (aliveRef.current && syncProvider()) void load({ force: true });
            });
          }
        } catch {
          unsubscribe = undefined;
        }
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe();
        };
      }, [load, syncProvider, sessionId]);

      React.useEffect(() => {
        aliveRef.current = true;
        void load();
        const interval = setInterval(() => {
          void load();
        }, REFRESH_INTERVAL_MS);
        const onFocus = () => {
          syncProvider();
          void load();
        };
        window.addEventListener('focus', onFocus);
        return () => {
          aliveRef.current = false;
          clearInterval(interval);
          window.removeEventListener('focus', onFocus);
        };
      }, [load, syncProvider]);

      const view = describe(state, t);
      const refreshing = busy || busyRef.current;
      return h(
        'span',
        { className: 'dsh-balance-pill-group' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-balance-pill',
            'data-phase': view.phase,
            'data-provider': typeof state.provider === 'string' ? state.provider : '',
            title: view.title,
            'aria-label': view.text,
            onClick: () => {
              syncProvider();
              void load({ force: true });
            },
          },
          h(WalletIcon),
          h('span', { className: 'dsh-balance-pill-label' }, view.text),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-balance-pill-refresh',
            'data-busy': refreshing ? 'true' : 'false',
            title: t('refreshNow'),
            'aria-label': t('refreshNow'),
            disabled: refreshing,
            onClick: (event) => {
              if (event !== null && typeof event.stopPropagation === 'function') event.stopPropagation();
              syncProvider();
              void load({ force: true });
            },
          },
          h(RefreshIcon),
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ensureStyles(), 'balance-pill: styles');
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'balance-pill: dictionaries');
        pluginCtx = ctx;
        try {
          modelDirectories = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : undefined;
        } catch {
          modelDirectories = undefined;
        }
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register({ name: SLOT, id: 'balance', order: 2, locale: NS }, BalancePill),
        );
      },
    };
  },
});
