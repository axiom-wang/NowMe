/**
 * 支付宝购买点数（contracts 23.6）：点数页里的“买点数”区块与最近订单、单张订单页。只给下单的人看。
 */
import type { FC } from 'hono/jsx';
import { fenToYuan, type CreditPack } from '@nowme/contracts';
import type { PaymentOrder, PaymentStatus } from '../db/payments.js';
import { formatDateTime } from '../format.js';
import { CsrfField, Notice } from './forms.js';

const STATUS_TEXT: Record<PaymentStatus, string> = {
  pending: '待付款',
  paid: '已到账',
  refunding: '退款处理中',
  refunded: '已退款',
  closed: '已关闭',
};

/** 每点多少钱（只用于说明，四舍五入到分）。 */
function unitPrice(pack: CreditPack): string {
  return fenToYuan(Math.max(1, Math.round(pack.amountFen / pack.credits)));
}

export const BuyCredits: FC<{ csrf: string; packs: CreditPack[]; prices: { generate: number; edit: number }; error: string | null; sandbox: boolean }> = ({ csrf, packs, prices, error, sandbox }) => (
  <section class="card stack" aria-labelledby="buy-heading" id="buy">
    <h2 id="buy-heading">用支付宝买点数</h2>
    {sandbox ? <Notice tone="warning">现在连的是支付宝沙箱（测试环境），付款不是真钱，买到的点数只用于测试。</Notice> : null}
    {error ? <Notice tone="error" id="buy-error">{error}</Notice> : null}
    <ul class="credit-packs">
      {packs.map((pack, index) => (
        <li class="credit-packs__item">
          <form method="post" action="/account/credits/orders" class="credit-packs__form">
            <CsrfField token={csrf} />
            <input type="hidden" name="pack" value={String(index)} />
            <span class="credit-packs__credits">
              <strong>{pack.credits}</strong> 点
            </span>
            <span class="muted credit-packs__hint">
              约 {Math.floor(pack.credits / Math.max(1, prices.generate))} 次生成 · 每点 ¥{unitPrice(pack)}
            </span>
            <button type="submit" class="btn btn--primary">
              ¥{fenToYuan(pack.amountFen)} 购买
            </button>
          </form>
        </li>
      ))}
    </ul>
    <p class="muted">
      点数进你的个人余额：用 NOWMe 的 AI 生成一版 {prices.generate} 点、修改一次 {prices.edit} 点；组织者也可以把点数转给自己的墙，让成员免费做页面。到账 7 天内、这笔点数还没用掉的话，可以在订单里自己退款，钱原路退回支付宝。
    </p>
  </section>
);

export const RecentOrders: FC<{ orders: PaymentOrder[] }> = ({ orders }) =>
  orders.length === 0 ? null : (
    <section class="card" aria-labelledby="orders-heading">
      <h2 id="orders-heading">我的订单</h2>
      <ol class="credits-history">
        {orders.map((order) => (
          <li class="credits-history__row">
            <span class="credits-history__what">
              <a href={`/account/credits/orders/${order.id}`}>{order.credits} 点</a>
              <span class="muted credits-history__when">{formatDateTime(order.createdAt)}</span>
            </span>
            <span class="credits-history__delta">¥{fenToYuan(order.amountFen)}</span>
            <span class={`muted credits-history__after order-status order-status--${order.status}`}>{STATUS_TEXT[order.status]}</span>
          </li>
        ))}
      </ol>
    </section>
  );

export type RefundState = { can: true } | { can: false; reason: 'refund-state' | 'refund-window' | 'refund-spent' | 'refund-tried' };

export interface OrderViewProps {
  csrf: string;
  order: PaymentOrder;
  /** 待付款且没过期时的支付宝跳转地址。 */
  payUrl: string | null;
  refund: RefundState;
  balance: number;
  notice: 'refund-requested' | null;
  error: string | null;
}

const REFUND_UNAVAILABLE: Record<Exclude<RefundState, { can: true }>['reason'], string | null> = {
  'refund-state': null,
  'refund-window': '到账已经超过 7 天，不能自己退款了。有问题可以联系我们。',
  'refund-spent': '这笔点数已经用掉了一部分（个人余额少于这单的点数），不能退款。',
  'refund-tried': '这张订单申请过退款但没有成功，点数已经还给你。需要退款的话请联系我们处理。',
};

export const OrderView: FC<OrderViewProps> = ({ csrf, order, payUrl, refund, balance, notice, error }) => (
  <div class="container container--form stack credits">
    <h1 class="display form-title">订单</h1>
    {error ? <Notice tone="error">{error}</Notice> : null}
    {notice === 'refund-requested' && order.status === 'refunded' ? <Notice tone="success">退款成功，钱会原路退回你的支付宝。</Notice> : null}

    <section class="card stack" aria-labelledby="order-heading">
      <h2 id="order-heading">
        {order.credits} 点 · ¥{fenToYuan(order.amountFen)}
      </h2>
      <p class={`order-status order-status--${order.status}`}>
        <strong>{STATUS_TEXT[order.status]}</strong>
      </p>
      {order.status === 'pending' ? (
        payUrl ? (
          <>
            <p class="muted">请在 {formatDateTime(order.expiresAt)} 之前付款。付完会自动回到这里；如果没回来，刷新这一页就能看到结果。</p>
            <p>
              <a class="btn btn--primary" href={payUrl} rel="noreferrer">
                去支付宝付款
              </a>
            </p>
            <p class="muted">电脑上会显示付款二维码，用支付宝扫一扫；手机上可以直接登录支付宝付款。</p>
          </>
        ) : (
          <p class="muted">这张订单已经过了付款时间，我们正在和支付宝确认结果。已经付过款的话，点数会自动到账；没付的话，回到点数页重新下单就行。</p>
        )
      ) : null}
      {order.status === 'paid' ? (
        <p class="muted">
          {order.credits} 点已在 {formatDateTime(order.paidAt!)} 到账，现在个人余额 {balance} 点。
        </p>
      ) : null}
      {order.status === 'refunding' ? <p class="muted">这单的 {order.credits} 点已经扣回，正在等支付宝退款。一般几秒钟就好，刷新这一页可以看最新状态。</p> : null}
      {order.status === 'refunded' ? <p class="muted">已在 {formatDateTime(order.refundedAt!)} 退款，钱原路退回支付宝（到账时间以支付宝为准）。</p> : null}
      {order.status === 'closed' ? <p class="muted">这张订单超时没有付款，已经关闭，不会扣钱。需要的话回到点数页重新下单。</p> : null}
    </section>

    {order.status === 'paid' ? (
      <section class="card stack" aria-labelledby="refund-heading">
        <h2 id="refund-heading">退款</h2>
        {refund.can ? (
          <form method="post" action={`/account/credits/orders/${order.id}/refund`} class="stack">
            <CsrfField token={csrf} />
            <p class="muted">退款会先从你的个人余额扣回 {order.credits} 点，再把 ¥{fenToYuan(order.amountFen)} 原路退回支付宝。</p>
            <button type="submit" class="btn btn--ghost">
              退款
            </button>
          </form>
        ) : (
          <p class="muted">{REFUND_UNAVAILABLE[refund.reason] ?? '这张订单现在不能退款。'}</p>
        )}
      </section>
    ) : null}

    <p class="muted">订单号 {order.id}</p>
    <p>
      <a class="link-block" href="/account/credits">
        返回点数
      </a>
    </p>
  </div>
);
