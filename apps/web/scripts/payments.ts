/**
 * 支付宝订单运营脚本（contracts 23.7）：`pnpm --filter @nowme/web payments <命令>`
 *
 *   list [--status pending|paid|refunding|refunded|closed] [--limit 50]
 *       最近的订单（订单号、点数、金额、状态、时间；本来就不存买家信息）。
 *   show --order pay_…
 *       一张订单的详情。
 *   sync
 *       对待付款与退款中的订单逐个和支付宝对账：查交易状态；退款中的先查退款，查不到再用同一个请求号重发。
 *   close --order pay_…
 *       明确关闭一张还没付款的订单（同时调用 alipay.trade.close；支付宝侧没有这笔交易时只关本地）。
 *
 * 直接读写 `NOWME_DATA_DIR` 下的数据库（WAL，可以在主站运行时执行）；支付宝密钥与主站一样从环境变量读。
 */
import { dataPaths, fenToYuan, loadAlipayKeys, loadConfig, loadRepoDotEnv } from '@nowme/contracts';
import { createRepos, openDatabase } from '../src/db/index.js';
import type { PaymentOrder, PaymentStatus } from '../src/db/payments.js';
import { createAlipayClient } from '../src/payments/alipay.js';
import { syncOrder, type PaymentDeps } from '../src/services/payments.js';

const STATUSES: readonly PaymentStatus[] = ['pending', 'paid', 'refunding', 'refunded', 'closed'];

function fail(message: string): never {
  console.error(`[payments] ${message}`);
  process.exit(1);
}

function options(args: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!name?.startsWith('--') || value === undefined) fail(`参数格式不对：${name ?? ''}`);
    result[name.slice(2)] = value;
  }
  return result;
}

function line(order: PaymentOrder): string {
  return [order.id, `${order.credits}点`, `¥${fenToYuan(order.amountFen)}`, order.status, order.createdAt, order.paidAt ?? '-', order.refundedAt ?? '-', order.userId].join('\t');
}

loadRepoDotEnv();
const config = loadConfig();
const [command, ...rest] = process.argv.slice(2);
const args = options(rest);
const db = openDatabase(dataPaths(config.dataDir).db);
const repos = createRepos(db);

function paymentDeps(): PaymentDeps {
  if (!config.payments) fail('没有配置 NOWME_ALIPAY_APP_ID（或 NOWME_ALIPAY_SANDBOX_CONFIG）');
  const keys = loadAlipayKeys(process.env);
  if (!keys) fail('缺少 NOWME_ALIPAY_PRIVATE_KEY 或 NOWME_ALIPAY_PUBLIC_KEY');
  return {
    db,
    repos,
    now: () => new Date(),
    config: { ...config, ticketSecret: '' },
    log: (message) => console.error(message),
    alipay: createAlipayClient({ config: config.payments, keys }),
  };
}

try {
  switch (command) {
    case 'list': {
      const status = args.status as PaymentStatus | undefined;
      if (status && !STATUSES.includes(status)) fail(`--status 只能是 ${STATUSES.join(' / ')}`);
      const limit = /^\d{1,4}$/.test(args.limit ?? '') ? Number(args.limit) : 50;
      console.log(['订单号', '点数', '金额', '状态', '下单', '到账', '退款', '用户'].join('\t'));
      for (const order of repos.payments.listRecent(limit, status)) console.log(line(order));
      break;
    }
    case 'show': {
      const order = repos.payments.findById(args.order ?? '');
      if (!order) fail('没有这张订单');
      console.log(JSON.stringify({ ...order, amount: fenToYuan(order.amountFen) }, null, 2));
      break;
    }
    case 'close': {
      const deps = paymentDeps();
      const order = repos.payments.findById(args.order ?? '');
      if (!order) fail('没有这张订单');
      if (order.status !== 'pending') fail(`这张订单是 ${order.status}，只有待付款的订单能关闭`);
      const result = await deps.alipay.close(order.id, new Date());
      if (result.kind === 'ok' || (result.kind === 'rejected' && result.subCode === 'ACQ.TRADE_NOT_EXIST')) {
        repos.payments.markClosed(order.id, new Date().toISOString());
        console.log(`${order.id}\t已关闭`);
      } else fail(`支付宝没有关闭这笔交易（${result.kind === 'rejected' ? result.subCode : result.reason}），可以先 sync 看看是否已经付款`);
      break;
    }
    case 'sync': {
      const deps = paymentDeps();
      const open = repos.payments.listOpen();
      for (const order of open) {
        const after = await syncOrder(deps, order, { force: true });
        console.log(`${order.id}\t${order.status} → ${after.status}`);
      }
      console.error(`[payments] 已对账 ${open.length} 张订单`);
      break;
    }
    default:
      fail('用法：payments list [--status 状态] [--limit N] | show --order pay_… | sync | close --order pay_…');
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  db.close();
}
