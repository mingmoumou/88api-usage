# API 用量灵动岛（88API / APIMart 多站点监控）

一个常驻 Windows 桌面的用量挂件：实时显示 API 中转站账号的**余额、今日消费 / 请求 / token、按模型的调用次数与金额**。
支持 **88API**（new-api 内核，只读访问令牌）和 **APIMart**（OpenAI 兼容网关，`sk-` Key）两个站点，可以只显示其中一个。

- 形态：无边框透明**卡片 ↔ 顶部灵动岛胶囊 ↔ 贴边竖条**，都能拖动、置顶、不进任务栏、有托盘图标。
- 「实时」= **轮询**（默认 5–15 秒）——站点只给查询接口，没有 WebSocket / SSE。
- 88API 的每条消费日志都会落到本地 `data/logs.jsonl`，历史不依赖站点的 365 天保留期。
- 附带 `dashboard.html` 网页版看板，挂件每轮顺手重写。

当前版本 **v1.0.7**（见 `VERSION` / `CHANGELOG.md`）。

## 1. 原理

后台不提供推送（没有 WebSocket / SSE），但提供了查询接口，所以「实时」= **轮询 + 去重落盘**。
一条请求结束后几秒内出现在日志里，轮询间隔设 5–10 秒即可做到近实时。

| 用途 | 接口 | 说明 |
| --- | --- | --- |
| 消费明细（核心） | `GET /api/log/self?p=1&page_size=100&type=2` | 每次请求一条，含 `model_name`、`prompt_tokens`、`completion_tokens`、`quota`、`use_time`、`token_name`、`group`、`is_stream`、`created_at`、`request_id`、`other`（缓存 token、计费模式、倍率） |
| 增量拉取 | `...&start_timestamp=<秒级时间戳>` | 只取该时间之后的记录，用于增量同步 |
| 按模型筛选 | `...&model_name=gpt-6.1-sol` | 可选 |
| 余额 / 累计消费 | `GET /api/user/self` | `quota`（余额）、`used_quota`（累计消费）、`request_count` |
| 计费参数 | `GET /api/status` | `quota_per_unit`（本机 500000：`1 元 = 50 万 quota`）、`quota_display_type`、`usd_exchange_rate` |
| 可用模型 / 价格 | `GET /api/user/models`、`GET /api/pricing` | 模型清单与官方价目 |

费用换算：`金额 = quota / 500000`（与站点钱包页一致）。

### 安装与首次配置（别人接入）

> 依赖：Node.js（含 npm，只在 `npm install` 用）+ Electron（运行时）。挂件代码本身没有运行依赖、不需要构建。

**第 1 步 · 装 Electron**（在项目 `widget` 目录执行）：
```bash
cd widget && npm install
```

**第 2 步 · 获取你的访问令牌**：

1. 打开 [88api.net](https://88api.net)，注册并登录。
2. 登录后进入「控制台」（页面右上角或顶部导航入口）。
3. 在左侧菜单找到「安全与访问 → 访问令牌」（部分版本叫「个人设置 → 安全设置 → 系统访问令牌」）。
4. 点「创建 / 添加访问令牌」，权限只勾选「查看」类，提交后复制完整令牌字符串。

> ⚠️ 要的是**访问令牌（Access Token）**，不是「API 密钥 / API Key」。访问令牌是只读的，只能查余额和消费日志，不能付费生成、不产生费用；API Key 用于付费调用，两者别填错，也别泄露。

**第 3 步 · 填入配置**：把项目根目录的 `auth.example.json` 复制成 `auth.json`，把令牌粘进 `accessToken`（`userId` 留空，程序会通过 `/api/user/self` 自动识别）：
```json
{ "accessToken": "粘贴你的访问令牌", "userId": "" }
```

> 更省事：如果你先启动了挂件、还没配凭据，挂件会自动弹出「配置站点凭据」面板——里面同时有 **88API 访问令牌** 和 **APIMart API Key** 两个输入框，粘进去点「保存并开始」即可，不用手动建文件。已配置过想改，右键挂件 →「配置站点凭据」随时打开。

**可选 · 同时接入 APIMart**：还想监控 APIMart（OpenAI 兼容网关）账号的话，在 `auth.json` 里加 `apimart.apiKey`：
```json
{ "accessToken": "88api 令牌", "userId": "", "apimart": { "apiKey": "sk-你的apimart密钥" } }
```
APIMart 的 API Key 在 [apimart.ai/keys](https://apimart.ai/keys) 获取（⚠️ 它是能付费调用的 Key，不是只读令牌）。配好两个站点后，卡片底部圆点切换，灵动岛自动轮播。

> ⚠️ **APIMart 需要代理/VPN**：它的服务器在境外（`api.apimart.ai` 解析到 `104.244.43.231`），境内直连会被阻断（实测直连 HTTP 000）。挂件请求走本机网络，请保持代理开启；Clash 的 TUN 模式会自动接管，无需在挂件里额外配置。拉取失败时灵动岛会显示「APIMart · 离线」。

**第 4 步 · 运行**：双击 `打开挂件.bat`。

启动脚本会按「环境变量 `API88_ELECTRON` → 项目内 `node_modules` → 默认路径」顺序查找 electron.exe，找不到会明确提示，不会静默失败。`auth.json` 已被 git 忽略，不会提交到公开仓库。

## 2. 用法

```bash
# 一次性增量同步 + 打印报表 + 生成 dashboard.html
node run.mjs sync

# 常驻轮询（默认 10 秒），写日志并刷新 dashboard.html
node run.mjs watch 10

# 本地实时看板（推荐）：浏览器打开 http://127.0.0.1:8788
node run.mjs serve 8788
```

Windows 上（装了 Node.js 后直接用 `node`）：

```powershell
node run.mjs serve 8788
```

产出：

- `data/logs.jsonl` —— 全量明细，一行一条，按请求去重（站点日志只留 365 天，本地这份长期保存）
- `data/state.json` —— 最近一次同步的账户、计费参数、时间水位
- `data/snapshot.json` —— 聚合快照（按模型 / Key / 天）
- `dashboard.html` —— 自包含看板，`sync`/`watch` 会自动重写，可直接双击打开

## 3. 已经验证到的坑

1. **分页 `p` 从 1 开始**：`p=0` 和 `p=1` 返回同一页（offset 都是 0），从 0 开始翻页会重复抓第一页。
2. `total` 与翻页结果可能不一致，采集器不依赖 total 收敛，按 `request_id` 去重。
   ⚠️ 日志接口返回的 `id` 是「按时间倒序的行号」，不是全局唯一 ID——日志总量一增加所有行号就重排，
   拿 `id` 当去重键会把新日志误判成旧数据（实际踩过坑：余额实时变、token/调用明细却停在 0）。唯一键是 `request_id`。
3. **日志累计 ≠ 钱包累计**：本机 459 条日志合计 ¥26.26，而 `used_quota` 是 ¥25.14。
   差在失败请求的退款——日志仍留在明细里，钱包已扣回。看板同时展示两个数，不强行对齐。
4. 日志是**请求结束后**才写入的，进行中的请求看不到；流式请求按结束时刻落一条。
5. 站点日志保留 `log_max_range_days = 365` 天，超期会清，所以本地落盘是必要的。
6. 图片 / 视频任务（`seedance-*`）也走同一张日志表，`billing_unit` 是 `image`/`request` 之类，`prompt_tokens` 为 0，金额看 `quota`。
7. **自制 ICO 别用 PNG 帧**：Pillow 默认把每一帧都写成 PNG，Windows 只认 256×256 的 PNG 帧，其余尺寸必须是 DIB/BMP，否则资源管理器显示成空白文件图标（`make-ico.py` 已按此实现）。
8. 桌面快捷方式的 `.ico` 不能放在本工作区里，Explorer 读不到（沙箱 ACL），会显示空白图标——复制到 `%LOCALAPPDATA%` 再引用。

## 4. 桌面挂件（Electron 灵动岛）

![挂件预览](widget/preview.png)

双击桌面 **「API 用量灵动岛」** 图标，或双击 **`打开挂件.bat`** → 桌面出现一张常驻卡片（无边框、半透明、置顶、不进任务栏）。
挂件自己轮询、落盘、聚合，**不需要再跑 `run.mjs serve`**；每轮顺便重写 `dashboard.html`。

卡片显示：余额、累计消费、近 24 小时（当天没量时自动切成近 7 天）迷你曲线、今日消费/请求/token、
模型调用轮播（「今日调用 / 总计调用」具体模型 + 次数，5 秒切换）、更新时间；同步失败时右上角变红点、底部显示「同步失败」。

**灵动岛形态**：把卡片拖到屏幕**上方任意位置**（贴近顶部即可），就会在当前位置收成灵动岛胶囊（余额 + 今日 token + 站点名）。
胶囊本身可以**按住拖动到桌面任意位置**，落点记进 `widget/window.json` 的 `island`，下次启动还在那儿；拖到屏幕边缘会被挡住，不会丢出屏幕。
**拖到屏幕左/右边缘松手 → 自动变成竖条贴边**（52×300，纵向沿用松手位置）；竖条再拖离边缘就变回横向胶囊。
**双击胶囊**（或右键菜单「恢复为卡片」）**在胶囊当前位置**展开成完整卡片——顶边不动、水平居中，不会往下跳；卡片不会因为胶囊被拖走而自动变回来。
缺少令牌时会自动弹出「配置站点凭据」面板，粘贴令牌即可开始。

> 说明：v1.0.0 的「鼠标悬停自动展开」已移除——鼠标一碰就变成 384×340 的大卡片，胶囊根本没法抓起来拖。现在展开统一走双击。

**多站点**：底部圆点切换站点（实心金色=当前站点）；卡片右下角圆点选择器点击切换，灵动岛模式下各站点余额+token 自动轮播（5 秒切换，带站点名标注）。目前支持 88api 与 APIMart 两个站点——在 `auth.json` 里配 `accessToken`（88api）和 `apimart.apiKey`（APIMart），配了哪个就显示哪个。

**只留一个站点**：右键挂件 → 勾选「不显示 88API」或「不显示 APIMart」，就能关掉其中一个（记进 `widget/window.json` 的 `hidden`）。只剩一个站点时圆点自动消失、灵动岛不再轮播；两个都勾掉会显示「站点全部隐藏」提示。同一轮刷新的所有站点共用**同一个更新时间**，切站点不会看到两个不同的时间。

交互：拖动移动、拖边角改大小（位置尺寸存 `widget/window.json`）；`◉` 置顶开关、`↻` 立即刷新、
`⤢` 打开完整看板、`⋯` 打开菜单、`✕` 退出；**双击标题栏**收回灵动岛；**在卡片正文右键**（或点 `⋯`）可改刷新间隔（5/10/15/30/60 秒）、显示/隐藏站点、重新配置凭据、打开数据目录；托盘图标同样能显示隐藏/刷新/退出。

> 窗口拖动改由标题栏自行处理（`-webkit-app-region` 会让标题栏变成系统标题栏，右键弹系统菜单、双击也进不来），所以标题栏既能拖窗口，也能双击收回胶囊。

| 文件 | 作用 |
| --- | --- |
| `widget/main.js` | 主进程：多站点轮询、形态状态机（卡片/胶囊/竖条）、托盘、菜单、IPC、拖动手势落点 |
| `widget/preload.js` | contextBridge：`onData` / `onPinned` / `onMode` / `onOpenConfig` + `act()` |
| `widget/index.html` | 全部界面（自包含 CSS/JS，含 sparkline、模型轮播、站点圆点、配置面板、拖动手势） |
| `sync.mjs` / `apimart.mjs` | 两个站点的取数层（88API 逐条日志 / APIMart 聚合） |
| `report.mjs` | 聚合与看板渲染（`dashboard.html`） |
| `run.mjs` | 命令行：`sync` / `watch` / `serve`（挂件不需要） |
| `selftest.mjs` / `rendercheck.mjs` | 自检：取数聚合链路 / 渲染层（假 DOM） |
| `auth.example.json` | 凭据模板（复制成 `auth.json`，后者被 gitignore） |
| `打开挂件.bat` | 正常启动（无控制台窗口） |
| `创建桌面快捷方式.bat` | 在桌面建「API 用量灵动岛」图标（`create-shortcut.ps1` 干活，可重复运行） |
| `诊断启动.bat` | 在控制台里启动，退出后打印退出码和 `widget/debug.log` 尾部 |
| `安装开机自启.bat` / `移除开机自启.bat` | 在「启动」文件夹建/删快捷方式 |
| `widget/88api.ico` / `make-ico.py` | 桌面图标本体（16–256 七种尺寸）与它的生成脚本 |
| `docs/` | GitHub Pages 展示页（<https://mingmoumou.github.io/88api-usage/>） |
| `HANDOFF.md` | 给接手开发的人/AI 的交接文档（架构、坑、回滚方法） |

桌面快捷方式指向 `electron.exe` + `widget` 目录；挂件已在运行时双击它只会把已有窗口提到前面（单实例锁），不会开第二份。
图标不直接引用工作区里的 `.ico`：`create-shortcut.ps1` 会把它复制到 `%LOCALAPPDATA%\88api-widget\icon.ico` 再让快捷方式指过去——桌面/资源管理器读不到工作区路径下的图标文件（沙箱 ACL），直接引用会在桌面上显示成空白文件图标。

Electron 通过 `npm install` 安装（或设环境变量 `API88_ELECTRON` 指向已有的 electron.exe），启动脚本会自动查找。

注意：
- 挂件和 `run.mjs serve` **不要同时跑**，两者都会写 `data/logs.jsonl`。
- 挂件启动会写 `widget/debug.log`（boot / ready / before-quit 与异常堆栈），出问题先看它。

## 5. 版本与回滚

- 当前版本 `1.0.7`；每个版本都打了 git tag（`v1.0.0` … `v1.0.7`），改动明细见 `CHANGELOG.md`。
- **升级**：`git pull`。本地 `auth.json`、`data/`、`widget/window.json` 都在 gitignore 里，不会被覆盖。
- **回退**：`git checkout v1.0.6`（换成任意 tag 即可）。
- 更细的架构说明、踩坑记录、接手提示词见 `HANDOFF.md`。

## 6. 可以继续做

- 加阈值告警（今日消费 > N 元 / 余额 < N 元时系统通知）
- APIMart 显式走代理（`auth.json` 加 `proxy`，不依赖系统代理）
- 打包成独立 exe（electron-builder），不再依赖外部 Electron
- 按「项目」维度记账：给不同用途建不同 API Key，报表里天然按 `token_name` 分组
- 把 `data/snapshot.json` 接进 Grafana / 飞书机器人日报
