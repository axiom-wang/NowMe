/**
 * 支付宝购买点数（contracts 23，S17）：下单、到账、关闭、退款。
 *
 * 规则：
 * - 只有验签通过、且应用 / 卖家 / 订单 / 金额都对上的“付款成功”才入账；同步跳转带回的参数一律不信，以主动查询为准。
 * - 一张订单只入账一次（订单状态条件更新 + `purchase` 流水按订单唯一）。
 * - 退款先扣点（`purchase_refund`，余额不够就不能退）再调支付宝；支付宝明确拒绝时把点数还回（`purchase_refund_revert`），
 *   结果不确定时保持“退款中”，之后先用退款查询确认，查不到这笔退款再用同一个 out_request_no 重发（支付宝侧幂等）。
 * - 不主动关闭支付宝侧的交易：下单时带了 time_expire，到期由支付宝关闭；运营可以用脚本明确关单。
 */
import {
  fenToYuan,
  generateId,
  PAYMENT_CLOSE_GRACE_MS,
  PAYMENT_ORDER_TTL_MS,
  PAYMENT_REFUND_QUERY_DELAY_MS,
  PAYMENT_REFUND_WINDOW_MS,
  PAYMENT_SYNC_INTERVAL_MS,
  yuanToFen,
  type CreditPack,
} from '@nowme/contracts';
import type { AppDeps } from '../context.js';
import { InsufficientCredits } from '../db/credits.js';
import { transaction } from '../db/index.js';
import type { PaymentOrder } from '../db/payments.js';
import type { AlipayClient } from '../payments/alipay.js';
import { userAccount } from './billing.js';

export type PaymentDeps = Pick<AppDeps, 'db' | 'repos' | 'now' | 'config' | 'log'> & { alipay: AlipayClient };

export const NOTIFY_PATH = '/pay/alipay/notify';
export const orderPath = (orderId: string) => `/account/credits/orders/${orderId}`;

/** 配置了支付且密钥可用时返回带客户端的依赖；否则 null（界面不显示购买入口）。 */
export function paymentDeps(deps: AppDeps): PaymentDeps | null {
  return deps.alipay && deps.config.payments ? { ...deps, alipay: deps.alipay } : null;
}

export function packsOf(deps: Pick<AppDeps, 'config'>): CreditPack[] {
  return deps.config.payments?.packs ?? [];
}

// ---------------------------------------------------------------------------
// 下单与跳转
// ---------------------------------------------------------------------------

export function createOrder(deps: PaymentDeps, userId: string, packIndex: number): { ok: true; order: PaymentOrder } | { ok: false; error: 'bad-pack' } {
  const pack = packsOf(deps)[packIndex];
  if (!Number.isInteger(packIndex) || !pack) return { ok: false, error: 'bad-pack' };
  const now = deps.now();
  const order = deps.repos.payments.create({
    id: generateId('pay'),
    userId,
    credits: pack.credits,
    amountFen: pack.amountFen,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PAYMENT_ORDER_TTL_MS).toISOString(),
  });
  deps.log(`[payments] 新订单 ${order.id}（${order.credits} 点，${fenToYuan(order.amountFen)} 元）`);
  return { ok: true, order };
}

/** 订单还能不能去付款（没过期的待付款订单）。 */
export function payable(order: PaymentOrder, now: Date): boolean {
  return order.status === 'pending' && order.expiresAt > now.toISOString();
}

/** 支付宝服务器能访问到的通知地址：只有公网 https 主站才有；本地开发（localhost / 内网）返回 null。 */
export function notifyUrlOf(webOrigin: string): string | null {
  const url = new URL(webOrigin);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host.endsWith('.localhost') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host) || host === '::1';
  return url.protocol === 'https:' && !local ? `${url.origin}${NOTIFY_PATH}` : null;
}

export function payUrl(deps: PaymentDeps, order: PaymentOrder): string {
  const origin = deps.config.webOrigin;
  return deps.alipay.pagePayUrl({
    outTradeNo: order.id,
    amountFen: order.amountFen,
    subject: `NOWMe 点数 ${order.credits} 点`,
    expiresAt: new Date(order.expiresAt),
    returnUrl: `${origin}${orderPath(order.id)}`,
    notifyUrl: notifyUrlOf(origin),
    now: deps.now(),
  });
}

// ---------------------------------------------------------------------------
// 到账与关闭
// ---------------------------------------------------------------------------

/** 付款成功：订单 pending / closed → paid，并给买的人入账。已经处理过的订单什么都不做。 */
export function applyPaid(deps: Pick<AppDeps, 'db' | 'repos' | 'now' | 'log'>, orderId: string, tradeNo: string): 'credited' | 'already' | 'missing' {
  const result = transaction(deps.db, () => {
    const order = deps.repos.payments.findById(orderId);
    if (!order) return 'missing' as const;
    const nowIso = deps.now().toISOString();
    if (!deps.repos.payments.markPaid(order.id, tradeNo, nowIso)) return 'already' as const;
    deps.repos.credits.post({ account: userAccount(order.userId), delta: order.credits, reason: 'purchase', refId: order.id, actorId: order.userId, at: nowIso });
    deps.repos.events.record({ type: 'credits_purchase', wallId: null, pageId: null, actorId: order.userId, props: { credits: order.credits, amountFen: order.amountFen }, createdAt: nowIso });
    return 'credited' as const;
  });
  if (result === 'credited') deps.log(`[payments] 订单 ${orderId} 已到账`);
  return result;
}

function finishRefund(deps: Pick<AppDeps, 'db' | 'repos' | 'now' | 'log'>, order: PaymentOrder): boolean {
  const done = transaction(deps.db, () => {
    const nowIso = deps.now().toISOString();
    if (!deps.repos.payments.markRefunded(order.id, nowIso)) return false;
    deps.repos.events.record({ type: 'credits_purchase_refund', wallId: null, pageId: null, actorId: order.userId, props: { credits: order.credits, amountFen: order.amountFen }, createdAt: nowIso });
    return true;
  });
  if (done) deps.log(`[payments] 订单 ${order.id} 已退款`);
  return done;
}

const SUCCESS_STATUSES: ReadonlySet<string> = new Set(['TRADE_SUCCESS', 'TRADE_FINISHED']);

/**
 * 处理异步通知，返回给支付宝的纯文本：`success`（已处理，不再重发）或 `fail`（不认这条通知）。
 * 验签、应用、卖家、订单、金额任一不对都是 fail，且什么都不改。
 */
export function handleNotify(deps: PaymentDeps, params: Readonly<Record<string, string>>): 'success' | 'fail' {
  const reject = (why: string) => {
    deps.log(`[payments] 拒绝异步通知：${why}`);
    return 'fail' as const;
  };
  if (!deps.alipay.verifyNotify(params)) return reject('验签失败');
  if (params.app_id !== deps.alipay.appId) return reject('app_id 不对');
  if (deps.alipay.sellerId && params.seller_id !== deps.alipay.sellerId) return reject('seller_id 不对');
  const order = /^pay_[a-z2-7]{26}$/.test(params.out_trade_no ?? '') ? deps.repos.payments.findById(params.out_trade_no!) : null;
  if (!order) return reject('订单不存在');
  if (yuanToFen(params.total_amount ?? '') !== order.amountFen) return reject(`订单 ${order.id} 金额不对`);
  const status = params.trade_status ?? '';
  // 退款、关单、分账等事件也可能带 TRADE_SUCCESS：带有这些特征的通知不是付款成功
  const refundEvent = ['out_biz_no', 'gmt_refund', 'refund_fee'].some((key) => (params[key] ?? '') !== '');
  if (SUCCESS_STATUSES.has(status) && refundEvent) {
    if (order.status === 'refunding' && yuanToFen(params.refund_fee ?? '') === order.amountFen) finishRefund(deps, order);
    return 'success';
  }
  if (SUCCESS_STATUSES.has(status)) {
    const tradeNo = params.trade_no;
    if (!tradeNo || !/^[0-9A-Za-z_]{1,64}$/.test(tradeNo)) return reject(`订单 ${order.id} 缺少交易号`);
    applyPaid(deps, order.id, tradeNo);
    return 'success';
  }
  if (status === 'TRADE_CLOSED') {
    if (order.status === 'pending') deps.repos.payments.markClosed(order.id, deps.now().toISOString());
    else if (order.status === 'refunding') finishRefund(deps, order);
    return 'success';
  }
  return 'success';
}

/**
 * 主动和支付宝对一次账（打开订单页、运营脚本 sync）：待付款的查交易状态，退款中的重试退款。
 * 同一订单 PAYMENT_SYNC_INTERVAL_MS 内最多一次（`force` 跳过）。返回最新的订单。
 */
export async function syncOrder(deps: PaymentDeps, order: PaymentOrder, options: { force?: boolean } = {}): Promise<PaymentOrder> {
  if (order.status !== 'pending' && order.status !== 'refunding') return order;
  const now = deps.now();
  if (!options.force && order.syncedAt && now.getTime() - Date.parse(order.syncedAt) < PAYMENT_SYNC_INTERVAL_MS) return order;
  deps.repos.payments.touchSynced(order.id, now.toISOString());
  if (order.status === 'refunding') {
    // 退款查询离退款请求太近查不到（支付宝建议至少隔 10 秒）
    if (order.refundRequestedAt && now.getTime() - Date.parse(order.refundRequestedAt) < PAYMENT_REFUND_QUERY_DELAY_MS) return order;
    const queried = await deps.alipay.refundQuery({ outTradeNo: order.id, outRequestNo: order.id, now });
    if (queried.kind === 'ok' && queried.data.refundStatus === 'REFUND_SUCCESS') finishRefund(deps, order);
    else if (queried.kind === 'ok') await performRefund(deps, order); // 支付宝没有这笔退款：用同一个请求号重发
    else deps.log(`[payments] 查询订单 ${order.id} 的退款没有确定结果（${queried.kind === 'rejected' ? queried.subCode : queried.reason}）`);
  } else {
    const result = await deps.alipay.query(order.id, now);
    const overdue = now.getTime() > Date.parse(order.expiresAt) + PAYMENT_CLOSE_GRACE_MS;
    if (result.kind === 'ok') {
      const { tradeStatus, tradeNo, totalAmount } = result.data;
      if (tradeStatus && SUCCESS_STATUSES.has(tradeStatus) && tradeNo && yuanToFen(totalAmount ?? '') === order.amountFen) applyPaid(deps, order.id, tradeNo);
      else if (tradeStatus === 'TRADE_CLOSED' || (tradeStatus === 'WAIT_BUYER_PAY' && overdue)) deps.repos.payments.markClosed(order.id, now.toISOString());
    } else if (result.kind === 'rejected' && result.subCode === 'ACQ.TRADE_NOT_EXIST' && overdue) {
      deps.repos.payments.markClosed(order.id, now.toISOString());
    } else if (result.kind === 'unknown') {
      deps.log(`[payments] 查询订单 ${order.id} 没有确定结果（${result.reason}）`);
    }
  }
  return deps.repos.payments.findById(order.id) ?? order;
}

// ---------------------------------------------------------------------------
// 退款
// ---------------------------------------------------------------------------

export type RefundCheck = { ok: true } | { ok: false; error: 'refund-state' | 'refund-window' | 'refund-spent' | 'refund-tried' };

/** 这张订单现在能不能自己退（给界面决定是否显示按钮，退款时会再检查一次）。 */
export function refundCheck(deps: Pick<AppDeps, 'repos' | 'now'>, order: PaymentOrder): RefundCheck {
  if (order.status !== 'paid' || !order.paidAt) return { ok: false, error: 'refund-state' };
  if (order.refundRequestedAt) return { ok: false, error: 'refund-tried' };
  if (deps.now().getTime() - Date.parse(order.paidAt) > PAYMENT_REFUND_WINDOW_MS) return { ok: false, error: 'refund-window' };
  if (deps.repos.credits.balanceOf(userAccount(order.userId)) < order.credits) return { ok: false, error: 'refund-spent' };
  return { ok: true };
}

export type RefundResult = { ok: true; order: PaymentOrder } | { ok: false; error: 'not-found' | Extract<RefundCheck, { ok: false }>['error'] | 'refund-rejected' };

/** 主人申请退款。调用方只保证已登录；这里检查订单归属（不是自己的一律 not-found）。 */
export async function requestRefund(deps: PaymentDeps, userId: string, orderId: string): Promise<RefundResult> {
  const step = transaction(deps.db, (): RefundResult => {
    const order = deps.repos.payments.findById(orderId);
    if (!order || order.userId !== userId) return { ok: false, error: 'not-found' };
    const check = refundCheck(deps, order);
    if (!check.ok) return check;
    const nowIso = deps.now().toISOString();
    try {
      // 先扣点再退钱：扣点与改状态在同一个事务里，并发的生成任务不会把要退的点数用掉
      deps.repos.credits.post({ account: userAccount(userId), delta: -order.credits, reason: 'purchase_refund', refId: order.id, actorId: userId, at: nowIso });
    } catch (error) {
      if (error instanceof InsufficientCredits) return { ok: false, error: 'refund-spent' };
      throw error;
    }
    if (!deps.repos.payments.markRefunding(order.id, nowIso)) throw new Error('订单状态已变化');
    return { ok: true, order: deps.repos.payments.findById(order.id)! };
  });
  if (!step.ok) return step;
  deps.repos.payments.touchSynced(step.order.id, deps.now().toISOString());
  const outcome = await performRefund(deps, step.order);
  const latest = deps.repos.payments.findById(step.order.id)!;
  return outcome === 'rejected' ? { ok: false, error: 'refund-rejected' } : { ok: true, order: latest };
}

/** 调支付宝退款（全额，out_request_no 固定为订单 ID）。 */
async function performRefund(deps: PaymentDeps, order: PaymentOrder): Promise<'refunded' | 'rejected' | 'pending'> {
  const result = await deps.alipay.refund({ outTradeNo: order.id, amountFen: order.amountFen, outRequestNo: order.id, reason: 'NOWMe 点数退款', now: deps.now() });
  if (result.kind === 'ok') {
    if (result.data.fundChange || (yuanToFen(result.data.refundFee ?? '') ?? 0) >= order.amountFen) {
      finishRefund(deps, order);
      return 'refunded';
    }
    return 'pending';
  }
  if (result.kind === 'rejected') {
    const reverted = transaction(deps.db, () => {
      const nowIso = deps.now().toISOString();
      if (!deps.repos.payments.revertRefund(order.id, nowIso)) return false;
      deps.repos.credits.post({ account: userAccount(order.userId), delta: order.credits, reason: 'purchase_refund_revert', refId: order.id, actorId: order.userId, at: nowIso });
      return true;
    });
    deps.log(`[payments] 支付宝拒绝订单 ${order.id} 的退款（${result.subCode}）${reverted ? '，点数已还回' : ''}`);
    return 'rejected';
  }
  deps.log(`[payments] 订单 ${order.id} 的退款结果不确定（${result.reason}），保持退款中`);
  return 'pending';
}
