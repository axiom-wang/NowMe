-- 支付宝购买点数（contracts 23）。
--
-- 1. payment_orders：一张订单 = 一次 alipay.trade.page.pay（id 同时是 out_trade_no）。
--    点数与金额在下单时从点数包复制，之后改价目不影响旧订单；金额以分存整数。
--    不存买家的支付宝账号、昵称或任何身份信息。订单是交易记录，注销账号时保留（用户行本来就保留为墓碑）。
CREATE TABLE payment_orders (
  id                   TEXT PRIMARY KEY CHECK (id GLOB 'pay_*'),
  user_id              TEXT NOT NULL REFERENCES users (id),
  credits              INTEGER NOT NULL CHECK (credits BETWEEN 1 AND 100000),
  amount_fen           INTEGER NOT NULL CHECK (amount_fen BETWEEN 1 AND 500000),
  -- pending 待付款；paid 已到账；refunding 已扣回点数、等支付宝退款；refunded 已退款；closed 超时未付
  status               TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'refunding', 'refunded', 'closed')),
  trade_no             TEXT,
  created_at           TEXT NOT NULL,
  expires_at           TEXT NOT NULL,
  paid_at              TEXT,
  closed_at            TEXT,
  refund_requested_at  TEXT,
  refunded_at          TEXT,
  -- 最近一次主动查询 / 重试退款的时间（限制频率）
  synced_at            TEXT,
  updated_at           TEXT NOT NULL,
  CHECK ((status IN ('paid', 'refunding', 'refunded')) = (paid_at IS NOT NULL AND trade_no IS NOT NULL))
);
CREATE INDEX payment_orders_user ON payment_orders (user_id, created_at);
CREATE INDEX payment_orders_open ON payment_orders (status) WHERE status IN ('pending', 'refunding');

-- 2. credit_entries.reason 增加 purchase（支付宝到账）、purchase_refund（退款扣回）、purchase_refund_revert（支付宝拒绝退款，点数还回）。
--    三者都按订单 ID 唯一：一张订单只入账一次、只扣回一次、只还回一次。
--    SQLite 不能修改 CHECK，只能重建表（同 011）；保持行顺序、索引与“只追加”触发器。
CREATE TABLE credit_entries_v26 (
  id             TEXT PRIMARY KEY CHECK (id GLOB 'cre_*'),
  account_kind   TEXT NOT NULL CHECK (account_kind IN ('user', 'wall')),
  account_id     TEXT NOT NULL,
  delta          INTEGER NOT NULL CHECK (delta <> 0),
  balance_after  INTEGER NOT NULL CHECK (balance_after >= 0),
  reason         TEXT NOT NULL CHECK (reason IN ('redeem', 'grant', 'signup', 'adjust', 'sponsor_out', 'sponsor_in', 'sponsor_return', 'job', 'job_refund', 'account_deleted', 'purchase', 'purchase_refund', 'purchase_refund_revert')),
  ref_id         TEXT,
  actor_id       TEXT,
  created_at     TEXT NOT NULL
);
INSERT INTO credit_entries_v26 (id, account_kind, account_id, delta, balance_after, reason, ref_id, actor_id, created_at)
  SELECT id, account_kind, account_id, delta, balance_after, reason, ref_id, actor_id, created_at FROM credit_entries ORDER BY rowid;
DROP TABLE credit_entries;
ALTER TABLE credit_entries_v26 RENAME TO credit_entries;

CREATE INDEX credit_entries_account ON credit_entries (account_kind, account_id, created_at);
CREATE UNIQUE INDEX credit_entries_once ON credit_entries (reason, ref_id) WHERE reason IN ('job', 'job_refund', 'redeem', 'purchase', 'purchase_refund', 'purchase_refund_revert');
CREATE UNIQUE INDEX credit_entries_signup ON credit_entries (account_id) WHERE reason = 'signup';
CREATE INDEX credit_entries_wall_actor ON credit_entries (account_id, actor_id) WHERE account_kind = 'wall';

CREATE TRIGGER credit_entries_no_update BEFORE UPDATE ON credit_entries
BEGIN
  SELECT RAISE(ABORT, 'credit_entries 只追加，不能修改');
END;
CREATE TRIGGER credit_entries_no_delete BEFORE DELETE ON credit_entries
BEGIN
  SELECT RAISE(ABORT, 'credit_entries 只追加，不能删除');
END;
