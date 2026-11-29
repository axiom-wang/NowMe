/**
 * “点数”页（contracts 12）：自己的余额、价目、兑换码、最近的流水。只给本人看。
 */
import type { FC } from 'hono/jsx';
import type { CreditEntry, CreditReason } from '../db/credits.js';
import { formatDateTime } from '../format.js';
import { CsrfField, Notice } from './forms.js';
import type { Child } from 'hono/jsx';

export type CreditsNotice = { kind: 'redeemed'; credits: number };

export interface CreditsViewProps {
  csrf: string;
  balance: number;
  entries: CreditEntry[];
  prices: { generate: number; edit: number };
  /** 平台 AI 是否可用（不可用时点数暂时用不上，如实说明）。 */
  platformAvailable: boolean;
  /** 这个用户配置了自己的模型 Key（不消耗点数）。 */
  ownModel: boolean;
  wallName(wallId: string): string | null;
  notice: CreditsNotice | null;
  error: string | null;
  /** 输错时回填的兑换码。 */
  code: string;
  /** 支付宝买点数与最近订单（contracts 23）；没有配置支付时为 null。 */
  purchase?: Child;
}

const REASON_TEXT: Record<CreditReason, string> = {
  redeem: '兑换码',
  grant: '平台发放',
  signup: '注册赠送',
  adjust: '平台调整',
  sponsor_out: '充给墙的额度',
  sponsor_in: '组织者充入',
  sponsor_return: '墙关闭，没用完的额度退回',
  job: '用 AI 做页面',
  job_refund: '这次没做成，点数退回',
  account_deleted: '注销账号，余额作废',
  purchase: '支付宝购买',
  purchase_refund: '退款扣回',
  purchase_refund_revert: '退款没成功，点数还回',
};

function describe(entry: CreditEntry, wallName: CreditsViewProps['wallName']): string {
  const text = REASON_TEXT[entry.reason];
  if ((entry.reason === 'sponsor_out' || entry.reason === 'sponsor_return') && entry.refId) {
    const name = wallName(entry.refId);
    return name ? `${text}「${name}」` : text;
  }
  return text;
}

export const CreditsView: FC<CreditsViewProps> = ({ csrf, balance, entries, prices, platformAvailable, ownModel, wallName, notice, error, code, purchase }) => (
  <div class="container container--form stack credits">
    <h1 class="display form-title">点数</h1>
    {notice ? <Notice tone="success">兑换成功，{notice.credits} 点已到账。</Notice> : null}

    <section class="card credits-balance" aria-labelledby="balance-heading">
      <h2 id="balance-heading" class="visually-hidden">
        我的余额
      </h2>
      <p class="credits-balance__number">
        <strong>{balance}</strong>
        <span>点</span>
      </p>
      <p class="muted">
        用 NOWMe 的 AI 做页面会扣点数：生成一版 {prices.generate} 点，修改一次 {prices.edit} 点。采访和“和 TA 聊什么”不收点数；这次没做出新页面的话，点数会退回来。
      </p>
      {ownModel ? <Notice tone="info">你在 AI 设置里填了自己的模型 Key，做页面时用它，不扣点数。</Notice> : null}
      {!platformAvailable && !ownModel ? <Notice tone="warning">NOWMe 的 AI 暂时没有开放，点数现在用不上。想马上做页面的话，可以先在 AI 设置里填你自己的模型 Key。</Notice> : null}
    </section>

    {purchase ?? null}

    <section class="card stack" aria-labelledby="redeem-heading">
      <h2 id="redeem-heading">用兑换码补充</h2>
      {error ? <Notice tone="error" id="redeem-error">{error}</Notice> : null}
      <form method="post" action="/account/credits/redeem" class="stack">
        <CsrfField token={csrf} />
        <label class="field" for="redeem-code">
          兑换码
          <input id="redeem-code" type="text" name="code" value={code} required maxlength={40} autocomplete="off" autocapitalize="characters" spellcheck={false} placeholder="NM-XXXX-XXXX-XXXX-XXXX" class="credits-code" aria-invalid={error ? 'true' : undefined} aria-describedby={error ? 'redeem-error' : undefined} />
        </label>
        <button type="submit" class="btn btn--primary">
          兑换
        </button>
      </form>
      <p class="muted">
        还有两种不花自己点数的办法：请组织者给这面墙充额度（成员做页面时先用墙的），或者在 <a href="/account/ai">AI 设置</a> 里填你自己的模型 Key。
      </p>
    </section>

    <section class="card" aria-labelledby="history-heading">
      <h2 id="history-heading">最近的记录</h2>
      {entries.length === 0 ? (
        <p class="muted">还没有记录。兑换点数、用 AI 做页面、没做成时退回的点数，都会记在这里。有兑换码的话，在上面兑换就行。</p>
      ) : (
        <ol class="credits-history">
          {entries.map((entry) => (
            <li class="credits-history__row">
              <span class="credits-history__what">
                {describe(entry, wallName)}
                <span class="muted credits-history__when">{formatDateTime(entry.createdAt)}</span>
              </span>
              <span class={`credits-history__delta${entry.delta > 0 ? ' credits-history__delta--in' : ''}`}>
                {entry.delta > 0 ? `+${entry.delta}` : entry.delta}
              </span>
              <span class="muted credits-history__after">余 {entry.balanceAfter}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
    <p>
      <a class="link-block" href="/">返回我的墙</a>
    </p>
  </div>
);
