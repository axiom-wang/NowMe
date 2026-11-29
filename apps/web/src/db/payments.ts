/**
 * 支付宝订单的存储（contracts 23.2）。状态怎么变、何时入账 / 退款在 services/payments.ts；
 * 这里的状态更新都带“从哪个状态来”的条件，并发时只有一次能成功（返回 false 表示状态已经被别人改过）。
 */
import type { Database } from './database.js';

export type PaymentStatus = 'pending' | 'paid' | 'refunding' | 'refunded' | 'closed';

export interface PaymentOrder {
  id: string;
  userId: string;
  credits: number;
  amountFen: number;
  status: PaymentStatus;
  tradeNo: string | null;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
  closedAt: string | null;
  refundRequestedAt: string | null;
  refundedAt: string | null;
  syncedAt: string | null;
  updatedAt: string;
}

function toOrder(row: Record<string, unknown>): PaymentOrder {
  return {
    id: row.id as string,
    userId: row.user_id as string,
    credits: Number(row.credits),
    amountFen: Number(row.amount_fen),
    status: row.status as PaymentStatus,
    tradeNo: (row.trade_no as string | null) ?? null,
    createdAt: row.created_at as string,
    expiresAt: row.expires_at as string,
    paidAt: (row.paid_at as string | null) ?? null,
    closedAt: (row.closed_at as string | null) ?? null,
    refundRequestedAt: (row.refund_requested_at as string | null) ?? null,
    refundedAt: (row.refunded_at as string | null) ?? null,
    syncedAt: (row.synced_at as string | null) ?? null,
    updatedAt: row.updated_at as string,
  };
}

export function createPaymentsRepo(db: Database) {
  const insert = db.prepare(
    "INSERT INTO payment_orders (id, user_id, credits, amount_fen, status, created_at, expires_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
  );
  const byId = db.prepare('SELECT * FROM payment_orders WHERE id = ?');
  const byUser = db.prepare('SELECT * FROM payment_orders WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?');
  const recent = db.prepare('SELECT * FROM payment_orders ORDER BY created_at DESC, rowid DESC LIMIT ?');
  const recentByStatus = db.prepare('SELECT * FROM payment_orders WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?');
  const open = db.prepare("SELECT * FROM payment_orders WHERE status IN ('pending', 'refunding') ORDER BY created_at");
  const markPaid = db.prepare(
    "UPDATE payment_orders SET status = 'paid', trade_no = ?, paid_at = ?, closed_at = NULL, updated_at = ? WHERE id = ? AND status IN ('pending', 'closed')",
  );
  const markClosed = db.prepare("UPDATE payment_orders SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'");
  const markRefunding = db.prepare("UPDATE payment_orders SET status = 'refunding', refund_requested_at = ?, updated_at = ? WHERE id = ? AND status = 'paid'");
  const markRefunded = db.prepare("UPDATE payment_orders SET status = 'refunded', refunded_at = ?, updated_at = ? WHERE id = ? AND status = 'refunding'");
  // 支付宝拒绝退款后回到 paid，但保留 refund_requested_at：同一张订单不能再自己申请（流水按订单唯一），需要联系运营
  const revertRefund = db.prepare("UPDATE payment_orders SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'refunding'");
  const touchSynced = db.prepare('UPDATE payment_orders SET synced_at = ? WHERE id = ?');

  const changed = (result: { changes: number | bigint }) => Number(result.changes) === 1;

  return {
    create(input: { id: string; userId: string; credits: number; amountFen: number; createdAt: string; expiresAt: string }): PaymentOrder {
      insert.run(input.id, input.userId, input.credits, input.amountFen, input.createdAt, input.expiresAt, input.createdAt);
      return toOrder(byId.get(input.id) as Record<string, unknown>);
    },
    findById(id: string): PaymentOrder | null {
      const row = byId.get(id) as Record<string, unknown> | undefined;
      return row ? toOrder(row) : null;
    },
    listByUser(userId: string, limit: number): PaymentOrder[] {
      return (byUser.all(userId, limit) as Record<string, unknown>[]).map(toOrder);
    },
    listRecent(limit: number, status?: PaymentStatus): PaymentOrder[] {
      const rows = status ? recentByStatus.all(status, limit) : recent.all(limit);
      return (rows as Record<string, unknown>[]).map(toOrder);
    },
    /** 待付款与退款中的订单（运营脚本 sync）。 */
    listOpen(): PaymentOrder[] {
      return (open.all() as Record<string, unknown>[]).map(toOrder);
    },
    markPaid(id: string, tradeNo: string, at: string): boolean {
      return changed(markPaid.run(tradeNo, at, at, id));
    },
    markClosed(id: string, at: string): boolean {
      return changed(markClosed.run(at, at, id));
    },
    markRefunding(id: string, at: string): boolean {
      return changed(markRefunding.run(at, at, id));
    },
    markRefunded(id: string, at: string): boolean {
      return changed(markRefunded.run(at, at, id));
    },
    revertRefund(id: string, at: string): boolean {
      return changed(revertRefund.run(at, id));
    },
    touchSynced(id: string, at: string): void {
      touchSynced.run(at, id);
    },
  };
}
