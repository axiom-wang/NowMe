/**
 * 支付宝购买点数（contracts 23）测试共用：两对 RSA 密钥（应用、支付宝）、模拟网关、签名的异步通知。
 *
 * 模拟网关会用应用公钥验每一个请求的签名（签错直接抛错，让测试失败），响应用“支付宝私钥”签名，
 * 和真实网关一样只签 `<method>_response` 那段原文。
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { fenToYuan } from '@nowme/contracts';
import { notifySignContent, requestSignContent, rsa2Sign, rsa2Verify } from '../src/payments/alipay.js';
import { createTestWeb, get, postForm, type TestSession, type TestWeb, type TestWebOptions } from './helpers.js';
import { post } from './publish-helpers.js';

export const APP_ID = '2021000000000001';
export const SELLER_ID = '2088000000000001';

function pair() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

const app = pair();
const alipay = pair();
/** 另一把无关的私钥：用它签的通知必须被拒绝。 */
export const FORGER_KEY: KeyObject = pair().privateKey;

const der = (key: KeyObject, type: 'pkcs8' | 'pkcs1' | 'spki') => key.export({ format: 'der', type: type as 'pkcs8' }).toString('base64');

/** 环境变量形式的密钥：应用私钥（默认 PKCS#8 去头尾 base64）与支付宝公钥（SPKI base64）。 */
export const ALIPAY_SECRET_ENV = {
  NOWME_ALIPAY_PRIVATE_KEY: der(app.privateKey, 'pkcs8'),
  NOWME_ALIPAY_PUBLIC_KEY: der(alipay.publicKey, 'spki'),
} as const;
/** 同一把应用私钥的 PKCS#1 PEM 写法。 */
export const APP_PRIVATE_KEY_PKCS1_PEM = app.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
export const APP_PUBLIC_KEY = app.publicKey;

export const PAYMENT_ENV = { NOWME_ALIPAY_APP_ID: APP_ID, NOWME_ALIPAY_SELLER_ID: SELLER_ID, NOWME_CREDIT_PACKS: '20:2,60:5,200:15' } as const;

export interface FakeTrade {
  outTradeNo: string;
  tradeNo: string;
  totalAmount: string;
  status: 'WAIT_BUYER_PAY' | 'TRADE_SUCCESS' | 'TRADE_CLOSED';
  refunded: boolean;
}

export type RefundMode = 'ok' | 'reject' | 'network' | 'system';

export interface FakeAlipay {
  fetch: typeof fetch;
  trades: Map<string, FakeTrade>;
  calls: { method: string; biz: Record<string, unknown> }[];
  refundMode: RefundMode;
  /** 买家在支付宝付了款（不发通知）。 */
  pay(outTradeNo: string, amountFen: number): FakeTrade;
  /** 网关整体不可用（查询也失败）。 */
  down: boolean;
}

let tradeSeq = 0;

export function createFakeAlipay(): FakeAlipay {
  const fake: FakeAlipay = {
    trades: new Map(),
    calls: [],
    refundMode: 'ok',
    down: false,
    pay(outTradeNo, amountFen) {
      tradeSeq += 1;
      const trade: FakeTrade = { outTradeNo, tradeNo: `2026112822001${String(tradeSeq).padStart(12, '0')}`, totalAmount: fenToYuan(amountFen), status: 'TRADE_SUCCESS', refunded: false };
      fake.trades.set(outTradeNo, trade);
      return trade;
    },
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      if (fake.down) throw new TypeError('fetch failed');
      const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      if (!rsa2Verify(requestSignContent(params), params.sign ?? '', app.publicKey)) throw new Error('模拟网关：请求签名不对');
      if (params.app_id !== APP_ID || params.sign_type !== 'RSA2' || params.charset !== 'utf-8') throw new Error('模拟网关：公共参数不对');
      const method = params.method ?? '';
      const biz = JSON.parse(params.biz_content ?? '{}') as Record<string, string>;
      fake.calls.push({ method, biz });
      let body: Record<string, unknown>;
      const trade = fake.trades.get(biz.out_trade_no ?? '');
      if (method === 'alipay.trade.query') {
        body = trade
          ? { code: '10000', msg: 'Success', trade_no: trade.tradeNo, out_trade_no: trade.outTradeNo, trade_status: trade.status, total_amount: trade.totalAmount, buyer_logon_id: 'ab***@example.com' }
          : { code: '40004', msg: 'Business Failed', sub_code: 'ACQ.TRADE_NOT_EXIST', sub_msg: '交易不存在' };
      } else if (method === 'alipay.trade.refund') {
        if (fake.refundMode === 'network') throw new TypeError('fetch failed');
        if (fake.refundMode === 'system') body = { code: '40004', msg: 'Business Failed', sub_code: 'ACQ.SYSTEM_ERROR' };
        else if (fake.refundMode === 'reject' || !trade) body = { code: '40004', msg: 'Business Failed', sub_code: 'ACQ.SELLER_BALANCE_NOT_ENOUGH', sub_msg: '卖家余额不足' };
        else {
          const first = !trade.refunded;
          trade.refunded = true;
          trade.status = 'TRADE_CLOSED';
          body = { code: '10000', msg: 'Success', trade_no: trade.tradeNo, out_trade_no: trade.outTradeNo, fund_change: first ? 'Y' : 'N', refund_fee: trade.totalAmount };
        }
      } else if (method === 'alipay.trade.fastpay.refund.query') {
        if (fake.down) throw new TypeError('fetch failed');
        body = trade?.refunded
          ? { code: '10000', msg: 'Success', out_trade_no: trade.outTradeNo, out_request_no: biz.out_request_no, refund_status: 'REFUND_SUCCESS', refund_amount: trade.totalAmount }
          : { code: '10000', msg: 'Success' };
      } else if (method === 'alipay.trade.close') {
        if (!trade) body = { code: '40004', msg: 'Business Failed', sub_code: 'ACQ.TRADE_NOT_EXIST' };
        else if (trade.status !== 'WAIT_BUYER_PAY') body = { code: '40004', msg: 'Business Failed', sub_code: 'ACQ.TRADE_STATUS_ERROR' };
        else {
          trade.status = 'TRADE_CLOSED';
          body = { code: '10000', msg: 'Success', out_trade_no: trade.outTradeNo, trade_no: trade.tradeNo };
        }
      } else {
        throw new Error(`模拟网关：没有实现 ${method}`);
      }
      const node = JSON.stringify(body);
      const key = `${method.replace(/\./g, '_')}_response`;
      return new Response(`{"${key}":${node},"sign":"${rsa2Sign(node, alipay.privateKey)}"}`, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8' } });
    }) as typeof fetch,
  };
  return fake;
}

export interface PaymentTestWeb extends TestWeb {
  alipay: FakeAlipay;
  logs: string[];
}

export function createPaymentTestWeb(options: TestWebOptions & { env?: Record<string, string> } = {}): PaymentTestWeb {
  const fake = createFakeAlipay();
  const logs: string[] = [];
  const t = createTestWeb({
    ...options,
    env: { ...PAYMENT_ENV, ...options.env },
    secretEnv: { ...ALIPAY_SECRET_ENV, ...options.secretEnv },
    alipayFetch: fake.fetch,
    log: (message) => logs.push(message),
  });
  return { ...t, alipay: fake, logs };
}

/** 异步通知的参数（默认是这张订单的付款成功），用支付宝私钥签名；`signWith` 可换成伪造的私钥。 */
export function notifyParams(fields: Record<string, string>, options: { signWith?: KeyObject } = {}): Record<string, string> {
  const params: Record<string, string> = {
    notify_time: '2026-11-06 16:05:00',
    notify_type: 'trade_status_sync',
    notify_id: `ntf${Math.random().toString(36).slice(2)}`,
    app_id: APP_ID,
    auth_app_id: APP_ID,
    charset: 'utf-8',
    version: '1.0',
    seller_id: SELLER_ID,
    trade_status: 'TRADE_SUCCESS',
    buyer_logon_id: 'ab***@example.com',
    ...fields,
  };
  return { ...params, sign_type: 'RSA2', sign: rsa2Sign(notifySignContent(params), options.signWith ?? alipay.privateKey) };
}

/** 支付宝服务器发来的异步通知：没有 cookie、没有 Origin。 */
export async function sendNotify(t: TestWeb, params: Record<string, string>): Promise<string> {
  const response = await postForm(t, '/pay/alipay/notify', params, { origin: null });
  if (response.status !== 200) throw new Error(`通知 ${response.status}`);
  return response.text();
}

/** 这笔交易的通知（订单与金额都对），默认付款成功。 */
export function paidNotify(trade: FakeTrade, status: 'TRADE_SUCCESS' | 'TRADE_FINISHED' | 'TRADE_CLOSED' = 'TRADE_SUCCESS'): Record<string, string> {
  return notifyParams({ out_trade_no: trade.outTradeNo, trade_no: trade.tradeNo, total_amount: trade.totalAmount, receipt_amount: trade.totalAmount, trade_status: status });
}

/** 下单（第 index 种点数包），返回订单 ID。 */
export async function buy(t: TestWeb, session: TestSession, index = 0): Promise<string> {
  const response = await post(t, session, '/account/credits/orders', { pack: String(index) });
  const location = response.headers.get('location') ?? '';
  const match = /^\/account\/credits\/orders\/(pay_[a-z2-7]{26})$/.exec(location);
  if (response.status !== 303 || !match) throw new Error(`下单失败：${response.status} ${location}`);
  return match[1]!;
}

export async function orderPage(t: TestWeb, session: TestSession, orderId: string, query = ''): Promise<Response> {
  return get(t, `/account/credits/orders/${orderId}${query}`, { cookie: session.cookie });
}

/** 订单页里“去支付宝付款”链接（HTML 实体还原后）。 */
export function payLinkOf(html: string): URL | null {
  const match = /<a class="btn btn--primary" href="([^"]+)"[^>]*>去支付宝付款<\/a>/.exec(html);
  return match ? new URL(match[1]!.replace(/&amp;/g, '&')) : null;
}

/** 官方 SDK 交叉核对用：应用私钥（PKCS#1，去头尾的 base64）与支付宝公钥（SPKI base64）。 */
export const APP_PRIVATE_KEY_PKCS1_BASE64 = APP_PRIVATE_KEY_PKCS1_PEM.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
export const ALIPAY_PUBLIC_KEY_BASE64 = ALIPAY_SECRET_ENV.NOWME_ALIPAY_PUBLIC_KEY;
/** 用“支付宝私钥”按 rsaCheckV2 口径（含 sign_type）签名的通知。 */
export function notifyParamsV2(fields: Record<string, string>): Record<string, string> {
  const params = { ...notifyParams(fields), sign_type: 'RSA2' };
  delete (params as Record<string, string | undefined>).sign;
  return { ...params, sign: rsa2Sign(notifySignContent(params, { keepSignType: true }), alipay.privateKey) };
}
