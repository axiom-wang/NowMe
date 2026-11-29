// 在独立的 Node 进程里跑官方 alipay-sdk（不带 vitest 的 "source" 解析条件），从 stdin 读输入，向 stdout 写结论。
import { AlipaySdk } from 'alipay-sdk';

const input = JSON.parse(await new Promise((resolve) => {
  let data = '';
  process.stdin.on('data', (chunk) => (data += chunk));
  process.stdin.on('end', () => resolve(data));
}));
const sdk = new AlipaySdk({ ...input.config, keyType: 'PKCS1', signType: 'RSA2' });
const notify = input.notifies.map((params) => sdk.checkNotifySign({ ...params }, true));
const pageUrl = sdk.pageExec('alipay.trade.page.pay', 'GET', input.page);
process.stdout.write(JSON.stringify({ notify, pageUrl }));
