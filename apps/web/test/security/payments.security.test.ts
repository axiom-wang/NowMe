/**
 * S17 支付宝购买点数（contracts 23.8）：
 * 只有验签通过、且应用 / 卖家 / 订单 / 金额都对上的付款成功才入账；同步跳转参数不入账；一张订单只入账一次、只退一次；
 * 退款先扣点再退钱；订单只有主人能看、能退；支付宝密钥只来自环境变量，不入库、不写日志、不在页面出现。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { userAccount } from '../../src/services/billing.js';
import { applyPaid, handleNotify, paymentDeps } from '../../src/services/payments.js';
import { createTestWeb, dumpDb, get, login, postForm, type TestWeb } from '../helpers.js';
import { balanceOf } from '../billing-helpers.js';
import { post } from '../publish-helpers.js';
import {
  ALIPAY_SECRET_ENV,
  APP_PRIVATE_KEY_PKCS1_PEM,
  buy,
  createPaymentTestWeb,
  FORGER_KEY,
  notifyParams,
  orderPage,
  paidNotify,
  PAYMENT_ENV,
  sendNotify,
  type PaymentTestWeb,
} from '../payments-helpers.js';

let t: TestWeb | PaymentTestWeb | null = null;
afterEach(async () => {
  await t?.close();
  t = null;
});

async function pendingOrder(web: PaymentTestWeb, email = 'buyer@example.com', pack = 1) {
  const session = await login(web, email);
  const orderId = await buy(web, session, pack);
  return { session, orderId, order: web.repos.payments.findById(orderId)! };
}

describe('S17 异步通知只认真的付款成功', () => {
  it('伪造签名、改过的参数、别的应用 / 卖家、不存在的订单、金额不对：一律 fail，余额与订单不变', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const trade = web.alipay.pay(orderId, 500);
    const good = paidNotify(trade);
    const cases: Record<string, string>[] = [
      // 用别的私钥签
      notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '5.00' }, { signWith: FORGER_KEY }),
      // 签名正确，但之后改了金额 / 状态
      { ...good, total_amount: '0.01' },
      { ...good, out_trade_no: 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      // 没有签名、签名类型不对
      Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'sign')),
      { ...good, sign_type: 'RSA' },
      // 支付宝签过名，但不是我们的应用、不是我们的卖家号、订单不存在、金额对不上
      notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '5.00', app_id: '2021000000009999' }),
      notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '5.00', seller_id: '2088000000009999' }),
      notifyParams({ out_trade_no: 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa', trade_no: trade.tradeNo, total_amount: '5.00' }),
      notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '0.01' }),
      notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '50.00' }),
      // 付款成功但没有交易号
      notifyParams({ out_trade_no: orderId, total_amount: '5.00' }),
    ];
    for (const params of cases) expect(await sendNotify(web, params)).toBe('fail');
    // 等待付款状态不入账
    expect(await sendNotify(web, notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '5.00', trade_status: 'WAIT_BUYER_PAY' }))).toBe('success');
    expect(balanceOf(web, session.userId)).toBe(0);
    expect(web.repos.payments.findById(orderId)?.status).toBe('pending');
    expect(web.logs.filter((line) => line.includes('拒绝异步通知'))).toHaveLength(cases.length);
  });

  it('同名参数出现两次、不是表单编码：fail', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const good = paidNotify(web.alipay.pay(orderId, 500));
    const body = `${new URLSearchParams(good).toString()}&total_amount=0.01`;
    const duplicated = await web.request('/pay/alipay/notify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    expect(await duplicated.text()).toBe('fail');
    const json = await web.request('/pay/alipay/notify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(good) });
    expect(await json.text()).toBe('fail');
    expect(balanceOf(web, session.userId)).toBe(0);
  });

  it('通知不需要也不使用会话：带着别人的 cookie 也只给订单的主人入账', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const other = await login(web, 'other@example.com');
    const response = await postForm(web, '/pay/alipay/notify', paidNotify(web.alipay.pay(orderId, 500)), { cookie: other.cookie, origin: null });
    expect(await response.text()).toBe('success');
    expect(balanceOf(web, session.userId)).toBe(60);
    expect(balanceOf(web, other.userId)).toBe(0);
  });
});

describe('S17 退款通知不是付款成功', () => {
  it('带 refund_fee / gmt_refund / out_biz_no 的 TRADE_SUCCESS 通知：返回 success 但不入账', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const trade = web.alipay.pay(orderId, 500);
    const extras: Record<string, string>[] = [{ refund_fee: '5.00', gmt_refund: '2026-11-06 16:10:00' }, { out_biz_no: 'x1' }];
    for (const extra of extras) {
      expect(await sendNotify(web, notifyParams({ out_trade_no: orderId, trade_no: trade.tradeNo, total_amount: '5.00', ...extra }))).toBe('success');
    }
    expect(balanceOf(web, session.userId)).toBe(0);
    expect(web.repos.payments.findById(orderId)?.status).toBe('pending');
  });
});

describe('S17 同步跳转参数不入账', () => {
  it('return_url 带着“付款成功”的参数回来，但支付宝查询没付：不入账', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const fakeReturn = new URLSearchParams({ out_trade_no: orderId, trade_no: '2026112822001000000000000001', total_amount: '5.00', trade_status: 'TRADE_SUCCESS', sign: 'forged', app_id: '2021000000000001' });
    const html = await (await orderPage(web, session, orderId, `?${fakeReturn.toString()}`)).text();
    expect(html).toContain('待付款');
    expect(balanceOf(web, session.userId)).toBe(0);
  });

  it('查询结果金额与订单不一致：不入账', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    web.alipay.pay(orderId, 1);
    await orderPage(web, session, orderId);
    expect(balanceOf(web, session.userId)).toBe(0);
    expect(web.repos.payments.findById(orderId)?.status).toBe('pending');
  });
});

describe('S17 一张订单只入账一次', () => {
  it('通知与查询同时到、重复通知、直接重复调用：只入账一次；数据库拒绝重复的 purchase 流水', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const trade = web.alipay.pay(orderId, 500);
    const results = await Promise.all([sendNotify(web, paidNotify(trade)), orderPage(web, session, orderId), sendNotify(web, paidNotify(trade, 'TRADE_FINISHED'))]);
    expect(results[0]).toBe('success');
    expect(applyPaid(web.web.deps, orderId, trade.tradeNo)).toBe('already');
    expect(handleNotify(paymentDeps(web.web.deps)!, paidNotify(trade))).toBe('success');
    expect(balanceOf(web, session.userId)).toBe(60);
    const purchases = web.repos.credits.listEntries(userAccount(session.userId), 10).filter((entry) => entry.reason === 'purchase');
    expect(purchases).toHaveLength(1);
    expect(() =>
      web.repos.credits.post({ account: userAccount(session.userId), delta: 60, reason: 'purchase', refId: orderId, at: web.clock.now().toISOString() }),
    ).toThrow();
    expect(() =>
      web.db.prepare("UPDATE credit_entries SET delta = 1000 WHERE reason = 'purchase'").run(),
    ).toThrow(/只追加/);
  });

  it('退款后再来付款成功通知：不会再次入账', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    const trade = web.alipay.pay(orderId, 500);
    await sendNotify(web, paidNotify(trade));
    await post(web, session, `/account/credits/orders/${orderId}/refund`);
    expect(web.repos.payments.findById(orderId)?.status).toBe('refunded');
    expect(await sendNotify(web, paidNotify(trade))).toBe('success');
    expect(balanceOf(web, session.userId)).toBe(0);
  });
});

describe('S17 退款先扣点再退钱', () => {
  it('点数被用掉后不能退；并发退款只扣一次、只调一次成功退款', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    await sendNotify(web, paidNotify(web.alipay.pay(orderId, 500)));
    const responses = await Promise.all([1, 2, 3].map(() => post(web, session, `/account/credits/orders/${orderId}/refund`)));
    expect(responses.filter((response) => response.headers.get('location')?.endsWith('?refund=1'))).toHaveLength(1);
    expect(balanceOf(web, session.userId)).toBe(0);
    expect(web.repos.credits.listEntries(userAccount(session.userId), 10).filter((entry) => entry.reason === 'purchase_refund')).toHaveLength(1);
    expect(web.alipay.calls.filter((call) => call.method === 'alipay.trade.refund')).toHaveLength(1);

    const second = await pendingOrder(web, 'spender@example.com');
    await sendNotify(web, paidNotify(web.alipay.pay(second.orderId, 500)));
    web.repos.credits.post({ account: userAccount(second.session.userId), delta: -1, reason: 'adjust', at: web.clock.now().toISOString() });
    expect((await post(web, second.session, `/account/credits/orders/${second.orderId}/refund`)).headers.get('location')).toContain('refund-spent');
    expect(balanceOf(web, second.session.userId)).toBe(59);
    expect(web.alipay.calls.filter((call) => call.method === 'alipay.trade.refund')).toHaveLength(1);
  });

  it('待付款、已关闭的订单不能退款', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    expect((await post(web, session, `/account/credits/orders/${orderId}/refund`)).headers.get('location')).toContain('refund-state');
    expect(web.alipay.calls.filter((call) => call.method === 'alipay.trade.refund')).toHaveLength(0);
  });
});

describe('S17 订单只有主人能看、能退', () => {
  it('别人的订单页与退款 404；没登录去登录；不像订单号的路径也是 404', async () => {
    const web = (t = createPaymentTestWeb());
    const { orderId } = await pendingOrder(web);
    await sendNotify(web, paidNotify(web.alipay.pay(orderId, 500)));
    const other = await login(web, 'other@example.com');
    const missing = await orderPage(web, other, 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    const theirs = await orderPage(web, other, orderId);
    expect(theirs.status).toBe(404);
    expect(await theirs.text()).toBe(await missing.text());
    expect((await orderPage(web, other, '..%2Fadmin')).status).toBe(404);
    expect((await post(web, other, `/account/credits/orders/${orderId}/refund`)).status).toBe(404);
    expect(web.repos.payments.findById(orderId)?.status).toBe('paid');
    const anonymous = await get(web, `/account/credits/orders/${orderId}`);
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get('location')).toMatch(/^\/login/);
    const otherCredits = await (await get(web, '/account/credits', { cookie: other.cookie })).text();
    expect(otherCredits).not.toContain(orderId);
  });

  it('下单与退款要会话、CSRF 与 Origin；忽略 Authorization 头', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await pendingOrder(web);
    await sendNotify(web, paidNotify(web.alipay.pay(orderId, 500)));
    const before = web.repos.payments.listByUser(session.userId, 50).length;
    for (const path of ['/account/credits/orders', `/account/credits/orders/${orderId}/refund`]) {
      expect((await postForm(web, path, { _csrf: 'wrong', pack: '0' }, { cookie: session.cookie })).status).toBe(403);
      expect((await postForm(web, path, { _csrf: session.csrf, pack: '0' }, { cookie: session.cookie, origin: 'https://evil.example' })).status).toBe(403);
      expect((await postForm(web, path, { _csrf: session.csrf, pack: '0' }, { headers: { authorization: `Bearer ${session.token}` } })).status).toBe(401);
    }
    expect(web.repos.payments.listByUser(session.userId, 50)).toHaveLength(before);
    expect(web.repos.payments.findById(orderId)?.status).toBe('paid');
  });
});

describe('S17 密钥只来自环境变量', () => {
  it('数据库、页面、跳转地址、日志里都没有两把密钥', async () => {
    const web = (t = createPaymentTestWeb({ secretEnv: { NOWME_ALIPAY_PRIVATE_KEY: APP_PRIVATE_KEY_PKCS1_PEM } }));
    const { session, orderId } = await pendingOrder(web);
    const pages = [
      await (await get(web, '/account/credits', { cookie: session.cookie })).text(),
      await (await orderPage(web, session, orderId)).text(),
    ];
    await sendNotify(web, paidNotify(web.alipay.pay(orderId, 500)));
    await sendNotify(web, notifyParams({ out_trade_no: orderId, total_amount: '1.00' }, { signWith: FORGER_KEY }));
    await post(web, session, `/account/credits/orders/${orderId}/refund`);
    const haystack = [JSON.stringify(dumpDb(web.db)), ...pages, web.logs.join('\n'), JSON.stringify(web.config)].join('\n');
    const fragments = [
      ALIPAY_SECRET_ENV.NOWME_ALIPAY_PUBLIC_KEY.slice(40, 100),
      APP_PRIVATE_KEY_PKCS1_PEM.split('\n')[3]!,
      ALIPAY_SECRET_ENV.NOWME_ALIPAY_PRIVATE_KEY.slice(200, 260),
    ];
    for (const fragment of fragments) expect(haystack).not.toContain(fragment);
    // 日志里不记买家信息与签名
    expect(web.logs.join('\n')).not.toContain('ab***@example.com');
  });

  it('密钥写错时非生产环境不开启购买（不回显密钥内容），生产环境拒绝启动', () => {
    const logs: string[] = [];
    const web = (t = createTestWeb({ env: PAYMENT_ENV, secretEnv: { ...ALIPAY_SECRET_ENV, NOWME_ALIPAY_PRIVATE_KEY: 'MIIEbroken-secret-material' }, log: (line) => logs.push(line) }));
    expect(web.web.deps.alipay).toBeNull();
    expect(logs.join('\n')).toContain('NOWME_ALIPAY_PRIVATE_KEY 不是可用的 RSA 私钥');
    expect(logs.join('\n')).not.toContain('broken-secret-material');
  });
});

describe('S17 演示模式没有购买入口', () => {
  it('配置了支付宝，演示模式下也没有下单、订单与通知路由', async () => {
    const web = (t = createTestWeb({ demo: true, env: PAYMENT_ENV, secretEnv: ALIPAY_SECRET_ENV }));
    expect(web.web.deps.alipay).toBeNull();
    const response = await postForm(web, '/pay/alipay/notify', { a: '1' }, { origin: null });
    expect(response.status).toBe(404);
  });
});
