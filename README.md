# DSH Local Plugins

Three small DeepSeek Harness (DSH) desktop-app plugins. Pure JavaScript, **zero third-party dependencies**, no native modules, no telemetry, no network calls of their own (except the balance query, which goes to the official DeepSeek endpoint).

| Plugin | What it does | Where it hooks in |
| --- | --- | --- |
| [`dsh-session-cleanup`](./dsh-session-cleanup) | Permanently delete a conversation from the sidebar context menu (DSH only archives by default). Cascades to subagent sessions, cleans workspace.json and the projection cache. | Session context menu + `shell.overlay` confirm dialog + host HTTP route `POST /dsh-session-cleanup/delete` |
| [`dsh-usage-cost`](./dsh-usage-cost) | Shows the estimated CNY cost of each completed turn next to the built-in per-turn token usage. | `conversation.chat.assistant-actions` slot (client only) |
| [`dsh-balance-pill`](./dsh-balance-pill) | Shows the current model source's balance in the composer dock, with a manual ⟳ refresh. Follows the session's model source (account wallet vs. API key) as soon as you switch models. | `conversation.composer.dock` slot + host HTTP route `GET /dsh-balance-pill/balance` |

## Compatibility

Developed against DSH **0.2.2-rc.1**, verified working on DSH **0.3.0-rc.1** (host routes mounted, client slots active, balance pill end-to-end). Because they use internal DSH extension points, a future DSH release may require small updates:

- `dsh-session-cleanup` – uses `sessions`, `sessionProjections`, `webServer` host services and `conversation.chat.*`/`shell.overlay` client slots
- `dsh-usage-cost` – uses `conversation.chat.assistant-actions` and the chat snapshot (`turn-tail` nodes)
- `dsh-balance-pill` – uses `credentials`, `sessionProjections`, `modelDirectories`, `agentDefaultModel` and the composer dock slot

Each plugin ships an offline manifest checker that also validates the parts that can be checked statically:

```bash
node plugins/dsh-session-cleanup/scripts/check-manifest.mjs --plugin-dir plugins/<plugin-name>
# expect: RESULT: PASS
```

## Install

> New machine? Follow the step-by-step **[INSTALL.md](./INSTALL.md)** (Chinese).

Do **not** copy a plugin folder into the DSH profile by hand. Install it through DSH's plugin manager so the profile gets a `link:` dependency and the bundle is activated:

Ask an agent in DSH:

```
plugin_manager({ action: "install_bundle", target: "<absolute path to the plugin folder>" })
```

or use **DSH → Plugins → install from local directory** in the GUI.

Notes:

- The plugin folder must stay where it is after installation (`link:` points at it). Moving or deleting it breaks the plugin.
- A first install is hot-applied in ~1–2 s (no restart). Replacing the same plugin name with edited code needs a DSH restart; edited client code alone can be picked up with `Ctrl+R`.
- `dsh-session-cleanup` and `dsh-balance-pill` register host routes, so installing them needs the `danger-full-access` approval once.

## Disable / remove

```
plugin_manager({ action: "set_plugin",  target: "<entryId>", enabled: false })
plugin_manager({ action: "remove_bundle", target: "dsh-session-cleanup" })
```

## Security

- No API keys, tokens, cookies or private keys are stored in this repository.
- `dsh-balance-pill` reads the `DEEPSEEK_API_KEY` credential through DSH's credential service at request time; the key is never written to disk by the plugin.
- `dsh-session-cleanup` only deletes sessions inside the local DSH data directory, refuses live/active sessions, and validates ids strictly (it cannot be pointed at arbitrary paths).

## License

MIT
