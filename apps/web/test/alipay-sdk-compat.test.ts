/**
 * 自写的支付宝签名 / 验签（src/payments/alipay.ts）与官方 Node.js SDK（alipay-sdk，仅测试依赖）交叉核对，
 * 防止拼接规则与支付宝实际口径不一致（contracts 23）。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAlipayKeys, loadPaymentConfig } from '@nowme/contracts';
import { createAlipayClient, requestSignContent, rsa2Verify } from '../src/payments/alipay.js';
import { ALIPAY_PUBLIC_KEY_BASE64, ALIPAY_SECRET_ENV, APP_ID, APP_PRIVATE_KEY_PKCS1_BASE64, APP_PUBLIC_KEY, notifyParams, notifyParamsV2, PAYMENT_ENV } from './payments-helpers.js';

/** 官方 SDK 在独立进程里运行（它的依赖在 vitest 的 "source" 解析条件下会指向未编译的 TS）。 */
function runSdk(input: { notifies: Record<string, string>[]; page: Record<string, unknown> }): { notify: boolean[]; pageUrl: string } {
  const script = fileURLToPath(new URL('./fixtures/alipay-sdk-check.mjs', import.meta.url));
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const config = { appId: APP_ID, privateKey: APP_PRIVATE_KEY_PKCS1_BASE64, alipayPublicKey: ALIPAY_PUBLIC_KEY_BASE64, gateway: 'https://openapi-sandbox.dl.alipaydev.com/gateway.do' };
  const result = spawnSync(process.execPath, [script], { input: JSON.stringify({ config, ...input }), env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`官方 SDK 进程失败：${result.stderr}`);
  return JSON.parse(result.stdout) as { notify: boolean[]; pageUrl: string };
}

const ours = createAlipayClient({ config: loadPaymentConfig({ ...PAYMENT_ENV, NODE_ENV: 'test' })!, keys: loadAlipayKeys(ALIPAY_SECRET_ENV)!, fetch: (() => { throw new Error('不联网'); }) as unknown as typeof fetch });

describe('与官方 SDK 交叉核对', () => {
  it('异步通知：两边对同一份通知的验签结论一致（含中文、空格、特殊字符、rsaCheckV2 口径）', () => {
    const cases = [
      notifyParams({ out_trade_no: 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa', trade_no: '2026112822001', total_amount: '5.00', subject: 'NOWMe 点数 60 点', body: 'a+b=c&d%20e' }),
      notifyParamsV2({ out_trade_no: 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa', trade_no: '2026112822001', total_amount: '5.00', fund_bill_list: '[{"amount":"5.00","fundChannel":"ALIPAYACCOUNT"}]' }),
    ];
    const all = cases.flatMap((params) => [params, { ...params, total_amount: '0.01' }]);
    const sdkResults = runSdk({ notifies: all, page: { bizContent: {} } }).notify;
    expect(sdkResults).toEqual([true, false, true, false]);
    expect(all.map((params) => ours.verifyNotify(params))).toEqual(sdkResults);
  });

  it('请求签名：官方 SDK 生成的 page.pay 地址，按我们的拼接规则也能验过；我们的地址含同样的公共参数', () => {
    const url = new URL(
      runSdk({
        notifies: [],
        page: {
          bizContent: { out_trade_no: 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa', total_amount: '5.00', subject: 'NOWMe 点数 60 点', product_code: 'FAST_INSTANT_TRADE_PAY' },
          returnUrl: 'https://nowme.example.com/account/credits/orders/pay_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          notifyUrl: 'https://nowme.example.com/pay/alipay/notify',
        },
      }).pageUrl,
    );
    const sdkParams = Object.fromEntries(url.searchParams);
    expect(rsa2Verify(requestSignContent(sdkParams), sdkParams.sign!, APP_PUBLIC_KEY)).toBe(true);

    const mine = new URL(
      ours.pagePayUrl({ outTradeNo: 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaa', amountFen: 500, subject: 'NOWMe 点数 60 点', expiresAt: new Date('2026-11-06T08:15:00Z'), returnUrl: 'https://nowme.example.com/r', notifyUrl: 'https://nowme.example.com/n', now: new Date('2026-11-06T08:00:00Z') }),
    );
    const mineKeys = new Set(mine.searchParams.keys());
    for (const key of ['app_id', 'method', 'format', 'charset', 'sign_type', 'timestamp', 'version', 'notify_url', 'return_url', 'biz_content', 'sign']) expect(mineKeys.has(key), key).toBe(true);
    expect(mine.searchParams.get('timestamp')).toBe('2026-11-06 16:00:00');
  });
});
