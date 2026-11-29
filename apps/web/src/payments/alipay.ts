/**
 * 支付宝开放平台网关（contracts 23）：RSA2 签名、验签、`alipay.trade.page.pay` 跳转地址、交易查询与退款。
 * 不依赖支付宝 SDK，只用 node:crypto 与 fetch。
 *
 * - 请求签名：除 `sign` 外、值不为空的参数按键名排序，拼成 `k=v&k=v`（值不编码），SHA256withRSA，应用私钥，base64。
 * - 异步通知验签：去掉 `sign`、`sign_type`，其余参数按键名排序拼成 `k=v&k=v`，用支付宝公钥验。
 * - 网关响应验签：签名覆盖的是响应 JSON 里 `<method>_response` 那个对象的原文（不是重新序列化的结果）。
 *
 * 密钥只在这里使用，不出现在返回值、错误信息与日志里。
 */
import { createSign, createVerify, type KeyObject } from 'node:crypto';
import { fenToYuan, type AlipayKeys, type PaymentConfig } from '@nowme/contracts';

const GATEWAY_TIMEOUT_MS = 10_000;

/** 网关调用的结果：ok 已验签的成功响应；rejected 已验签的明确业务失败；unknown 结果不确定（网络、超时、验签失败、系统繁忙）。 */
export type GatewayResult<T> = { kind: 'ok'; data: T } | { kind: 'rejected'; subCode: string } | { kind: 'unknown'; reason: string };

export type TradeStatus = 'WAIT_BUYER_PAY' | 'TRADE_CLOSED' | 'TRADE_SUCCESS' | 'TRADE_FINISHED';

export interface TradeQueryData {
  tradeStatus: TradeStatus | null;
  tradeNo: string | null;
  totalAmount: string | null;
}

export interface RefundData {
  fundChange: boolean;
  /** 这笔交易累计已退款金额（元，原样）。 */
  refundFee: string | null;
}

export interface RefundQueryData {
  /** 只有 `REFUND_SUCCESS` 表示退款成功；没有这笔退款时为 null。 */
  refundStatus: string | null;
  refundAmount: string | null;
}

export interface AlipayClient {
  readonly appId: string;
  readonly sellerId: string | null;
  /** `alipay.trade.page.pay` 的 GET 跳转地址（已签名）。 */
  pagePayUrl(input: { outTradeNo: string; amountFen: number; subject: string; expiresAt: Date; returnUrl: string; notifyUrl: string | null; now: Date }): string;
  /** 异步通知验签（只验签，不检查订单与金额）。 */
  verifyNotify(params: Readonly<Record<string, string>>): boolean;
  query(outTradeNo: string, now: Date): Promise<GatewayResult<TradeQueryData>>;
  refund(input: { outTradeNo: string; amountFen: number; outRequestNo: string; reason: string; now: Date }): Promise<GatewayResult<RefundData>>;
  /** `alipay.trade.fastpay.refund.query`：用同一个 out_request_no 确认退款结果。 */
  refundQuery(input: { outTradeNo: string; outRequestNo: string; now: Date }): Promise<GatewayResult<RefundQueryData>>;
  /** `alipay.trade.close`：关闭未付款的交易（只由运营明确发起，contracts 23.7）。 */
  close(outTradeNo: string, now: Date): Promise<GatewayResult<{ closed: true }>>;
}

export interface AlipayClientOptions {
  config: PaymentConfig;
  keys: AlipayKeys;
  /** 测试注入模拟网关。 */
  fetch?: typeof fetch;
}

/** 北京时间 `yyyy-MM-dd HH:mm:ss`（支付宝的 timestamp 与 time_expire 格式）。 */
export function beijingTime(date: Date): string {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

/** 请求签名的原文：除 sign 外、值不为空的参数，按键名排序。 */
export function requestSignContent(params: Readonly<Record<string, string>>): string {
  return Object.keys(params)
    .filter((key) => key !== 'sign' && params[key] !== undefined && params[key] !== '')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
}

/** 异步通知验签的原文：去掉 sign 与 sign_type，其余全部参数按键名排序。 */
export function notifySignContent(params: Readonly<Record<string, string>>, options: { keepSignType?: boolean } = {}): string {
  return Object.keys(params)
    .filter((key) => key !== 'sign' && (options.keepSignType || key !== 'sign_type'))
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
}

export function rsa2Sign(content: string, privateKey: KeyObject): string {
  return createSign('RSA-SHA256').update(content, 'utf8').sign(privateKey, 'base64');
}

export function rsa2Verify(content: string, signature: string, publicKey: KeyObject): boolean {
  if (!/^[A-Za-z0-9+/=\s]{16,1024}$/.test(signature)) return false;
  try {
    return createVerify('RSA-SHA256').update(content, 'utf8').verify(publicKey, signature.replace(/\s+/g, ''), 'base64');
  } catch {
    return false;
  }
}

/**
 * 从网关响应原文里取出某个键对应的 JSON 对象原文（签名覆盖的就是这段原文）。找不到或格式不对时返回 null。
 */
export function extractSignedNode(text: string, key: string): string | null {
  const marker = `"${key}"`;
  const at = text.indexOf(marker);
  if (at < 0) return null;
  let i = at + marker.length;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  if (text[i] !== ':') return null;
  i += 1;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  if (text[i] !== '{') return null;
  const start = i;
  let depth = 0;
  let inString = false;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

const TRADE_STATUSES: ReadonlySet<string> = new Set(['WAIT_BUYER_PAY', 'TRADE_CLOSED', 'TRADE_SUCCESS', 'TRADE_FINISHED']);

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function createAlipayClient(options: AlipayClientOptions): AlipayClient {
  const { config, keys } = options;
  const transport = options.fetch ?? fetch;

  const commonParams = (method: string, now: Date): Record<string, string> => ({
    app_id: config.appId,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: beijingTime(now),
    version: '1.0',
  });

  const signed = (params: Record<string, string>): Record<string, string> => ({ ...params, sign: rsa2Sign(requestSignContent(params), keys.privateKey) });

  /** 调网关；只有验签通过的响应才会是 ok / rejected。 */
  async function call(method: string, biz: Record<string, unknown>, now: Date): Promise<GatewayResult<Record<string, unknown>>> {
    const params = signed({ ...commonParams(method, now), biz_content: JSON.stringify(biz) });
    let text: string;
    try {
      const response = await transport(`${config.gateway}?charset=utf-8`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
        body: new URLSearchParams(params).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
      if (!response.ok) return { kind: 'unknown', reason: `http-${response.status}` };
      text = await response.text();
    } catch {
      return { kind: 'unknown', reason: 'network' };
    }
    const responseKey = `${method.replace(/\./g, '_')}_response`;
    const node = extractSignedNode(text, responseKey);
    let parsed: { sign?: unknown; [key: string]: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return { kind: 'unknown', reason: 'bad-json' };
    }
    const body = parsed[responseKey];
    if (!node || typeof body !== 'object' || body === null) return { kind: 'unknown', reason: 'no-response-node' };
    const signature = typeof parsed.sign === 'string' ? parsed.sign : '';
    if (!signature || !rsa2Verify(node, signature, keys.alipayPublicKey)) return { kind: 'unknown', reason: 'bad-signature' };
    const data = body as Record<string, unknown>;
    const code = str(data.code);
    if (code === '10000') return { kind: 'ok', data };
    const subCode = str(data.sub_code) ?? `code-${code ?? 'none'}`;
    // 40004 是明确的业务失败；系统繁忙、服务不可用（20000）等结果不确定
    if (code === '40004' && subCode !== 'ACQ.SYSTEM_ERROR') return { kind: 'rejected', subCode };
    return { kind: 'unknown', reason: subCode };
  }

  return {
    appId: config.appId,
    sellerId: config.sellerId,
    pagePayUrl(input) {
      const biz = {
        out_trade_no: input.outTradeNo,
        total_amount: fenToYuan(input.amountFen),
        subject: input.subject,
        product_code: 'FAST_INSTANT_TRADE_PAY',
        time_expire: beijingTime(input.expiresAt),
      };
      // 没有公网 https 通知地址时（本地开发）不传 notify_url：结果由主动查询确认
      const params = signed({
        ...commonParams('alipay.trade.page.pay', input.now),
        return_url: input.returnUrl,
        ...(input.notifyUrl ? { notify_url: input.notifyUrl } : {}),
        biz_content: JSON.stringify(biz),
      });
      return `${config.gateway}?${new URLSearchParams(params).toString()}`;
    },
    verifyNotify(params) {
      const signature = params.sign;
      if (!signature || (params.sign_type !== undefined && params.sign_type !== 'RSA2')) return false;
      // 与官方 SDK 的 checkNotifySign 相同：先按 rsaCheckV1（不含 sign_type）验，不通过再按 rsaCheckV2（含 sign_type）验
      if (rsa2Verify(notifySignContent(params), signature, keys.alipayPublicKey)) return true;
      return params.sign_type === 'RSA2' && rsa2Verify(notifySignContent(params, { keepSignType: true }), signature, keys.alipayPublicKey);
    },
    async query(outTradeNo, now) {
      const result = await call('alipay.trade.query', { out_trade_no: outTradeNo }, now);
      if (result.kind !== 'ok') return result;
      const status = str(result.data.trade_status);
      return {
        kind: 'ok',
        data: {
          tradeStatus: status && TRADE_STATUSES.has(status) ? (status as TradeStatus) : null,
          tradeNo: str(result.data.trade_no),
          totalAmount: str(result.data.total_amount),
        },
      };
    },
    async refund(input) {
      const result = await call(
        'alipay.trade.refund',
        { out_trade_no: input.outTradeNo, refund_amount: fenToYuan(input.amountFen), out_request_no: input.outRequestNo, refund_reason: input.reason },
        input.now,
      );
      if (result.kind !== 'ok') return result;
      return { kind: 'ok', data: { fundChange: result.data.fund_change === 'Y', refundFee: str(result.data.refund_fee) } };
    },
    async refundQuery(input) {
      const result = await call('alipay.trade.fastpay.refund.query', { out_trade_no: input.outTradeNo, out_request_no: input.outRequestNo }, input.now);
      if (result.kind !== 'ok') return result;
      return { kind: 'ok', data: { refundStatus: str(result.data.refund_status), refundAmount: str(result.data.refund_amount) } };
    },
    async close(outTradeNo, now) {
      const result = await call('alipay.trade.close', { out_trade_no: outTradeNo }, now);
      return result.kind === 'ok' ? { kind: 'ok', data: { closed: true } } : result;
    },
  };
}
