window.__ModuleLoader__.load({
  id: 'dsh-usage-cost',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'usage-cost';
    const SLOT = 'conversation.chat.assistant-actions';
    const STYLE_ID = 'dsh-usage-cost/styles';

    const zh = {
      estimate: '本轮费用估算',
      input: '未命中输入',
      cacheHit: '缓存命中',
      output: '输出',
      tierFlash: 'Flash',
      tierPro: 'Pro',
      peak: '高峰价',
      offpeak: '空闲价',
      note: '按 DeepSeek 官方价目估算，实际以账单为准',
    };
    const en = {
      estimate: 'Estimated turn cost',
      input: 'Uncached input',
      cacheHit: 'Cache hit',
      output: 'Output',
      tierFlash: 'Flash',
      tierPro: 'Pro',
      peak: 'peak price',
      offpeak: 'off-peak price',
      note: 'Estimated from DeepSeek list prices; the invoice is authoritative',
    };

    // CNY per 1M tokens, DeepSeek official list price captured 2026-11-24
    // (https://api-docs.deepseek.com/zh-cn/quick_start/pricing).
    // Peak = Beijing time Mon-Fri 09:00-12:00 and 14:00-18:00 excluding Chinese
    // statutory holidays; off-peak is half of the peak price.
    const TIERS = {
      flash: { hit: 0.02, miss: 1, out: 4, peak: { hit: 0.04, miss: 2, out: 8 } },
      pro: { hit: 0.15, miss: 4.5, out: 13.5, peak: { hit: 0.3, miss: 9, out: 27 } },
    };

    const beijingClock = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const plainNumber = new Intl.NumberFormat('en-US');

    const CSS = [
      '[data-plugin="dsh-usage-cost"]{order:1;box-sizing:border-box;display:inline-flex;align-items:center;'
        + 'height:calc(28px + var(--dsh-content-font-delta,0px));padding:0 8px;margin-left:4px;'
        + 'border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);'
        + 'font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);'
        + 'line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));'
        + 'font-variant-numeric:tabular-nums;white-space:nowrap;cursor:default}',
      '@media (hover:hover){[data-plugin="dsh-usage-cost"]:hover{'
        + 'background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
    ].join('');

    function isPeakTime(ms) {
      const fields = {};
      for (const part of beijingClock.formatToParts(new Date(ms))) fields[part.type] = part.value;
      if (fields.weekday === 'Sat' || fields.weekday === 'Sun') return false;
      const minutes = Number(fields.hour) * 60 + Number(fields.minute);
      return (minutes >= 540 && minutes < 720) || (minutes >= 840 && minutes < 1080);
    }

    function tierOf(usage) {
      const routes = Array.isArray(usage.routes) ? usage.routes : [];
      const model = routes.map((route) => String((route && route.model) || '')).join(' ').toLowerCase();
      return /pro|v4-pro|v4\.1-pro/.test(model) ? 'pro' : 'flash';
    }

    function costOf(usage, time) {
      const tier = TIERS[tierOf(usage)] || TIERS.flash;
      const peak = isPeakTime(typeof time === 'number' ? time : Date.now());
      const rates = peak ? tier.peak : tier;
      const missTokens = (usage.uncachedInputTokens || 0) + (usage.cacheWriteTokens || 0);
      const hitTokens = usage.cacheReadTokens || 0;
      const outTokens = usage.outputTokens || 0;
      return {
        tier: tierOf(usage),
        peak,
        rates,
        missTokens,
        hitTokens,
        outTokens,
        cny: (missTokens * rates.miss + hitTokens * rates.hit + outTokens * rates.out) / 1e6,
      };
    }

    function formatCny(value) {
      if (!(value > 0)) return '0';
      if (value >= 1) return value.toFixed(2);
      if (value >= 0.01) return value.toFixed(3);
      if (value >= 0.0001) return value.toFixed(4);
      return '<0.0001';
    }

    function formatTokens(value) {
      if (value >= 1e6) return (value / 1e6).toFixed(1) + 'M';
      if (value >= 1e3) return (value / 1e3).toFixed(1) + 'k';
      return String(value);
    }

    function findTurnData(snapshot, messageId) {
      if (typeof messageId !== 'string' || messageId.length === 0) return null;
      const order = snapshot.order || [];
      for (let index = order.length - 1; index >= 0; index--) {
        const node = snapshot.nodes.get(order[index]);
        if (node === void 0 || node.kind !== 'turn-tail') continue;
        const data = node.data || {};
        const closing = data.closing;
        if (closing != null && closing.finalNode != null && closing.finalNode.messageId === messageId) return data;
      }
      return null;
    }

    // DSH's own turn-usage aggregation yields no tokenUsage when an attempt in the
    // turn failed without a usage sample (e.g. a 502 retry, marked invalid). Fall
    // back to summing the per-step usage carried by this turn's assistant-step
    // nodes in the chat projection.
    function sumStepUsage(snapshot, turn) {
      const order = snapshot.order || [];
      let input = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      let output = 0;
      let steps = 0;
      for (const key of order) {
        const node = snapshot.nodes.get(key);
        if (node === void 0 || node.kind !== 'assistant-step') continue;
        const data = node.data || {};
        if (data.turn !== turn) continue;
        const usage = data.usage;
        if (usage == null) continue;
        input += usage.inputTokens || 0;
        cacheRead += usage.cacheReadTokens || 0;
        cacheWrite += usage.cacheWriteTokens || 0;
        output += usage.outputTokens || 0;
        steps += 1;
      }
      if (steps === 0) return null;
      return {
        uncachedInputTokens: input,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        outputTokens: output,
        totalTokens: input + cacheRead + cacheWrite + output,
        fallback: true,
      };
    }

    function usageOf(snapshot, data) {
      if (data.tokenUsage != null) return data.tokenUsage;
      return sumStepUsage(snapshot, data.turn);
    }

    const labelCache = new WeakMap();

    function costLabel(snapshot, data) {
      const usage = usageOf(snapshot, data);
      if (usage == null) return '';
      let label = labelCache.get(usage);
      if (label === void 0) {
        label = '≈¥' + formatCny(costOf(usage, data.time).cny);
        // When the host's own per-turn usage is unavailable, DSH shows no
        // 「用量 … tok」 pill either, so carry the token total here.
        if (usage.fallback === true) label += ' · ' + formatTokens(usage.totalTokens || 0) + ' tok';
        labelCache.set(usage, label);
      }
      return label;
    }

    function selectCost(snapshot, messageId) {
      const data = findTurnData(snapshot, messageId);
      if (data === null) return '';
      return costLabel(snapshot, data);
    }

    function describe(snapshot, messageId, t) {
      const data = findTurnData(snapshot, messageId);
      if (data === null) return '';
      const usage = usageOf(snapshot, data);
      if (usage == null) return '';
      const cost = costOf(usage, data.time);
      const tierLabel = cost.tier === 'pro' ? t('tierPro') : t('tierFlash');
      const period = cost.peak ? t('peak') : t('offpeak');
      const lines = [
        t('estimate') + ': ≈¥' + formatCny(cost.cny),
      ];
      if (usage.fallback === true) {
        lines.push(t('count') + ': ' + plainNumber.format(usage.totalTokens || 0) + ' tok');
      }
      lines.push(
        t('input') + ' ' + plainNumber.format(cost.missTokens) + ' × ¥' + cost.rates.miss + '/M',
        t('cacheHit') + ' ' + plainNumber.format(cost.hitTokens) + ' × ¥' + cost.rates.hit + '/M',
        t('output') + ' ' + plainNumber.format(cost.outTokens) + ' × ¥' + cost.rates.out + '/M',
        tierLabel + ' · ' + period,
        t('note'),
      );
      return lines.join(' · ');
    }

    function safeSelect(fn) {
      return (snapshot) => {
        try {
          return fn(snapshot);
        } catch (error) {
          return '';
        }
      };
    }

    function CostPill(props) {
      const useChat = typeof props.useChat === 'function' ? props.useChat : null;
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const messageId = props.messageId;
      const label = useChat === null ? '' : useChat(safeSelect((snapshot) => selectCost(snapshot, messageId)));
      if (label === '') return null;
      let detail = '';
      try {
        detail = useChat((snapshot) => describe(snapshot, messageId, t));
      } catch (error) {
        detail = '';
      }
      return h(
        'span',
        {
          'data-plugin': 'dsh-usage-cost',
          title: detail,
          'aria-label': detail,
          role: 'note',
        },
        label,
      );
    }

    function ensureStyles() {
      if (typeof document === 'undefined') return () => {};
      const selector = 'style[data-plugin-css="' + STYLE_ID + '"]';
      const existing = document.querySelector(selector);
      if (existing !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        if (tag.parentNode !== null) tag.parentNode.removeChild(tag);
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ensureStyles(), 'usage-cost: styles');
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'usage-cost: dictionaries');
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register({ name: SLOT, id: 'usage-cost', order: 10, locale: NS }, CostPill),
        );
      },
    };
  },
});
