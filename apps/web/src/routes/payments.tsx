/**
 * 支付宝购买点数（contracts 23）。
 *
 * | 路径 | 谁能访问 | 说明 |
 * | --- | --- | --- |
 * | POST /account/credits/orders | 登录用户（会话 + CSRF + Origin） | 按点数包下单，303 到订单页；按用户限流 |
 * | GET /account/credits/orders/:orderId | 下单的人（别人 404） | 订单状态、去支付宝付款的链接、退款；也是支付宝的 return_url（带回的参数不信，主动查询） |
 * | POST /account/credits/orders/:orderId/refund | 下单的人（会话 + CSRF + Origin） | 自己退款（到账 7 天内、点数没用掉） |
 * | POST /pay/alipay/notify | 支付宝服务器（不读会话，按来源地址宽松限流） | 异步通知：验签 + 核对后入账，回 `success` / `fail` |
 *
 * 没有配置支付（或缺少密钥）时这些路由都不存在；演示模式同样没有。
 */
import type { AppDeps, AppHono } from '../context.js';
import { RATE_RULES } from '../constants.js';
import { clientAddress } from '../security/client.js';
import { requireForm } from '../security/forms.js';
import { authOf, requireUser } from '../security/session.js';
import { userAccount } from '../services/billing.js';
import { createOrder, handleNotify, NOTIFY_PATH, orderPath, payable, paymentDeps, payUrl, refundCheck, requestRefund, syncOrder } from '../services/payments.js';
import { renderNotFound } from '../views/errors.js';
import { renderPage } from '../views/layout.js';
import { OrderView, type RefundState } from '../views/payments.js';

const ORDER_ID = /^pay_[a-z2-7]{26}$/;

const REFUND_ERROR_TEXT = {
  'refund-state': '这张订单现在不能退款。',
  'refund-window': '到账已经超过 7 天，不能自己退款了。',
  'refund-spent': '这笔点数已经用掉了一部分，不能退款。',
  'refund-tried': '这张订单已经申请过退款。',
  'refund-rejected': '支付宝没有受理这次退款，点数已经还给你。需要的话请联系我们处理。',
  limited: '操作有点频繁，过几分钟再试。',
} as const;

export function registerPaymentRoutes(app: AppHono, deps: AppDeps): void {
  if (deps.demo) return;
  const payments = paymentDeps(deps);
  if (!payments) return;
  const user = requireUser(deps);
  const form = requireForm(deps);

  app.post('/account/credits/orders', form, (c) => {
    const auth = authOf(c);
    if (!deps.rateLimiter.hit('payment-order', auth.user.id, RATE_RULES.paymentOrder).ok) return c.redirect('/account/credits?buy=limited#buy', 303);
    const raw = c.get('form').pack ?? '';
    const result = createOrder(payments, auth.user.id, /^\d{1,2}$/.test(raw) ? Number(raw) : -1);
    if (!result.ok) return c.redirect('/account/credits?buy=bad-pack#buy', 303);
    return c.redirect(orderPath(result.order.id), 303);
  });

  const findOwn = (userId: string, orderId: string) => {
    if (!ORDER_ID.test(orderId)) return null;
    const order = deps.repos.payments.findById(orderId);
    return order && order.userId === userId ? order : null;
  };

  app.get('/account/credits/orders/:orderId', user, async (c) => {
    const auth = authOf(c);
    const found = findOwn(auth.user.id, c.req.param('orderId'));
    if (!found) return renderNotFound(c);
    // 从支付宝跳回来时带的参数一律不看：以服务端主动查询的结果为准（同一订单 5 秒内最多查一次）
    const order = await syncOrder(payments, found);
    const check = refundCheck(deps, order);
    const refund: RefundState = check.ok ? { can: true } : { can: false, reason: check.error };
    const errorKey = c.req.query('error') as keyof typeof REFUND_ERROR_TEXT | undefined;
    return renderPage(c, {
      title: '订单',
      bodyClass: 'page--credits',
      body: (
        <OrderView
          csrf={auth.session.csrfToken}
          order={order}
          payUrl={payable(order, deps.now()) ? payUrl(payments, order) : null}
          refund={refund}
          balance={deps.repos.credits.balanceOf(userAccount(auth.user.id))}
          notice={c.req.query('refund') === '1' ? 'refund-requested' : null}
          error={errorKey && errorKey in REFUND_ERROR_TEXT ? REFUND_ERROR_TEXT[errorKey] : null}
        />
      ),
    });
  });

  app.post('/account/credits/orders/:orderId/refund', form, async (c) => {
    const auth = authOf(c);
    const orderId = c.req.param('orderId');
    if (!findOwn(auth.user.id, orderId)) return renderNotFound(c);
    if (!deps.rateLimiter.hit('payment-refund', auth.user.id, RATE_RULES.paymentRefund).ok) return c.redirect(`${orderPath(orderId)}?error=limited`, 303);
    const result = await requestRefund(payments, auth.user.id, orderId);
    if (!result.ok) return result.error === 'not-found' ? renderNotFound(c) : c.redirect(`${orderPath(orderId)}?error=${result.error}`, 303);
    return c.redirect(`${orderPath(orderId)}?refund=1`, 303);
  });

  // 异步通知：支付宝服务器直接 POST，没有会话、没有 Origin。只认验签通过且核对一致的通知。
  app.post(NOTIFY_PATH, async (c) => {
    const plain = (body: 'success' | 'fail') => c.text(body, 200, { 'Cache-Control': 'no-store' });
    if (!deps.rateLimiter.hit('payment-notify', clientAddress(c, deps.config.trustProxyHops), RATE_RULES.paymentNotify).ok) return plain('fail');
    if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header('content-type') ?? '')) return plain('fail');
    const params: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(await c.req.text())) {
      // 同名参数出现两次时不认（验签与读取可能取到不同的值）
      if (Object.hasOwn(params, key)) return plain('fail');
      params[key] = value;
    }
    return plain(handleNotify(payments, params));
  });
}

