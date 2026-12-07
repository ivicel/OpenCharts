# MES / MNQ 5 分钟随机模拟训练（Drill）

在 OpenCharts 里随机抽取一段 **真实 MES（Micro E-mini S&P 500）或 MNQ（Micro E-mini Nasdaq-100）
5 分钟历史**，只显示锚点之前的上下文，
逐根推进 K 线，用现有的下单面板交易，并把每一笔结果记进训练日志。

这个模式要回答两个问题：

1. **数据从哪来** —— IBKR 能用多少，什么时候必须买数据；
2. **随机抽到的那一段，成交是否有效** —— 期货到期前会缩量、换月会跳价，怎么保证抽到的不是"没人交易的死合约"。

---

## 1. 数据从哪来

### 1.1 IBKR 的实际边界

| 限制 | 事实 | 对训练器的影响 |
| --- | --- | --- |
| 过期合约 | 只保留**到期后 2 年内**的历史 | IBKR 免费只能覆盖约 2 年 |
| 5 分钟 bar 的单次跨度 | `durationStr` 必须是 `1 W`（step-size 表：1 周允许 3min–1w 的 bar） | 按**合约 × 周**切片拉取 |
| pacing | 同一合约 2 秒内 ≤6 次；15 秒内不要重复同一请求；高频请求会被软限流 | 串行 + 1.2s 间隔；被限流时调大 `--gap-ms` |
| 合约定位 | 必须给 `lastTradeDateOrContractMonth` 且 `includeExpired=true` | 每根 bar 天然带合约身份 |
| 权限 | 需要对应 CME 期货行情权限 | 纸账户也可拉历史，但要有权限 |

`scripts/fetch-ibkr-es.mjs` 就是按这些限制写的：逐季度合约、逐周切片、断点续传、限速。
先用 `--plan` 看请求计划（不连 TWS、不装依赖）：

```bash
node scripts/fetch-ibkr-es.mjs --plan --root MES --months 24
```

真正抓取（需要 IB Gateway/TWS 已登录、`npm i -D @stoqey/ib`）：

```bash
node scripts/fetch-ibkr-es.mjs --root MES --months 24 --out data/raw/mes5m
```

> 2 年 ≈ 100 个周切片 ≈ 20–25 分钟。首次请只抓 1 个合约验证字段与条数。

### 1.2 更长的历史

IBKR 之外的历史（>2 年）需要外部供应商，**推荐 Databento**（CME `GLBX.MDP3`，可按合约取 `ohlcv-1m`，
自己聚合成 5 分钟）。也可以买 Kibot / CQG / Barchart OnDemand 的成品文件。

**不要用**：`ES=F` 这类"连续合约"5 分钟数据——它把不同合约拼在一起，既丢失合约身份（问题 2 无解），
也带跳空与复权偏移。训练器的整条链路都假设"每根 bar 有真实合约"。

### 1.3 导入 → 构建

任何供应商的 CSV 先转成 canonical JSONL：

```bash
node scripts/drill/import.ts --in ESZ5.csv --out data/raw/es5m \
     --contract ESZ5 --expiry 2025-12-19 --format databento   # 或 ibkr / generic
```

canonical 行格式（一行一根，`ts` 为 UTC 毫秒）：

```json
{"contract":"ESZ5","expiry":"2025-12-19","ts":1763500000000,"o":6825.25,"h":6827.5,"l":6824,"c":6826.5,"v":1420}
```

然后构建数据集：

```bash
node scripts/drill/build-dataset.ts \
     --in data/raw/es5m --out ../ibkr/data/drill/es5m --source IBKR
```

自检（推荐每次构建后都跑）：

```bash
node scripts/drill/build-dataset.ts --selftest
```

启动后端并让它指向同一个目录：

```powershell
cd ../ibkr
$env:DRILL_DATA_ROOT = "data/drill"
cargo run
```

OpenCharts 只通过以下只读接口加载 manifest：

```
GET /api/drill/mes5m/manifest.json
```

合约分片（含未来 bar）不对外提供，`GET /api/drill/<dataset>/<CONTRACT>.json` 返回 404。
`DRILL_DATA_ROOT` 默认为 `./data/drill`。后端离线时前端直接显示错误，不会回退到静态或合成数据。

### 1.4 下载 MES / MNQ（带成交量）

`scripts/fetch-ibkr-es.mjs` 的 `--root` 支持 `MES` / `MNQ`，会自动使用正确的合约根和每点乘数
（MES ×5、MNQ ×2）。先看请求计划，不需要 TWS：

```bash
node scripts/fetch-ibkr-es.mjs --plan --root MES --months 24
node scripts/fetch-ibkr-es.mjs --plan --root MNQ --months 24
```

确认无误后，在 TWS / IB Gateway 已登录且有 CME 行情权限时串行下载：

```bash
node scripts/fetch-ibkr-es.mjs --root MES --months 24 --out data/raw/mes5m
node scripts/fetch-ibkr-es.mjs --root MNQ --months 24 --out data/raw/mnq5m
```

如果不想安装 Node 的 `@stoqey/ib`，Rust 服务自带同一套计划的下载器（默认连 `127.0.0.1:4001`，
纸账户 IB Gateway 用 `--port 4002`）：

```bash
cd ../ibkr
cargo run --bin fetch_futures -- --root MES --months 24 \
  --out ../OpenCharts/data/raw/mes5m
cargo run --bin fetch_futures -- --root MNQ --months 24 \
  --out ../OpenCharts/data/raw/mnq5m
```

再分别构建；`--root` 会把乘数写进 manifest，避免 Rust 撮合把 MES/MNQ 当成 ES 计算：

```bash
node scripts/drill/build-dataset.ts --root MES \
     --in data/raw/mes5m --out ../ibkr/data/drill/mes5m --source IBKR
node scripts/drill/build-dataset.ts --root MNQ \
     --in data/raw/mnq5m --out ../ibkr/data/drill/mnq5m --source IBKR
```

- 每根 bar 的成交量 `v` 会原样写入 shard；Rust `/api/sim` 的 `bars[].volume` 和
  `currentBar.volume` 可直接用于成交量过滤、锚点加权或仓位缩放。
- 默认 `--session rth`：只保留开盘时段 09:30–16:15 ET 的 bar，隔夜与亚洲时段在构建期就被剔除，
  训练里不会出现夜盘数据；需要完整 Globex 时段时加 `--session all`。
- `--root` 同时设置 tick / 乘数 / 单 bar 波幅上限（MES 150 点、MNQ 600 点），
  需要更宽或更严时用 `--max-bar-range` 覆盖。
- 不要并行跑两个 root；被限流时把 `--gap-ms` 调大，例如 `--gap-ms 5000`。
- 前端 drill 已改为按品种选数据集（`MES → mes5m`、`MNQ → mnq5m`），并从 `manifest.spec`
  读取 tick 与乘数，下单/盈亏/保证金都按对应合约计算。

---

## 2. 为什么"随机抽到的那一段"一定有效

训练器**不做连续合约**，而是"每根 bar 带真实合约 + 只在主力活跃窗口内抽样 + 前向窗口也在窗口内"。
构建期把不合格的日期/bar 全部剔除，运行期只从**白名单（anchors）**里抽。规则：

| 规则 | 默认值 | 作用 |
| --- | --- | --- |
| 主力判定 | 当日成交量最大 | 缩量的旧合约自动落选 |
| 主力份额下限 | ≥ 55% 全链成交量 | 换月那一周两边各占一半 → 两边都不合格，整周排除 |
| 换月缓冲 | 窗口两端各裁 2 个交易日 | 避开交接段的流动性真空 |
| 到期缓冲 | 到期前 5 个自然日剔除 | 避开到期前的缩量尾段 |
| 会话完整性 | 必须覆盖 09:30 与 16:05（ET） | 半日市、假日自动出局 |
| 数据缺口 | 单会话缺失 ≤1 个 5 分钟槽 | 数据洞不参与训练 |
| 锚点流动性 | `v ≥ max(25, 0.2 × 同时段中位数)` | 按 30 分钟时段自适应，夜间薄 bar 不会被当成有效样本 |
| 前向窗口 | 120 根 bar 内无零成交量 bar，且不越出活跃窗口 | **入场有效，出场也有效**，不会撞上换月跳价 |

产物：

```
ibkr/data/drill/mes5m/manifest.json      # 规格、阈值、覆盖率、合约清单
ibkr/data/drill/mes5m/<CONTRACT>.json    # 单合约列式 bar + anchors 白名单 + 会话元数据
```

一次训练只绑定**一个合约分片**（由后端持有，不下发到浏览器），所以"场景中途换月"在物理上不可能发生。

---

## 3. 训练交互与成交模型

- **服务端撮合**：训练账户由 `ibkr` 的 `/api/sim` 持有。`POST /api/sim/accounts` 随机抽锚点并创建账户，
  `advance` 逐根推进，`orders`、`orders/{id}`（撤单）、`positions/close`、`positions/{id}/protection`（改止盈止损）、
  `finish` 完成下单与管理。前端只发送指令并镜像返回的账户状态，不做本地撮合。
- **投影**：账户只返回 `contextBars`（默认 300 根 ≈ 25 小时）的上下文加上已揭示的 bar，之后逐根揭示。
  日期在坐标轴上被隐藏（`hideDates`），避免"我记得那天发生了什么事"。
- **多笔**：可同时持有多笔仓位和多笔挂单，每笔可单独平仓或改止盈止损；`positions/close` 不带 `positionId` 时全部平仓。
- **手数**：MES / MNQ 只允许整数手，最小 1 手（`OrderPanel` 校验，服务端也拒绝非整数）。
- **订单类型**：市价单、限价单、STOP 单。市价单在下一根开盘成交；限价买单按 `open + 1 tick` 与限价取较小值，
  限价卖单在最高价触及限价时成交；STOP 单在触发后按触发价与开盘价中较差的一方成交。
- **止损/止盈**：每根 bar 检查每笔仓位。跳空穿越止损按开盘价成交；同一根 K 线两边都碰到 → **算止损**。
  平仓单在下一根开盘成交。
- **成本**：按合约规格计算——MES 1 点 = $5、1 tick = $1.25；MNQ 1 点 = $2、1 tick = $0.50；
  佣金 $2.5/合约/单边（平仓时一次扣 $5/合约）。
- **记录**：方向、手数、开平仓价、毛/净盈亏、手续费、持仓 bar 数、MFE/MAE、结束原因
  （止盈/止损/手动/超时），每笔平仓记录一次，落 `localStorage: oc_drill_history`，在底部 `Drill Log` 标签页汇总。

---

## 4. 已知限制

- 训练账户完全依赖 `ibkr` 服务端：服务端离线时无法开始训练或下单。
- 重新打开页面不会恢复上一场训练，未结束的旧账户会留在服务端，但不影响新训练。
- 每个场景最多推进 `forwardBars`（默认 120 根 = 10 小时），不支持无限持仓。
- 成交模型是 **bar 级**撮合 + 固定点差/佣金，不是逐笔/盘口仿真；滑点不单独建模（买价 +1 tick 即点差成本）。
- 训练数据默认是 `ibkr` 数据根下的 `mes5m` / `mnq5m`；仓库自带的 `public/drill/es5m`
  仅作为测试夹具保留，运行中的训练器只从 `ibkr` API 加载数据。
  使用 `--fixture` 构建时，HUD 与统计页仍会红字提示这是 **FIXTURE 合成数据**，
  **不能当作真实训练成绩**。
- 数据脚本用 Node 原生 TypeScript 执行，需要 **Node ≥ 22.18**（`node scripts/...ts`）。

## 5. 交易源切换（模拟训练 / IBKR 接口）

交易页图表工具栏的 **模拟训练 / IBKR 接口** 开关决定订单、持仓、账户和行情走哪一边，
当前来源在旁边的标签里显示（例如 `正在使用：IBKR 接口 · DU1234567 · 已连接`）。
选择会保存在 `localStorage.trading_source`。

- **模拟训练**：数据只来自 `ibkr` 的 `/api/sim` 与 `/api/drill`（MES / MNQ 5 分钟数据集），
  不再加载原先的 Binance 演示数据；订单进入训练账户，未开始训练时禁止下单。
- **IBKR 接口**：通过 `ibkr` 的 `/api/ibkr/broker` 与 `/api/tv/history` 访问 IBKR 纸面账户（`DU` 开头）。
  标的为 MES / MNQ，K 线来自 IBKR 历史数据（当前不含实时报价，持仓浮盈暂为 0）。
  下单、撤单、平仓需要 `ibkr` 以 `IBKR_TRADING_ENABLED=1` 启动，否则后端拒绝写操作。
  不支持修改挂单/持仓止盈止损，也不支持部分平仓，这些需要在 TWS 中操作。
- IBKR 未连接时标签显示 `未连接` 并给出原因，`ibkr` 会按 `IBKR_RECONNECT_INTERVAL_SECS` 自动重连。
