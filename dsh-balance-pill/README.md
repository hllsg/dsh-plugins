# dsh-balance-pill

在聊天输入框下方的用量统计（token / 对话用量）旁边，显示**当前模型源余额**的小胶囊控件。

- 位置：`conversation.composer.dock`（与内置的 activity、usage 统计同一行，order = 2）。
- 内容：`余额 <金额>`（CNY 显示 `¥`、USD 显示 `$`），有赠金时追加 `· 赠金 …`；悬停显示来源与明细。
- 跟随模型源：**客户端的模型目录（`modelDirectories.directoryFor(sessionId)`）会在用户点下模型的瞬间写入 `pending`**，胶囊订阅它并立刻带 `?provider=` 重新查询，因此切换模型后无需发消息、也无需等轮询即可看到新源金额；host 端仍会用会话的 `modelSelection` 投影（`sessionProjections.snapshot(session, ['modelSelection'])`，`pending` 优先、否则 `lastUsed`）复核，投影不可用时回退 `agentDefaultModel.currentSelection().provider`；
  - `deepseek-official`（API Key 源）→ 用本机凭据 `DEEPSEEK_API_KEY` 查 `https://api.deepseek.com/user/balance`；
  - `deepseek-account`（账号源）→ 调 `deepseekAccount.getBalance()`（与「设置 → 账户」页同一链路）；
  - 其它 provider → 显示「该模型源无余额」。
- 刷新：挂载时读取一次，之后每 60 秒、窗口重新获得焦点时自动刷新；胶囊**右侧有一个独立的 ⟳ 刷新按钮**，点击立即重新查询（绕过 host 侧 60 秒缓存，`?refresh=1`），切换模型后想马上看到新源金额就点它，按钮会转圈直到返回。点胶囊主体同样会强制刷新。
- 只读：查询余额不产生任何费用，也不保存新的凭据（API Key 从 host 凭据服务现取现用，不落盘）。

## 结构

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | host 入口：注册 `GET /dsh-balance-pill/balance`，解析 provider 并返回 `{ok:true,source,wallets,bonusWallets}` 或 `{ok:false,error:{code,message}}` |
| `lib/http.js` | 同源/Host 栅栏、connection gate 校验、JSON 响应工具 |
| `client/client.js` | 浏览器入口：`window.__ModuleLoader__.load(...)` 信封，注册 composer dock 里的余额胶囊 |
| `locale/*.json` | 中英文案与 bundle 元数据（meta.title / meta.description） |
| `cordis.patch.yml` | bundle 插入到 profile 层的 patch（id: `balance-pill`） |

## 安装 / 卸载

新机器首次安装见仓库根目录 [INSTALL.md](../INSTALL.md)；下面是单条命令版。


安装（与其它本地 bundle 相同，用 DSH 的插件管理器，不要手改 profile）：

```js
plugin_manager({ action: "install_bundle", target: "<本目录绝对路径>" })
```

安装成功后 DSH 会在 1–2 秒内热重组，无需重启；如果气泡没出现，按 Ctrl+R 刷新窗口。

卸载 / 回滚：

```js
plugin_manager({ action: "set_plugin", target: "balance-pill", enabled: false })
// 或彻底移除
plugin_manager({ action: "remove_bundle", target: "dsh-balance-pill" })
```

## 错误码（host 返回，客户端映射为文案）

| code | 含义 |
| --- | --- |
| `not-signed-in` | 未登录 DeepSeek 账号（胶囊显示「未登录账号」） |
| `missing-api-key` | 当前是 API 源，但本机没有配置 `DEEPSEEK_API_KEY` |
| `invalid-api-key` | API Key 被平台拒绝（401 / 403） |
| `unsupported-provider` | 当前模型源没有余额概念 |
| `account-unavailable` | 当前 runtime 未加载账户服务 |
| `balance-unavailable` | 平台接口读取失败（可点击重试） |
| `balance-request-failed` / `http-*` / `network` / `timeout` | 网络或服务异常（可点击重试） |

## 已知限制

- 会话级模型切换：胶囊读的是**会话投影**里的选择（`pending` 优先于 `lastUsed`），所以切换后下一次轮询即生效；若投影不可用才回退到全局默认源。新建会话尚未写入投影时，按全局默认源显示。
- 账号源与 API 源可能属于不同的 DeepSeek 账号，两者金额互不相同是正常现象。
- 余额接口有平台侧缓存，显示值可能滞后数十秒。
- 胶囊点击只刷新余额，不跳转充值页（充值入口仍在「设置 → 账户」）。
