# dsh-session-cleanup

给 DSH（DeepSeek Harness）侧边栏的每个对话行增加「永久删除」动作：把对话连同其全部消息
从磁盘彻底删除，而不是像归档那样只是隐藏。

- Host 半边：`POST /dsh-session-cleanup/delete`，请求体 `{ "sessionId": "session-<uuid>" }`，
  成功 `{"ok":true}`，失败 `{"ok":false,"error":{"code","message"}}`。
- Client 半边：对话行的右键/更多菜单里出现「永久删除…」，弹出确认对话框，确认后调用上面的
  路由；删除完成后刷新对话列表。
- 安全护栏：拒绝删除**当前正在查看/运行**的对话；对话若有 subagent 子会话，会级联删除其子
  会话；删除不可撤销（这是本插件与「归档」的核心区别）。
- 安装/卸载完全走 DSH 官方插件机制（`plugin_manager` / 应用内插件管理器），**不需要也不允许**
  手改 profile 的 `package.json`、`cordis.patch.yml`，或在 profile 目录里执行 pnpm。

> 说明：本仓库的 `.recon/install-notes.md` 记录了 0.2.2-rc.1 桌面版 profile 的安装/激活路径
> 与逐条代码证据（含 `plugin_manager`、HMR、linked-dir 语义、重启要求），可作为排查依据。

## 前置条件

- 已在 DSH **0.3.0-rc.1** 上验证（按 0.2.2-rc.1 接口开发）
- 首次在新机器安装请看仓库根目录的 [INSTALL.md](../INSTALL.md)

- DSH Desktop 0.2.2-rc.1（或兼容的 0.2.x 桌面版）。
- 本目录在**工作区**里（例如 `<插件目录绝对路径>\dsh-session-cleanup`），
  不需要复制到 `$DSH_HOME`。
- 只有在「替换已安装的同名包」时才需要重启 DSH；首次安装可热生效，见下文。

## 安装

### 方式 A：让 agent 通过 `plugin_manager` 工具安装（推荐）

把下面这条指令交给当前会话的 agent（或自己调用 `plugin_manager` 工具）：

```
action: install_bundle
target: <插件目录绝对路径>\dsh-session-cleanup
```

要点：

- `target` 必须是**包目录的绝对路径**；`install_bundle` 会自己完成依赖写入、bundle 选择和
  激活（本地目录会以 `link:` 方式链接到工作区，不会复制）。
- 该操作需要一次性 approve `danger-full-access`（插件 host 代码在沙箱外运行）。
- 不需要 `approvedBuilds`：本包没有安装脚本。
- 安装结果看返回值里的 `application` 字段（`applied` = 已生效，`restart-required` = 需重启，
  `failed` = 失败并附 nextStep），不要只看日志或进程列表。

### 方式 B：应用内 Plugin Manager

DSH Desktop 的 Plugin Manager / 插件市场面板里选择「从本地目录安装」，选中本目录即可；
面板底层使用同一个安装管线。

安装前可先跑清单自检（离线、只读、不碰 profile）：

```
node plugins\dsh-session-cleanup\scripts\check-manifest.mjs
```

期望输出末行 `RESULT: PASS`（exit 0）。当前应显示 `20 passed, 0 failed`；`WARN` 只是
提示 `files[]` 里暂未命中的条目，不影响安装。

## 验证

插件是否真的挂载，用 HTTP 冒烟测试（不会删除任何真实对话：探针 id 是随机的
`session-verify-…`，必然不存在）：

```
node plugins\dsh-session-cleanup\scripts\verify.mjs --url http://127.0.0.1:<端口> --expect-live
```

- 端口：桌面应用启动时选定，界面地址形如 `http://127.0.0.1:51081`（默认按 58495，端口不同
  时用 `--url` 或环境变量 `DSH_GUI_URL` 指定）。
- 退出码：`0` = `ACTIVE`（路由已挂载，返回 JSON）；`2` = `NOT MOUNTED`（未安装/未激活）；
  `1` = 失败（连不上或响应异常）。加 `--expect-live` 后，除 `ACTIVE` 外一律 exit 1，适合作为
  安装后的硬性门禁。
- 脚本先向一个随机未知路径发基线请求，用来区分「路由不存在」与「插件拒绝了这个会话 id」。

激活确认还可以用 `cordis_inspect_query` 查看 entry id `session-cleanup` 是否在运行；
`list_plugins` 只代表已保存的选择，不等于已激活（见官方
`dsh-agent-preset/skills/cordis-plugin-development/SKILL.md`）。

## 生效方式：HMR、刷新还是重启？

桌面版 profile 启用了 `@deepseek-ai/dsh-hmr`：安装/启用/禁用普通插件会热重组（约 1–2 秒），
**无需刷新页面、无需重启 Host**（`dsh-client-hmr/README.zh.md`）。

- **首次安装本插件**：`install_bundle` 返回 `application: "applied"` 即已生效；侧边栏菜单若
  未立刻出现，按 Ctrl+R 刷新窗口即可；返回 `restart-required` 时才需要重启 DSH。
- **替换/升级已安装的同名包**（同名但代码变了）：不会热加载新的 JS 模块代，**必须重启 DSH**
  （`restart-required` 原因通常是 `module-comparison` / `package-moved`）。
- 菜单项出现但点击无效：先确认 `verify.mjs --expect-live` 是否 `ACTIVE`，再检查 DevTools
  Console / Host 日志里的 `/dsh-session-cleanup/delete` 报错。

## 禁用、卸载与回滚

```
# 禁用（保留已安装文件，只关闭插件行；热生效，无需重启）
action: set_plugin  target: session-cleanup   enabled: false

# 重新启用
action: set_plugin  target: session-cleanup   enabled: true

# 彻底卸载（移除依赖与 bundle 选择，pnpm remove 掉安装目录；热生效）
action: remove_bundle  target: dsh-session-cleanup
```

- `remove_bundle` 只对 `list_bundles` 标记为 `removable` 的条目可用；若插件行正在使用中会
  报 `bundle-in-use`，先 `set_plugin false` 再卸载。
- 回滚：卸载即回滚，工作区里的本目录不会被改动；如需重装再执行一次 `install_bundle`。
- 禁用/卸载后可用 `verify.mjs` 确认：未加 `--expect-live` 时应为 `NOT MOUNTED`（exit 2）。

## 安全须知

- **永久删除不可撤销**：确认对话框是最后一道闸，删除后对话及其消息从磁盘消失，无法从 UI
  找回；不要把它当归档用。
- 插件**拒绝**删除当前正在查看/运行的对话（返回 `session-live` / `session-active` 结构化错误）。
- 对话有 subagent 子会话时，删除会**级联**清理子会话，避免留下孤儿数据。
- 本插件只写会话数据：不修改 profile 配置、不写 `package.json`/`cordis.patch.yml`、
  不在 profile 里跑 pnpm（这是官方对 bundle 的要求，安装动作由 `install_bundle` 完成）。
- 安装/卸载请使用本文的方式，不要手工往 profile `node_modules` 里拷贝或做符号链接：手工改动
  后 HMR 可能要求重启，且 `install_bundle` 的状态会对不上。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `verify.mjs` 连不上 | 确认桌面应用在运行、端口是当前 GUI 的端口；用 `--url http://127.0.0.1:<端口>`。 |
| `NOT MOUNTED`（exit 2） | 插件未安装或未激活：跑 `install_bundle`；刚安装时等 1–2 秒 HMR，或 Ctrl+R。 |
| `plugin_manager` 报 version/peer 不兼容 | 检查 `engines.dsh` / DSH peer 依赖范围是否覆盖当前运行时版本。 |
| `application: "overridden"` | 有更高优先级的 profile patch 覆盖了本插件行，检查 profile 的 `cordis.patch.yml`。 |
| `application: "restart-required"` | 按返回的 `restartReason` 重启 DSH 后重试（替换同名包时属预期）。 |
| 菜单项不出现/不刷新 | Ctrl+R 刷新窗口；仍不出现则重启 DSH；再不行检查 Host 日志里的 client bundle 加载错误。 |
| 删除报错 `session-live` / `session-active` | 正常护栏：该对话正在当前查看或仍有运行中的工作，切换/停止后再删。 |
| 手动改过 profile 后状态混乱 | 用 `list_bundles` 查看真实状态，必要时 `remove_bundle` 后重新 `install_bundle`。 |

## 开发结构

```
plugins/dsh-session-cleanup/
  package.json          # bundle 清单：exports ".", "./client", "./locale/*.json", "./icon"
                        # dsh.bundle.patch、dsh.client{platform:'web',immediately,inject}
  cordis.patch.yml      # - insert: id session-cleanup / name 'dsh-session-cleanup'
  lib/index.js          # host 插件入口（注册 HTTP 路由，inject ctx.http/ctx.workspace 等）
  lib/delete.js         # 删除实现：会话数据、子会话级联、当前会话护栏
  lib/http.js           # 路由接线与错误响应
  client/client.js      # 浏览器半边：对话行菜单项 + 确认对话框
  locale/{en,zh}.json   # 插件列表显示用 meta.title/meta.description + UI 文案
  icon.svg              # 插件图标（≤256 KiB，包内路径）
  scripts/check-manifest.mjs  # 安装前清单自检（离线/只读）
  scripts/verify.mjs          # 安装后 HTTP 冒烟测试（--expect-live 硬门禁）
  test/run.mjs                # host 半边单元/集成测试
```

修改代码后：

- 宿主逻辑（`lib/**`、`client/**`）：重新跑测试；已安装状态下**替换同名包必须重启 DSH**
  才能加载新模块；只是调试时也可以先 `set_plugin false` 再 `true` 触发热重组。
- 清单/元数据（`package.json`、locale、icon、patch）：改完跑
  `scripts/check-manifest.mjs`，再按需 `remove_bundle` + `install_bundle`。
