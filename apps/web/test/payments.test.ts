/**
 * 支付宝购买点数（contracts 23）：下单、跳转地址、到账、关闭、退款、界面、配置。安全不变量见 security/payments.security.test.ts。
 */
import { assertProductionConfig, ConfigError, loadConfig, parseCreditPacks, PAYMENT_CLOSE_GRACE_MS, PAYMENT_ORDER_TTL_MS, PAYMENT_REFUND_WINDOW_MS, yuanToFen, fenToYuan } from '@nowme/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { requestSignContent, rsa2Verify, beijingTime } from '../src/payments/alipay.js';
import { userAccount } from '../src/services/billing.js';
import { buildAccountExport } from '../src/services/account-export.js';
import { notifyUrlOf } from '../src/services/payments.js';
import { readZip } from './account-helpers.js';
import { createTestWeb, get, login, type TestWeb } from './helpers.js';
import { balanceOf } from './billing-helpers.js';
import { post } from './publish-helpers.js';
import {
  ALIPAY_SECRET_ENV,
  APP_ID,
  APP_PRIVATE_KEY_PKCS1_PEM,
  APP_PUBLIC_KEY,
  buy,
  createPaymentTestWeb,
  orderPage,
  paidNotify,
  PAYMENT_ENV,
  payLinkOf,
  sendNotify,
  type PaymentTestWeb,
} from './payments-helpers.js';

let t: TestWeb | PaymentTestWeb | null = null;
afterEach(async () => {
  await t?.close();
  t = null;
});

const SECOND = 1000;

describe('配置', () => {
  it('点数包：点数:元，金额换成分；格式不对时报错', () => {
    expect(parseCreditPacks('20:2, 60:5.9 ,200:15.00')).toEqual([
      { credits: 20, amountFen: 200 },
      { credits: 60, amountFen: 590 },
      { credits: 200, amountFen: 1500 },
    ]);
    for (const bad of ['', '20', '20:', '0:1', '20:0', '20:1.999', '20:-1', '20:1:2', 'a:1', '20:5001', '1:1,2:1,3:1,4:1,5:1,6:1,7:1']) {
      expect(() => parseCreditPacks(bad), bad).toThrow(ConfigError);
    }
    expect(yuanToFen('0.01')).toBe(1);
    expect(yuanToFen('5.9')).toBe(590);
    expect(yuanToFen('5.')).toBeNull();
    expect(fenToYuan(1)).toBe('0.01');
    expect(fenToYuan(1500)).toBe('15.00');
  });

  it('没有 NOWME_ALIPAY_APP_ID 时不开启；默认沙箱网关；不接受别的环境名与卖家号', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).payments).toBeNull();
    const config = loadConfig({ NODE_ENV: 'test', NOWME_ALIPAY_APP_ID: APP_ID });
    expect(config.payments).toMatchObject({ appId: APP_ID, env: 'sandbox', gateway: 'https://openapi-sandbox.dl.alipaydev.com/gateway.do', sellerId: null });
    expect(config.payments?.packs).toHaveLength(3);
    expect(loadConfig({ NODE_ENV: 'test', NOWME_ALIPAY_APP_ID: APP_ID, NOWME_ALIPAY_ENV: 'production' }).payments?.gateway).toBe('https://openapi.alipay.com/gateway.do');
    expect(() => loadConfig({ NODE_ENV: 'test', NOWME_ALIPAY_APP_ID: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: 'test', NOWME_ALIPAY_APP_ID: APP_ID, NOWME_ALIPAY_ENV: 'live' })).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: 'test', NOWME_ALIPAY_APP_ID: APP_ID, NOWME_ALIPAY_SELLER_ID: '123' })).toThrow(ConfigError);
  });

  it('生产环境：缺密钥拒绝启动，沙箱给出提醒', () => {
    const env = {
      NODE_ENV: 'production',
      NOWME_WEB_ORIGIN: 'https://nowme.example.com',
      NOWME_PAGES_ORIGIN: 'https://nowme-pages.example.net',
      NOWME_AI_ENCRYPTION_KEY: 'a'.repeat(64),
      NOWME_MAIL_TRANSPORT: 'smtp',
      NOWME_SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
      NOWME_MAIL_FROM: 'NOWMe <noreply@nowme.example.com>',
      NOWME_WORKER_MODE: 'separate',
      ...PAYMENT_ENV,
    };
    const config = loadConfig(env);
    expect(() => assertProductionConfig(config, env, 'web')).toThrow(/NOWME_ALIPAY_PRIVATE_KEY/);
    expect(() => assertProductionConfig(config, { ...env, ...ALIPAY_SECRET_ENV, NOWME_ALIPAY_PUBLIC_KEY: 'not-a-key' }, 'web')).toThrow(/NOWME_ALIPAY_PUBLIC_KEY/);
    const warnings = assertProductionConfig(config, { ...env, ...ALIPAY_SECRET_ENV }, 'web');
    expect(warnings.some((line) => line.includes('NOWME_ALIPAY_ENV=sandbox'))).toBe(true);
    // worker 与页面托管不需要支付宝密钥
    expect(() => assertProductionConfig(config, env, 'worker')).not.toThrow();
  });

  it('应用私钥也可以是 PKCS#1 PEM', async () => {
    const web = (t = createPaymentTestWeb({ secretEnv: { NOWME_ALIPAY_PRIVATE_KEY: APP_PRIVATE_KEY_PKCS1_PEM } }));
    const session = await login(web, 'pem@example.com');
    const orderId = await buy(web, session);
    expect(payLinkOf(await (await orderPage(web, session, orderId)).text())).not.toBeNull();
  });

  it('没有配置支付、或缺少密钥：点数页没有购买入口，下单与通知路由不存在', async () => {
    for (const options of [{}, { env: PAYMENT_ENV }]) {
      const web = (t = createTestWeb(options));
      const session = await login(web, 'none@example.com');
      const html = await (await get(web, '/account/credits', { cookie: session.cookie })).text();
      expect(html).not.toContain('用支付宝买点数');
      expect(html).toContain('用兑换码补充');
      expect((await post(web, session, '/account/credits/orders', { pack: '0' })).status).toBe(404);
      await web.close();
      t = null;
    }
  });
});

describe('下单与跳转', () => {
  it('通知地址：只有公网 https 主站才传', () => {
    expect(notifyUrlOf('https://nowme.example.com')).toBe('https://nowme.example.com/pay/alipay/notify');
    expect(notifyUrlOf('https://124.222.53.43')).toBe('https://124.222.53.43/pay/alipay/notify');
    for (const local of ['http://localhost:3000', 'https://localhost:3000', 'https://127.0.0.1', 'https://192.168.1.2', 'http://nowme.example.com']) expect(notifyUrlOf(local), local).toBeNull();
  });

  it('点数页列出点数包；下单后订单页给出签好名的 page.pay 地址', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'buyer@example.com');
    const credits = await (await get(web, '/account/credits', { cookie: session.cookie })).text();
    expect(credits).toContain('用支付宝买点数');
    expect(credits).toContain('¥5.00 购买');
    expect(credits).toContain('现在连的是支付宝沙箱');

    const orderId = await buy(web, session, 1);
    const order = web.repos.payments.findById(orderId)!;
    expect(order).toMatchObject({ userId: session.userId, credits: 60, amountFen: 500, status: 'pending', tradeNo: null });
    expect(Date.parse(order.expiresAt) - Date.parse(order.createdAt)).toBe(PAYMENT_ORDER_TTL_MS);

    const html = await (await orderPage(web, session, orderId)).text();
    expect(html).toContain('待付款');
    const link = payLinkOf(html)!;
    expect(`${link.origin}${link.pathname}`).toBe('https://openapi-sandbox.dl.alipaydev.com/gateway.do');
    const params = Object.fromEntries(link.searchParams);
    expect(params).toMatchObject({ app_id: APP_ID, method: 'alipay.trade.page.pay', charset: 'utf-8', sign_type: 'RSA2', version: '1.0', return_url: `${web.config.webOrigin}/account/credits/orders/${orderId}` });
    // 本地开发没有公网通知地址：不传 notify_url，靠主动查询
    expect(params.notify_url).toBeUndefined();
    expect(params.timestamp).toBe(beijingTime(web.clock.now()));
    expect(JSON.parse(params.biz_content!)).toEqual({ out_trade_no: orderId, total_amount: '5.00', subject: 'NOWMe 点数 60 点', product_code: 'FAST_INSTANT_TRADE_PAY', time_expire: beijingTime(new Date(order.expiresAt)) });
    expect(rsa2Verify(requestSignContent(params), params.sign!, APP_PUBLIC_KEY)).toBe(true);
    // 还没付：打开订单页会主动查一次，交易不存在 → 仍待付款
    expect(web.alipay.calls.map((call) => call.method)).toEqual(['alipay.trade.query']);
    expect(balanceOf(web, session.userId)).toBe(0);
  });

  it('不存在的点数包被拒；下单按用户限流', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'pack@example.com');
    for (const pack of ['3', '-1', 'x', '']) {
      const response = await post(web, session, '/account/credits/orders', { pack });
      expect(response.headers.get('location')).toBe('/account/credits?buy=bad-pack#buy');
    }
    // 下单（含被拒的 4 次）共 20 次后限流
    for (let i = 0; i < 16; i += 1) await buy(web, session);
    expect((await post(web, session, '/account/credits/orders', { pack: '0' })).headers.get('location')).toBe('/account/credits?buy=limited#buy');
    expect(await (await get(web, '/account/credits?buy=limited', { cookie: session.cookie })).text()).toContain('下单有点频繁');
  });
});

describe('到账', () => {
  it('异步通知：入账一次、记流水与事件；重复通知不重复入账', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'notify@example.com');
    const orderId = await buy(web, session, 1);
    const trade = web.alipay.pay(orderId, 500);
    expect(await sendNotify(web, paidNotify(trade))).toBe('success');
    expect(await sendNotify(web, paidNotify(trade))).toBe('success');
    expect(balanceOf(web, session.userId)).toBe(60);
    expect(web.repos.payments.findById(orderId)).toMatchObject({ status: 'paid', tradeNo: trade.tradeNo });
    expect(web.repos.credits.listEntries(userAccount(session.userId), 10)).toEqual([expect.objectContaining({ delta: 60, reason: 'purchase', refId: orderId })]);
    const events = web.db.prepare("SELECT props_json FROM events WHERE type = 'credits_purchase'").all() as { props_json: string }[];
    expect(events.map((row) => JSON.parse(row.props_json))).toEqual([{ credits: 60, amountFen: 500 }]);

    const html = await (await orderPage(web, session, orderId)).text();
    expect(html).toContain('已到账');
    expect(payLinkOf(html)).toBeNull();
    const credits = await (await get(web, '/account/credits', { cookie: session.cookie })).text();
    expect(credits).toContain('支付宝购买');
    expect(credits).toContain('我的订单');
  });

  it('没收到通知：跳回订单页时主动查询到账；同一订单 5 秒内不重复查', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'return@example.com');
    const orderId = await buy(web, session);
    await orderPage(web, session, orderId);
    web.alipay.pay(orderId, 200);
    await orderPage(web, session, orderId);
    expect(web.alipay.calls).toHaveLength(1);
    expect(balanceOf(web, session.userId)).toBe(0);
    web.clock.advance(6 * SECOND);
    const html = await (await orderPage(web, session, orderId)).text();
    expect(web.alipay.calls).toHaveLength(2);
    expect(balanceOf(web, session.userId)).toBe(20);
    expect(html).toContain('已到账');
    // 已到账的订单不再查询
    web.clock.advance(6 * SECOND);
    await orderPage(web, session, orderId);
    expect(web.alipay.calls).toHaveLength(2);
  });

  it('超时未付关闭；关闭后才到的付款成功通知照常入账', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'late@example.com');
    const orderId = await buy(web, session);
    web.clock.advance(PAYMENT_ORDER_TTL_MS + SECOND);
    const expired = await (await orderPage(web, session, orderId)).text();
    expect(payLinkOf(expired)).toBeNull();
    expect(expired).toContain('已经过了付款时间');
    expect(web.repos.payments.findById(orderId)?.status).toBe('pending');
    web.clock.advance(PAYMENT_CLOSE_GRACE_MS);
    expect(await (await orderPage(web, session, orderId)).text()).toContain('已关闭');
    expect(web.repos.payments.findById(orderId)?.status).toBe('closed');

    expect(await sendNotify(web, paidNotify(web.alipay.pay(orderId, 200)))).toBe('success');
    expect(web.repos.payments.findById(orderId)).toMatchObject({ status: 'paid', closedAt: null });
    expect(balanceOf(web, session.userId)).toBe(20);
  });

  it('网关暂时不可用：订单保持待付款，不入账也不关闭', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'down@example.com');
    const orderId = await buy(web, session);
    web.alipay.down = true;
    web.clock.advance(PAYMENT_ORDER_TTL_MS + PAYMENT_CLOSE_GRACE_MS + SECOND);
    expect((await orderPage(web, session, orderId)).status).toBe(200);
    expect(web.repos.payments.findById(orderId)?.status).toBe('pending');
  });
});

describe('退款', () => {
  async function paidOrder(web: PaymentTestWeb, email: string) {
    const session = await login(web, email);
    const orderId = await buy(web, session, 1);
    await sendNotify(web, paidNotify(web.alipay.pay(orderId, 500)));
    return { session, orderId };
  }

  it('7 天内、点数没用掉：先扣点再退钱，订单变为已退款', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await paidOrder(web, 'refund@example.com');
    expect(await (await orderPage(web, session, orderId)).text()).toContain('先从你的个人余额扣回 60 点');
    const response = await post(web, session, `/account/credits/orders/${orderId}/refund`);
    expect(response.headers.get('location')).toBe(`/account/credits/orders/${orderId}?refund=1`);
    expect(balanceOf(web, session.userId)).toBe(0);
    expect(web.repos.payments.findById(orderId)?.status).toBe('refunded');
    expect(web.alipay.calls.at(-1)).toEqual({ method: 'alipay.trade.refund', biz: { out_trade_no: orderId, refund_amount: '5.00', out_request_no: orderId, refund_reason: 'NOWMe 点数退款' } });
    expect(web.repos.credits.listEntries(userAccount(session.userId), 10).map((entry) => [entry.reason, entry.delta])).toEqual([
      ['purchase_refund', -60],
      ['purchase', 60],
    ]);
    expect(await (await orderPage(web, session, orderId, '?refund=1')).text()).toContain('退款成功');
    // 退款后再收到 TRADE_CLOSED 通知：幂等
    expect(await sendNotify(web, paidNotify(web.alipay.trades.get(orderId)!, 'TRADE_CLOSED'))).toBe('success');
    expect(balanceOf(web, session.userId)).toBe(0);
  });

  it('点数已经用掉一部分、或超过 7 天：不能退', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await paidOrder(web, 'spent@example.com');
    web.repos.credits.post({ account: userAccount(session.userId), delta: -10, reason: 'adjust', at: web.clock.now().toISOString() });
    expect(await (await orderPage(web, session, orderId)).text()).toContain('已经用掉了一部分');
    expect((await post(web, session, `/account/credits/orders/${orderId}/refund`)).headers.get('location')).toContain('error=refund-spent');
    expect(web.repos.payments.findById(orderId)?.status).toBe('paid');

    const other = await paidOrder(web, 'old@example.com');
    web.clock.advance(PAYMENT_REFUND_WINDOW_MS + SECOND);
    expect((await post(web, other.session, `/account/credits/orders/${other.orderId}/refund`)).headers.get('location')).toContain('error=refund-window');
    expect(balanceOf(web, other.session.userId)).toBe(60);
    expect(web.alipay.calls.filter((call) => call.method === 'alipay.trade.refund')).toHaveLength(0);
  });

  it('支付宝拒绝退款：点数还回，订单回到已到账，不能再自己申请', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await paidOrder(web, 'reject@example.com');
    web.alipay.refundMode = 'reject';
    expect((await post(web, session, `/account/credits/orders/${orderId}/refund`)).headers.get('location')).toContain('error=refund-rejected');
    expect(balanceOf(web, session.userId)).toBe(60);
    expect(web.repos.payments.findById(orderId)?.status).toBe('paid');
    expect(web.repos.credits.listEntries(userAccount(session.userId), 10).map((entry) => entry.reason)).toEqual(['purchase_refund_revert', 'purchase_refund', 'purchase']);
    const html = await (await orderPage(web, session, orderId)).text();
    expect(html).toContain('申请过退款但没有成功');
    expect(html).not.toContain(`/account/credits/orders/${orderId}/refund`);
    expect((await post(web, session, `/account/credits/orders/${orderId}/refund`)).headers.get('location')).toContain('error=refund-tried');
  });

  it('结果不确定：保持退款中，之后打开订单页用同一个请求号重试，不重复扣点', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await paidOrder(web, 'unknown@example.com');
    for (const mode of ['network', 'system'] as const) {
      web.alipay.refundMode = mode;
      if (mode === 'network') await post(web, session, `/account/credits/orders/${orderId}/refund`);
      else {
        // 退款请求后 10 秒内不查；之后退款查询查不到这笔退款 → 用同一个请求号重发（这次系统繁忙）
        web.clock.advance(6 * SECOND);
        await orderPage(web, session, orderId);
        expect(web.alipay.calls.filter((call) => call.method === 'alipay.trade.fastpay.refund.query')).toHaveLength(0);
        web.clock.advance(6 * SECOND);
        await orderPage(web, session, orderId);
        expect(web.alipay.calls.filter((call) => call.method === 'alipay.trade.fastpay.refund.query')).toEqual([{ method: 'alipay.trade.fastpay.refund.query', biz: { out_trade_no: orderId, out_request_no: orderId } }]);
      }
      expect(web.repos.payments.findById(orderId)?.status).toBe('refunding');
      expect(balanceOf(web, session.userId)).toBe(0);
    }
    expect(await (await orderPage(web, session, orderId)).text()).toContain('退款处理中');
    web.alipay.refundMode = 'ok';
    web.clock.advance(6 * SECOND);
    expect(await (await orderPage(web, session, orderId)).text()).toContain('已退款');
    expect(balanceOf(web, session.userId)).toBe(0);
    const refunds = web.alipay.calls.filter((call) => call.method === 'alipay.trade.refund');
    expect(refunds.length).toBeGreaterThanOrEqual(2);
    expect(new Set(refunds.map((call) => call.biz.out_request_no))).toEqual(new Set([orderId]));
    expect(web.repos.credits.listEntries(userAccount(session.userId), 10).filter((entry) => entry.reason === 'purchase_refund')).toHaveLength(1);
  });

  it('退款中收到 TRADE_CLOSED 通知：视为退款完成', async () => {
    const web = (t = createPaymentTestWeb());
    const { session, orderId } = await paidOrder(web, 'closed@example.com');
    web.alipay.refundMode = 'network';
    await post(web, session, `/account/credits/orders/${orderId}/refund`);
    expect(web.repos.payments.findById(orderId)?.status).toBe('refunding');
    expect(await sendNotify(web, paidNotify(web.alipay.trades.get(orderId)!, 'TRADE_CLOSED'))).toBe('success');
    expect(web.repos.payments.findById(orderId)?.status).toBe('refunded');
    expect(balanceOf(web, session.userId)).toBe(0);
  });
});

describe('导出', () => {
  it('数据导出包含自己的订单（没有买家信息）', async () => {
    const web = (t = createPaymentTestWeb());
    const session = await login(web, 'export@example.com');
    const orderId = await buy(web, session);
    await sendNotify(web, paidNotify(web.alipay.pay(orderId, 200)));
    const result = await buildAccountExport(web.web.deps, session.userId);
    const data = readZip(result!.zip).get('data.json')!.toString('utf8');
    expect(JSON.parse(data).paymentOrders).toEqual([expect.objectContaining({ id: orderId, credits: 20, amountFen: 200, status: 'paid' })]);
    expect(data).not.toContain('ab***@example.com');
  });
});
