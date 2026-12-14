export const name = 'dsh-usage-cost';

/**
 * Host half of the plugin: it has no host behavior.
 *
 * The per-turn token buckets already live in the browser chat projection
 * (`turn-tail` node data assembled by @deepseek-ai/dsh-client-ui-chat), so the
 * client half computes and renders the estimated CNY cost entirely on its own.
 * The plugin still ships a host entry because every bundle is linked into the
 * host cordis tree; this function simply registers nothing.
 */
export function apply() {}
