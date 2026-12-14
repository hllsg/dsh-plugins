/* eslint-disable */
/**
 * dsh-session-cleanup - browser half.
 *
 * Adds a "Permanently delete conversation" action to each sidebar session row's
 * context menu, shows a destructive confirmation dialog, calls the Host route
 * POST /dsh-session-cleanup/delete, and refreshes the sidebar afterwards.
 *
 * This file is a hand-written DSH client bundle: plain JavaScript, no JSX, no
 * build step. Envelope: window.__ModuleLoader__.load({ id, factory }) where the
 * id equals the package name (the Host composes one client graph row per
 * package whose manifest declares dsh.client; see
 * @deepseek-ai/dsh-client-modules/lib/index.js:944-967 reconcilePackage ->
 * graphRow(packageName, ...)).
 *
 * Runtime imports are limited to platform seed modules (_baseline externals_):
 * "react" and "react/jsx-runtime". This plugin deliberately does NOT require
 * "@deepseek-ai/dsh-client-ui-primitives": the client-plugin guidance
 * (.recon/.../dsh-agent-preset/skills/cordis-plugin-development/references/
 * practices.md, "UI" section) forbids loading Harness Client packages as
 * modules and asks plugins to copy the primitive markup/CSS instead, keeping
 * only --dsw-alias-* theme tokens and the documented service APIs.
 *
 * Host contract (lib/index.js, Lead-owned):
 *   POST /dsh-session-cleanup/delete   content-type: application/json
 *   body:    {"sessionId":"session-<uuid>"}
 *   ok:      {"ok":true,"alreadyAbsent":<bool>,"removed":{...}}  (HTTP 200)
 *   failure: {"ok":false,"error":{"code","message","details"?}}  (HTTP 200)
 *   codes: session-live | session-active | invalid-session-id |
 *          delete-failed | untrusted-origin | method-not-allowed |
 *          invalid-request | internal-error
 */
window.__ModuleLoader__.load({
	id: "dsh-session-cleanup",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const jsxRuntime = require("react/jsx-runtime");
		const jsx = jsxRuntime.jsx;
		const jsxs = jsxRuntime.jsxs;

		//#region constants
		/** Locale namespace; keys mirror plugins/dsh-session-cleanup/locale/*.json "session-cleanup". */
		const NS = "session-cleanup";
		/** Host route that permanently deletes one session (same origin). */
		const ROUTE = "/dsh-session-cleanup/delete";
		/** Key registered under the `contextMenu.icon` slot. */
		const ICON_KEY = "session-cleanup.delete";
		/** Context-menu contribution id; built-in `session.archive` uses order 600. */
		const ACTION_ID = "session.cleanup.delete";
		/** After every built-in session action (copy-id 450, archive 600). */
		const ACTION_ORDER = 700;
		/** Give up on a stalled Host request instead of trapping the dialog. */
		const REQUEST_TIMEOUT_MS = 20000;
		/** Stable ids for the dialog's accessible name. */
		const DIALOG_TITLE_ID = "dsh-session-cleanup-dialog-title";
		/** Injected <style> tag identity (deduplicated across applies). */
		const CSS_TAG_ID = "dsh-session-cleanup/Dialog.module.css";
		//#endregion

		//#region styles
		/**
		 * Modal/button CSS copied from the host primitives (index-lh_YM6sT.css:
		 * `_root_14mp3_6`, `_mask_14mp3_18`, `_dialog_14mp3_33`, `_header_14mp3_71`,
		 * `_title_14mp3_79`, `_description_14mp3_108`, `_footer_14mp3_125`,
		 * `_outline_1ulci_56`) and re-prefixed. Only --dsw-alias-* theme tokens and
		 * host radius/elevation variables are used, so light/dark follow the app.
		 */
		const RAW_CSS = [
			".dsh-session-cleanup-overlay{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top, 24px)) 24px}",
			".dsh-session-cleanup-mask{position:absolute;inset:var(--dsh-frame-chrome-top, 0px) 0 0;backdrop-filter:var(--dsw-mask-blur)}",
			".dsh-session-cleanup-mask:after{content:\"\";position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1)}",
			".dsh-session-cleanup-dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(420px,100%);max-height:calc(100vh - 48px);overflow:auto;padding:22px 24px 24px;border:0;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);outline:none}",
			".dsh-session-cleanup-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}",
			".dsh-session-cleanup-body{margin:0;font-size:14px;line-height:22px;font-weight:400;color:var(--dsw-alias-label-primary)}",
			".dsh-session-cleanup-detail{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);word-break:break-word}",
			".dsh-session-cleanup-error{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary)}",
			".dsh-session-cleanup-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px}",
			".dsh-session-cleanup-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:72px;height:32px;padding:0 14px;border:.5px solid transparent;border-radius:var(--dsw-radius-sm, 8px);background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3));color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer}",
			".dsh-session-cleanup-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsh-session-cleanup-button:disabled{opacity:.5;cursor:default}",
			".dsh-session-cleanup-button--danger:not(:disabled){color:var(--dsw-alias-state-error-primary)}",
			".dsh-session-cleanup-button--danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}",
		].join("");
		const CSS = {
			overlay: "dsh-session-cleanup-overlay",
			mask: "dsh-session-cleanup-mask",
			dialog: "dsh-session-cleanup-dialog",
			title: "dsh-session-cleanup-title",
			body: "dsh-session-cleanup-body",
			detail: "dsh-session-cleanup-detail",
			error: "dsh-session-cleanup-error",
			footer: "dsh-session-cleanup-footer",
			button: "dsh-session-cleanup-button",
			danger: "dsh-session-cleanup-button--danger",
		};
		/**
		 * Inject the plugin stylesheet once. Called from apply (never from the
		 * factory body) and returns a cleanup that removes the tag again.
		 * @returns {() => void} disposer
		 */
		function ensureStyles() {
			if (typeof document === "undefined") return () => {};
			const selector = "style[data-plugin-css=" + JSON.stringify(CSS_TAG_ID) + "]";
			if (document.querySelector(selector) !== null) return () => {};
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-session-cleanup";
			tag.dataset.pluginCss = CSS_TAG_ID;
			tag.textContent = RAW_CSS;
			document.head.appendChild(tag);
			return () => {
				tag.remove();
			};
		}
		//#endregion

		//#region tiny snapshot store
		/**
		 * Minimal external store; the slot framework adapts it to a React hook
		 * (`inject: () => ({ hooks: { deletion: store } })` becomes the
		 * `useDeletion(selector)` prop, via useSyncExternalStore).
		 * @param {unknown} initial
		 */
		function createStore(initial) {
			let state = initial;
			const listeners = new Set();
			return {
				getSnapshot() {
					return state;
				},
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				set(next) {
					if (Object.is(next, state)) return;
					state = next;
					for (const listener of Array.from(listeners)) {
						try {
							listener();
						} catch (error) {
							console.error("[dsh-session-cleanup] store listener failed", error);
						}
					}
				},
			};
		}
		//#endregion

		//#region current-session detection
		/**
		 * Resolve the optional `sessions` client service lazily (services can be
		 * installed after this plugin's apply runs).
		 * @param {any} ctx
		 * @returns {any}
		 */
		function sessionsOf(ctx) {
			try {
				return typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
			} catch (error) {
				return undefined;
			}
		}

		/**
		 * The conversation currently on screen is the one retained through the
		 * "mainView" source; the workspace chrome itself uses
		 * `Object.values(ctx.sessions.list.getSnapshot().byId)
		 *    .find((row) => (row.retainedBy.mainView ?? 0) > 0)`
		 * (dsh-client-ui-workspace/lib/client.js:100 and friends).
		 *
		 * `known:false` means the list has not finished its first pull
		 * (SessionListPhase "pending"), so the safe move is to omit the action
		 * instead of risking a delete of the open conversation.
		 *
		 * @param {any} sessions
		 * @returns {{ known: boolean, id: string | null }}
		 */
		function detectCurrentSession(sessions) {
			const list = sessions === null || sessions === undefined ? undefined : sessions.list;
			if (list === null || list === undefined || typeof list.getSnapshot !== "function") return { known: false, id: null };
			let snapshot;
			try {
				snapshot = list.getSnapshot();
			} catch (error) {
				return { known: false, id: null };
			}
			if (snapshot === null || typeof snapshot !== "object") return { known: false, id: null };
			if (snapshot.phase !== "ready") return { known: false, id: null };
			const byId = snapshot.byId;
			if (byId === null || typeof byId !== "object") return { known: false, id: null };
			for (const row of Object.values(byId)) {
				if (row === null || typeof row !== "object") continue;
				const retainedBy = row.retainedBy;
				if (retainedBy === null || typeof retainedBy !== "object") continue;
				if ((retainedBy.mainView || 0) > 0 && typeof row.id === "string" && row.id !== "") return { known: true, id: row.id };
			}
			return { known: true, id: null };
		}
		//#endregion

		//#region host request
		/**
		 * Ask the Host to permanently delete one session. Never rejects.
		 * @param {string} sessionId
		 * @returns {Promise<{ok:true} | {ok:false, code:string, message:string}>}
		 */
		async function requestDelete(sessionId) {
			const controller = new AbortController();
			const timer = setTimeout(() => {
				controller.abort();
			}, REQUEST_TIMEOUT_MS);
			try {
				const response = await fetch(ROUTE, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId }),
					credentials: "same-origin",
					signal: controller.signal,
				});
				let payload = null;
				try {
					payload = await response.json();
				} catch (error) {
					payload = null;
				}
				if (payload !== null && typeof payload === "object" && payload.ok === true) return { ok: true };
				if (payload !== null && typeof payload === "object" && payload.ok === false) {
					const error = payload.error !== null && typeof payload.error === "object" ? payload.error : null;
					const code = error !== null && typeof error.code === "string" ? error.code : "";
					const message = error !== null && typeof error.message === "string" ? error.message : "";
					return { ok: false, code, message };
				}
				// A non-JSON 404/405 means the Host half is not mounted yet (the web
				// server answered with its own page instead of this plugin's JSON).
				if (response.status === 404 || response.status === 405) return { ok: false, code: "route-missing", message: "" };
				return { ok: false, code: "http-" + String(response.status), message: "" };
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") return { ok: false, code: "timeout", message: "" };
				return { ok: false, code: "network", message: "" };
			} finally {
				clearTimeout(timer);
			}
		}

		/**
		 * Map a Host failure to user-facing text. The Host reports domain
		 * failures as HTTP 200 + {"ok":false,"error":{code,message}}:
		 *   session-live       conversation open/live in a window
		 *   session-active     turn/job/subagent/schedule still running
		 *   invalid-session-id stale row
		 *   delete-failed      retryable
		 * @param {{ok:false, code:string, message:string}} result
		 * @param {(key: string, params?: Record<string, string>) => string} t
		 * @returns {string}
		 */
		function describeFailure(result, t) {
			switch (result.code) {
				case "session-live":
					return t("currentBlocked");
				case "session-active":
					return t("error.active");
				case "invalid-session-id":
					return t("error.stale");
				case "delete-failed":
					return t("error.retry");
				case "untrusted-origin":
				case "forbidden":
					return t("error.forbidden");
				case "route-missing":
					return t("error.unavailable");
				case "timeout":
					return t("error.timeout");
				case "network":
					return t("error.network");
				default:
					if (/^http-\d+$/.test(result.code)) return t("error.http", { status: result.code.slice(5) });
					return result.message !== "" ? result.message : t("error.unknown");
			}
		}
		//#endregion

		//#region dialog
		/**
		 * Keep Tab focus inside the dialog (native Modal behavior this plugin
		 * reimplements because Client primitives cannot be imported as modules).
		 * @param {KeyboardEvent} event
		 * @param {HTMLElement} container
		 */
		function trapTab(event, container) {
			const nodes = container.querySelectorAll(
				'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
			);
			const focusable = Array.from(nodes);
			if (focusable.length === 0) {
				event.preventDefault();
				return;
			}
			const first = focusable[0];
			const last = focusable[focusable.length - 1];
			const active = document.activeElement;
			const inside = active !== null && container.contains(active);
			if (event.shiftKey) {
				if (!inside || active === first) {
					event.preventDefault();
					last.focus();
				}
				return;
			}
			if (!inside || active === last) {
				event.preventDefault();
				first.focus();
			}
		}

		/**
		 * Destructive confirmation overlay for one session.
		 * Props come from the `shell.overlay` registration: `hooks.deletion` is
		 * adapted to `useDeletion(selector)`, `locale: NS` supplies `t`, and
		 * `inject` supplies the stable close/confirm callbacks.
		 */
		function SessionCleanupDeleteDialog({ useDeletion, close, confirm, t }) {
			const request = useDeletion((state) => state);
			const dialogRef = React.useRef(null);
			const cancelRef = React.useRef(null);
			const open = request !== null;
			const deleting = open && request.phase === "deleting";
			// Read the latest in-flight state from listeners without re-running the
			// focus/escape effect on every phase transition.
			const deletingRef = React.useRef(deleting);
			deletingRef.current = deleting;
			React.useEffect(() => {
				if (!open) return undefined;
				const previous = typeof document !== "undefined" ? document.activeElement : null;
				// Focus the safe choice (Cancel) when the dialog opens.
				if (cancelRef.current !== null && typeof cancelRef.current.focus === "function") cancelRef.current.focus();
				const onKeyDown = (event) => {
					if (event.key === "Escape") {
						if (!deletingRef.current) {
							event.preventDefault();
							event.stopPropagation();
							close();
						}
						return;
					}
					if (event.key === "Tab" && dialogRef.current !== null) trapTab(event, dialogRef.current);
				};
				document.addEventListener("keydown", onKeyDown, true);
				return () => {
					document.removeEventListener("keydown", onKeyDown, true);
					if (previous !== null && typeof previous.focus === "function") previous.focus();
				};
			}, [open, close]);
			if (!open) return null;
			const onBackdrop = (event) => {
				if (deleting) return;
				event.preventDefault();
				close();
			};
			return jsxs("div", {
				className: CSS.overlay,
				onMouseDown: (event) => {
					if (event.target === event.currentTarget) onBackdrop(event);
				},
				children: [
					jsx("div", { className: CSS.mask, "aria-hidden": true, onMouseDown: onBackdrop }),
					jsxs("div", {
						ref: dialogRef,
						className: CSS.dialog,
						role: "dialog",
						"aria-modal": "true",
						"aria-labelledby": DIALOG_TITLE_ID,
						tabIndex: -1,
						onMouseDown: (event) => {
							event.stopPropagation();
						},
						children: [
							jsx("h2", { id: DIALOG_TITLE_ID, className: CSS.title, children: t("confirmTitle") }),
							jsx("p", { className: CSS.body, children: t("confirmBody") }),
							jsx("p", { className: CSS.body, children: t("confirmChildren") }),
							jsx("p", { className: CSS.detail, children: t("dialog.target", { title: request.displayTitle }) }),
							request.error === null ? null : jsx("div", { role: "alert", className: CSS.error, children: request.error }),
							jsxs("div", {
								className: CSS.footer,
								children: [
									jsx("button", {
										ref: cancelRef,
										type: "button",
										className: CSS.button,
										disabled: deleting,
										onClick: close,
										children: t("confirmCancel"),
									}),
									jsx("button", {
										type: "button",
										className: CSS.button + " " + CSS.danger,
										disabled: deleting,
										onClick: confirm,
										children: deleting ? t("deleting") : t("confirmOk"),
									}),
								],
							}),
						],
					}),
				],
			});
		}

		/** Menu icon: the plugin's own trash glyph (index.svg artwork, 16px). */
		function TrashIcon() {
			return jsxs("svg", {
				viewBox: "0 0 16 16",
				width: 16,
				height: 16,
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.5,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": true,
				focusable: "false",
				children: [
					jsx("path", { d: "M2.5 4.5h11" }),
					jsx("path", { d: "M6 4.5V3.2a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.3" }),
					jsx("path", { d: "M4.2 4.5l.6 8.1a1.2 1.2 0 0 0 1.2 1.1h4a1.2 1.2 0 0 0 1.2-1.1l.6-8.1" }),
					jsx("path", { d: "M6.7 6.8v4.4M9.3 6.8v4.4" }),
				],
			});
		}
		//#endregion

		//#region dictionaries
		/**
		 * Simplified Chinese dictionary (default locale). Keys match
		 * plugins/dsh-session-cleanup/locale/zh.json "session-cleanup"; the extra
		 * keys are client-only (dialog target line, child-conversation warning,
		 * per-code failure text).
		 */
		const zh = {
			menu: "永久删除…",
			confirmTitle: "确定永久删除这个对话？",
			confirmBody: "该对话及其全部消息将从磁盘删除。与归档不同，此操作无法撤销。",
			confirmChildren: "在该对话下创建的子对话（子代理会话）也会一并永久删除。",
			"dialog.target": "目标对话：{title}",
			confirmOk: "永久删除",
			confirmCancel: "取消",
			deleting: "正在删除…",
			deleted: "对话已删除",
			failed: "删除对话失败",
			currentBlocked: "不能永久删除你当前正在查看的对话。",
			"error.active": "该对话仍有正在运行的任务，请先停止后再删除。",
			"error.stale": "会话 ID 无效或已过时，未删除任何内容。",
			"error.retry": "删除失败，请重试。",
			"error.forbidden": "请求被拒绝：只能从本机 DSH 界面删除对话。",
			"error.unavailable": "删除服务不可用（路由未挂载），插件可能尚未安装完成。",
			"error.timeout": "删除请求超时，请重试。",
			"error.network": "无法连接删除服务，请稍后重试。",
			"error.http": "删除失败（HTTP {status}）。",
			"error.unknown": "删除失败，请重试。",
			"error.missing": "缺少会话 ID，无法删除。",
			"error.inflight": "正在删除该对话，请稍候。",
		};
		/** English dictionary, key-identical to the Chinese source of truth. */
		const en = {
			menu: "Permanently delete…",
			confirmTitle: "Permanently delete this conversation?",
			confirmBody: "This conversation and all of its messages will be deleted from disk. Unlike archiving, this cannot be undone.",
			confirmChildren: "Subagent conversations created under this conversation will be permanently deleted with it.",
			"dialog.target": "Target conversation: {title}",
			confirmOk: "Delete permanently",
			confirmCancel: "Cancel",
			deleting: "Deleting…",
			deleted: "Conversation deleted",
			failed: "Could not delete the conversation",
			currentBlocked: "You cannot permanently delete the conversation you are currently viewing.",
			"error.active": "A turn or job is still running in this conversation. Stop it first.",
			"error.stale": "The session id is invalid or stale; nothing was deleted.",
			"error.retry": "The deletion failed. Try again.",
			"error.forbidden": "The request was refused; conversations can only be deleted from the local DSH UI.",
			"error.unavailable": "The delete service is unavailable (route not mounted); the plugin may not be installed completely.",
			"error.timeout": "The delete request timed out. Try again.",
			"error.network": "Could not reach the delete service. Try again later.",
			"error.http": "Delete failed (HTTP {status}).",
			"error.unknown": "Delete failed. Try again.",
			"error.missing": "The session id is missing; nothing was deleted.",
			"error.inflight": "This conversation is already being deleted. Please wait.",
		};
		//#endregion

		//#region apply
		/**
		 * Required services. `sessions` is intentionally NOT required: it is read
		 * lazily so the plugin still activates on a client without that service
		 * and simply refuses to offer the action while it cannot prove that a row
		 * is not the open conversation.
		 */
		const inject = ["slots", "locale", "contextMenus"];

		/** @param {any} ctx cordis client root context */
		function apply(ctx) {
			ctx.effect(() => ensureStyles(), "session-cleanup: styles");
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "session-cleanup: dictionaries");
			const t = ctx.locale.bind(NS);

			/** Dialog request state, or null while the dialog is closed. */
			const dialog = createStore(null);
			/** Session ids with a delete request in flight (double-submit guard). */
			const inflight = new Set();

			/** Close the dialog unless a deletion is in flight. */
			const close = () => {
				const state = dialog.getSnapshot();
				if (state === null || state.phase === "deleting") return;
				dialog.set(null);
			};

			/**
			 * Open the confirmation dialog for one session row.
			 * @param {string} sessionId
			 * @param {string} displayTitle
			 */
			const open = (sessionId, displayTitle) => {
				const state = dialog.getSnapshot();
				if (state !== null && state.phase === "deleting") return;
				dialog.set({ sessionId, displayTitle, phase: "confirm", error: null });
			};

			/**
			 * Refresh the sidebar projection after a successful delete. The list
			 * merge drops sessions absent from the Host baseline
			 * (dsh-api-session-controller/lib/client.js mergeOrderedBaseline), which
			 * removes the row; reloading the page is the guaranteed fallback when
			 * the service is missing or still returns the deleted row.
			 * @param {string} sessionId
			 */
			const refreshSidebar = async (sessionId) => {
				const sessions = sessionsOf(ctx);
				if (sessions !== null && sessions !== undefined && typeof sessions.refresh === "function") {
					try {
						await sessions.refresh();
						const list = sessions.list;
						const snapshot = list !== null && list !== undefined && typeof list.getSnapshot === "function" ? list.getSnapshot() : null;
						const byId = snapshot !== null && typeof snapshot === "object" ? snapshot.byId : null;
						if (byId !== null && typeof byId === "object" && !Object.prototype.hasOwnProperty.call(byId, sessionId)) return;
					} catch (error) {
						console.error("[dsh-session-cleanup] session list refresh failed", error);
					}
				}
				if (typeof window !== "undefined" && window.location !== undefined && typeof window.location.reload === "function") window.location.reload();
			};

			/** Confirm + delete the target in the dialog. */
			const confirm = async () => {
				const state = dialog.getSnapshot();
				if (state === null || state.phase === "deleting") return;
				const sessionId = state.sessionId;
				if (typeof sessionId !== "string" || sessionId === "") {
					dialog.set({ ...state, error: t("error.missing") });
					return;
				}
				// Re-check: the user may have opened this conversation while the
				// dialog was up, and the Host refuses any live session anyway.
				const current = detectCurrentSession(sessionsOf(ctx));
				if (current.known && current.id === sessionId) {
					dialog.set({ ...state, error: t("currentBlocked") });
					return;
				}
				if (inflight.has(sessionId)) {
					dialog.set({ ...state, error: t("error.inflight") });
					return;
				}
				inflight.add(sessionId);
				dialog.set({ ...state, phase: "deleting", error: null });
				const result = await requestDelete(sessionId);
				inflight.delete(sessionId);
				if (result.ok) {
					dialog.set(null);
					ctx.contextMenus.notify(t("deleted"), true);
					void refreshSidebar(sessionId);
					return;
				}
				dialog.set({ ...state, phase: "confirm", error: describeFailure(result, t) });
			};

			// Menu contribution: one destructive action per non-open session row.
			ctx.effect(
				() =>
					ctx.contextMenus.register({
						id: ACTION_ID,
						target: "session",
						order: ACTION_ORDER,
						// Re-resolve labels on language switches and re-run the
						// current-session guard when the retained session list changes.
						observe: () => {
							const sessions = sessionsOf(ctx);
							const list = sessions === null || sessions === undefined ? undefined : sessions.list;
							return list !== null && list !== undefined ? [ctx.locale, list] : [ctx.locale];
						},
						resolve: ({ sessionId, displayTitle }) => {
							if (typeof sessionId !== "string" || sessionId === "") return [];
							const current = detectCurrentSession(sessionsOf(ctx));
							// Hide the action while the open conversation is unknown: the
							// Host refuses live sessions, but the client must never offer a
							// delete for the conversation on screen.
							if (!current.known || current.id === sessionId) return [];
							const title = typeof displayTitle === "string" && displayTitle !== "" ? displayTitle : sessionId;
							return [
								{
									id: "delete",
									label: t("menu"),
									icon: { key: ICON_KEY },
									danger: true,
									separatorBefore: true,
									afterContent: true,
									run: () => {
										const now = detectCurrentSession(sessionsOf(ctx));
										if (now.known && now.id === sessionId) {
											ctx.contextMenus.notify(t("currentBlocked"), false);
											return;
										}
										const state = dialog.getSnapshot();
										if (state !== null && state.phase === "deleting") {
											ctx.contextMenus.notify(t("error.inflight"), false);
											return;
										}
										open(sessionId, title);
									},
								},
							];
						},
					}),
				"session-cleanup: session menu",
			);

			// Menu icon next to the label (keyed child slot of shell.overlay,
			// registered by dsh-client-ui-context-menu).
			ctx.slots.inject("contextMenu.icon", function* () {
				yield ctx.slots.register({ name: "contextMenu.icon", key: ICON_KEY }, TrashIcon);
			});

			// Always-mounted overlay hosting the confirmation dialog.
			ctx.slots.inject("shell.overlay", () =>
				ctx.slots.register(
					{
						name: "shell.overlay",
						id: "session-cleanup.delete-dialog",
						locale: NS,
						inject: () => ({
							hooks: { deletion: dialog },
							close,
							confirm,
						}),
					},
					SessionCleanupDeleteDialog,
				),
			);
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
