# 安装说明（新电脑首次安装）

三个插件都是 **纯 JS、无第三方依赖** 的本地 DSH 插件，本仓库通过 `git clone` 分发。按下面顺序做一次，之后升级只需 `git pull` + 重新安装。

## 0. 前置条件

- 已安装 **DSH Desktop**（本仓库在 **0.3.0-rc.1** 上验证通过；最低按 0.2.2-rc.1 的接口开发）
- 有 `git`；能访问 GitHub（私有仓库，需要你账号的 SSH key 或带 `repo` 权限的 PAT）
- 建议把仓库克隆到**不会被移动/删除**的固定目录，例如：

```powershell
mkdir D:\dsh-plugins
cd D:\dsh-plugins
git clone git@github.com:hllsg/dsh-plugins.git
```

HTTPS 方式（私有仓库需要 token）：

```powershell
git clone https://<你的PAT>@github.com/hllsg/dsh-plugins.git
```

克隆完成后应当看到 `dsh-session-cleanup/`、`dsh-usage-cost/`、`dsh-balance-pill/` 三个目录。

## 1. 安装（任选一种）

> ⚠️ 不要手工往 DSH profile 里复制目录。必须走插件管理器，它会创建 `link:` 依赖并启用 bundle。

### 方式 A：让 DSH 里的 agent 帮你装（最省事）

在 DSH 新开会话，把下面整段发给它：

```
请帮我安装本机 D:\dsh-plugins\dsh-plugins 下的三个 DSH 本地插件。
对以下三个目录分别执行 plugin_manager 的 install_bundle（target 用绝对路径）：
1) D:\dsh-plugins\dsh-plugins\dsh-session-cleanup
2) D:\dsh-plugins\dsh-plugins\dsh-usage-cost
3) D:\dsh-plugins\dsh-plugins\dsh-balance-pill
每个都要求返回 application: "applied"；如果返回 restart-required 就告诉我需要重启 DSH。
装完后告诉我三个插件的 entryId 和状态，并提醒我按 Ctrl+R。
```

（上面的路径按你实际克隆位置改了再发。）

### 方式 B：应用内「插件管理」

DSH → 左侧 **插件** → **安装** → 选择「从本地目录安装」，依次选中三个插件目录。

### 方式 C：手动逐条调用（agent 工具或插件管理器的命令入口）

```
plugin_manager({ action: "install_bundle", target: "<克隆路径>\\dsh-session-cleanup" })
plugin_manager({ action: "install_bundle", target: "<克隆路径>\\dsh-usage-cost" })
plugin_manager({ action: "install_bundle", target: "<克隆路径>\\dsh-balance-pill" })
```

要点：

- `target` 必须是**插件目录的绝对路径**（不是仓库根目录，是里面那个插件目录）
- `dsh-session-cleanup` 和 `dsh-balance-pill` 含 host 路由，**首次安装需要批准一次 `danger-full-access`**
- 正常返回 `application: "applied"`（1–2 秒热生效）；返回 `restart-required` 就重启 DSH

## 2. 装完验证

1. 在 DSH 窗口按 **Ctrl+R** 刷新一次
2. 看三处：
   - 输入框下方统计行末尾出现 **「余额 ¥xxx ⟳」**（余额胶囊）
   - 某一轮回复下方的操作行出现 **「≈¥0.0xxx」**（每轮费用）
   - 右键侧边栏任意会话，菜单里出现红色 **「永久删除…」**（会话删除）
3. （可选）命令行自检宿主路由是否挂载：

```powershell
node "<克隆路径>\dsh-session-cleanup\scripts\verify.mjs" --url http://127.0.0.1:<DSH端口> --expect-live
```

端口以 DSH 实际启动的为准（窗口标题栏地址或运行时上下文里的 `127.0.0.1:xxxxx`）。

## 3. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 插件管理器显示「不兼容 / incompatible-version」 | 插件接口和当前 DSH 大版本不匹配；先看 DSH 版本，把版本号发我，需要适配 |
| 装了但界面上什么都没有 | 先 Ctrl+R；还不行就把 DSH 完全退出重启（客户端 bundle 有缓存） |
| 插件行是「已安装但禁用」 | `plugin_manager({ action: "set_plugin", target: "<entryId>", enabled: true })` |
| 移动/删除了克隆目录后插件报警 | `link:` 依赖断了；把目录放回原处，或重装一遍 |
| 余额显示「未登录」/「无法查询」 | 对应模型源没登录或没配 `DEEPSEEK_API_KEY`；胶囊悬停有明细，点 ⟳ 可重试 |

## 4. 升级 / 卸载

升级（插件有改动时）：

```powershell
cd D:\dsh-plugins\dsh-plugins
git pull
```

然后在 DSH 里对三个插件**重新执行一遍 install_bundle**（同名替换后需要重启 DSH 才会加载新代码）。

临时禁用：

```
plugin_manager({ action: "set_plugin", target: "<entryId>", enabled: false })
```

彻底卸载：

```
plugin_manager({ action: "remove_bundle", target: "dsh-session-cleanup" })
plugin_manager({ action: "remove_bundle", target: "dsh-usage-cost" })
plugin_manager({ action: "remove_bundle", target: "dsh-balance-pill" })
```

## 5. 安全说明

- 仓库内**没有任何** API Key、token、Cookie、私钥（已做过全量扫描）
- `dsh-balance-pill` 需要余额时通过 DSH 凭据服务读 `DEEPSEEK_API_KEY`，只用于请求 `https://api.deepseek.com/user/balance`，不落盘
- `dsh-session-cleanup` 只删除本机 DSH 数据目录内的会话，严格校验 id、拒绝正在运行/活跃的会话，无法被指向任意路径
