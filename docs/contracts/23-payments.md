# 23. 支付宝购买点数（S17）

用户用支付宝（AI 付 Vibe Pay · 基础收款能力 · 网页应用收款，`alipay.trade.page.pay`）买点数包，点数进个人余额（12.2），之后照常用于平台 AI 的生成 / 修改，或由组织者转给墙的额度（12.5）。没有配置支付时，一切与之前相同（只有兑换码与运营发放）。

代码：`apps/web/src/payments/alipay.ts`（签名、验签、网关调用）、`apps/web/src/services/payments.ts`（下单、到账、退款）、`apps/web/src/db/payments.ts`、`apps/web/src/routes/payments.tsx`、`apps/web/src/views/payments.tsx`、迁移 `026_payments.sql`、运营脚本 `apps/web/scripts/payments.ts`；常量在 `packages/contracts`（`PAYMENT_*`、`loadPaymentConfig`）。

## 23.1 配置

| 变量 | 说明 |
| --- | --- |
| `NOWME_ALIPAY_APP_ID` | 设置后开启购买；数字 |
| `NOWME_ALIPAY_ENV` | `sandbox`（默认）或 `production`，决定网关地址 |
| `NOWME_ALIPAY_PRIVATE_KEY` | 应用私钥（PKCS#8 或 PKCS#1，PEM 或去掉首尾行的 base64）。**只来自环境变量** |
| `NOWME_ALIPAY_PUBLIC_KEY` | 支付宝公钥（不是应用公钥）。**只来自环境变量** |
| `NOWME_ALIPAY_SELLER_ID` | 可选，`2088` 开头 16 位；设置后异步通知的 `seller_id` 必须一致 |
| `NOWME_ALIPAY_SANDBOX_CONFIG` | 仅开发 / 测试：支付宝 AI 付 Skill 生成的沙箱配置（项目根 `.alipay-sandbox.json`，不入库、权限 0600）。设置后从它的 `appIds[0]` 读 `appId`、`appPrivatePkcsKey`、`alipayPublicKey`，`sandboxAccounts.partner.userId` 作卖家号，网关固定沙箱；相对路径按仓库根解析。生产环境设置它直接拒绝启动 |
| `NOWME_CREDIT_PACKS` | 点数包 `点数:元,点数:元`，默认 `20:2,60:5,200:15`；1–6 个，点数 1–100 000，金额 0.01–5000 元、最多两位小数 |

- 两把密钥与平台模型 Key 同等对待：不进配置对象、不入库、不写日志、不在页面出现；私钥只用于签名，公钥只用于验签。
- 生产环境（10.1）：设置了 `NOWME_ALIPAY_APP_ID` 却缺任一密钥、或密钥解析失败 → 拒绝启动；`NOWME_ALIPAY_ENV=sandbox` → 启动提醒。
- 网关固定：`production` → `https://openapi.alipay.com/gateway.do`，`sandbox` → `https://openapi-sandbox.dl.alipaydev.com/gateway.do`。不接受自定义地址。

## 23.2 订单

表 `payment_orders`：

| 字段 | 说明 |
| --- | --- |
| `id` | `pay_…`，同时是支付宝的 `out_trade_no` |
| `user_id` | 买的人；点数进这个人的个人余额 |
| `credits`、`amount_fen` | 下单时从点数包复制（之后改价目不影响旧订单）；金额以分存整数 |
| `status` | `pending` → `paid` → `refunding` → `refunded`；`pending` → `closed`（超时未付） |
| `trade_no` | 支付宝交易号（到账时写入） |
| `created_at`、`expires_at`、`paid_at`、`closed_at`、`refund_requested_at`、`refunded_at`、`updated_at` | |

不存买家的支付宝账号、昵称或任何身份信息。订单是交易记录，注销账号时保留（用户行本来就保留为墓碑，14）。

## 23.3 流程

1. `POST /account/credits/orders`（会话 + CSRF + Origin，按用户限流）：`pack` 为点数包序号。建一张 `pending` 订单，15 分钟内有效（`time_expire`），303 到订单页。
2. `GET /account/credits/orders/:orderId`（只有下单的人，别人 404）：显示点数、金额、状态。`pending` 时给出“去支付宝付款”链接——服务端签名的 `alipay.trade.page.pay` GET 地址（`product_code=FAST_INSTANT_TRADE_PAY`，`return_url` 回到本页；只有主站是公网 https 源时才带 `notify_url`（23.4），本地开发不传，结果靠主动查询）。沙箱实测：GET 地址 302 到沙箱收银台。主站 CSP 的 `form-action` 仍只有 `'self'`：跳转是普通链接，不是表单提交。
   - 这个页面也是支付宝的 `return_url`。**同步跳转带回的参数一律不信**；`pending` 订单打开时服务端主动调 `alipay.trade.query`（同一订单 5 秒内最多一次），以查询结果为准。
3. 到账（异步通知或主动查询得到 `TRADE_SUCCESS` / `TRADE_FINISHED`）：在一个事务里重新读订单，`pending` / `closed` → `paid`，写 `trade_no`，记 `purchase` 流水（`ref_id` = 订单 ID，唯一，只入账一次），记 `credits_purchase` 事件（`props` 只有 `credits`、`amountFen`）。已经 `paid` / `refunding` / `refunded` 的订单不再入账。
4. 关闭：查询得到 `TRADE_CLOSED`，或过期 10 分钟后查询仍是 `ACQ.TRADE_NOT_EXIST` / `WAIT_BUYER_PAY` → `closed`。之后若仍收到合法的付款成功通知（钱已经收到），照常到账。

## 23.4 异步通知 `POST /pay/alipay/notify`

- 不读会话、不要 CSRF / Origin（支付宝服务器发来）；按来源地址宽松限流；请求体走主站表单上限。
- 依次检查，任一不通过就返回纯文本 `fail` 且什么都不改：RSA2 验签（去掉 `sign`、`sign_type`，其余参数按键名排序拼成 `k=v&k=v`，SHA256withRSA，支付宝公钥）→ `app_id` 等于配置 → `seller_id` 等于配置（若配置了）→ `out_trade_no` 是本站订单 → `total_amount` 换算成分后等于订单金额。
- 验签与官方 SDK `checkNotifySign` 相同：先按不含 `sign_type` 验（rsaCheckV1），不通过再按含 `sign_type` 验（rsaCheckV2）；测试里用官方 `alipay-sdk`（仅测试依赖）交叉核对。
- 带 `out_biz_no` / `gmt_refund` / `refund_fee` 的通知是退款等事件，即使 `trade_status=TRADE_SUCCESS` 也不算付款成功（`refunding` 订单收到退款额等于订单金额的事件视为退款完成）。
- 通过后按 `trade_status` 处理（`TRADE_SUCCESS` / `TRADE_FINISHED` → 到账；`TRADE_CLOSED` → `pending` 订单关闭、`refunding` 订单视为退款完成），返回纯文本 `success`（不重定向、无多余字符）。重复通知幂等。
- 日志只记订单 ID、状态与失败原因类别，不记签名、通知原文与买家信息。

## 23.5 退款

- 谁、何时：订单的主人；`paid` 且到账 7 天内；个人余额 ≥ 这单的点数（点数还没用掉）。不满足时按钮不出现、请求被拒（`refund-state` / `refund-tried` / `refund-window` / `refund-spent`）。
- `POST /account/credits/orders/:orderId/refund`（会话 + CSRF + Origin，按用户限流）：
  1. 一个事务里：再检查一次条件，记 `purchase_refund` 流水（−点数，唯一；余额不够时 `InsufficientCredits`，什么都不写），订单 → `refunding`。**先扣点再退钱**，并发的生成任务不会把要退的点数用掉。
  2. 调 `alipay.trade.refund`（全额，`out_request_no` = 订单 ID，重试保持不变）。`code=10000` 且 `fund_change=Y`、或累计 `refund_fee` 已等于订单金额 → `refunded`，记 `credits_purchase_refund` 事件。
  3. 支付宝明确拒绝（`code=40004` 且不是 `ACQ.SYSTEM_ERROR`）→ 记 `purchase_refund_revert` 流水（+点数，唯一）把点数还回去，订单回到 `paid`；保留 `refund_requested_at`，这张订单不能再自己申请（流水按订单唯一），页面请用户联系运营。
  4. 结果未知（网络错误、超时、验签失败、`ACQ.SYSTEM_ERROR`、`fund_change=N` 且累计未到额）→ 保持 `refunding`。之后打开订单页（同一订单 5 秒内最多一次，且离退款请求至少 10 秒）或运营脚本 `payments sync` 时，先调 `alipay.trade.fastpay.refund.query`（同一个 `out_request_no`）：`refund_status=REFUND_SUCCESS` → `refunded`；查不到这笔退款 → 用同一个 `out_request_no` 重发退款；仍不确定 → 保持。
- 退款原路退回，支付宝的手续费不退（支付宝规则）。

## 23.6 界面

- 点数页（12.6）：配置了支付时多一个“买点数”区块（点数包、单价、说明“点数进你的个人余额，7 天内没用过可以退”），以及最近的订单（状态：待付款 / 已到账 / 退款中 / 已退款 / 已关闭）。流水里 `purchase` 显示“支付宝购买”，`purchase_refund` 显示“退款扣回”，`purchase_refund_revert` 显示“退款没成功，点数还回”。
- 生成 / 修改因点数不够被拒时（12.3），说明里给出“去买点数”入口。
- 组织者后台的墙额度区块：个人余额不够时给出“去买点数”入口（买到个人余额，再转给墙）。
- 演示模式没有购买入口（与 12 相同）。

## 23.7 运营脚本

`pnpm --filter @nowme/web payments <命令>`：`list [--status <状态>]` 最近订单（不含买家信息）；`sync` 对 `pending` 与 `refunding` 的订单逐个查询 / 确认退款；`show --order <pay_…>`；`close --order <pay_…>` 明确关闭一张待付款订单（调 `alipay.trade.close`，支付宝侧没有这笔交易时只关本地）。服务本身不主动关单：下单带了 `time_expire`，到期由支付宝关闭。脚本从环境变量读密钥，与主站相同。

## 23.8 S17 不变量（`apps/web/test/security/payments.security.test.ts`）

| # | 不变量 | 最低测试要求 |
| --- | --- | --- |
| S17 | 只有支付宝验签通过、且应用 / 卖家 / 订单 / 金额都对上的付款成功结果才入账；同步跳转参数不入账；一张订单只入账一次、只退一次；退款先扣点再退钱，余额不够不能退；订单只有主人能看、能退；支付宝密钥只来自环境变量，不入库、不写日志、不在页面出现 | 伪造签名、改金额、别的 app_id / seller_id、不存在的订单号的通知都返回 `fail` 且余额不变；`return_url` 带“成功”参数而查询未付时不到账；重复通知、通知与查询并发只入账一次；退款时余额不够被拒、点数已扣时支付宝拒绝会还回、未知结果保持退款中且重试不重复扣；别人的订单页与退款 404；退款与下单需会话 / CSRF / Origin；扫描数据库、页面、日志不含两把密钥；生产环境缺密钥拒绝启动；演示模式没有入口 |
