import { DateTime } from "luxon";
import { z } from "zod";
import { UNTRUSTED, block, defineTool, failure, num } from "../define.js";
import { esc, requestJson } from "../http-json.js";

const FIAT = /^[a-z]{3}$/;

export const cryptoPriceTool = defineTool({
  name: "get_crypto_price",
  title: "Crypto price",
  category: "money",
  hint: "current price, 24-hour change and market cap of a cryptocurrency",
  description: "Current cryptocurrency price with 24-hour change and market cap (CoinGecko). Not for shares, funds or national currencies: use web_search or convert_currency for those.",
  input: {
    coins: z.array(z.string().trim().min(1).max(50)).min(1).max(5).describe('Names or symbols: ["bitcoin", "ETH"].'),
    currency: z.string().trim().toLowerCase().regex(FIAT, "a 3-letter currency code").optional().describe("Default usd."),
  },
  approval: "network",
  service: "CoinGecko",
  cacheTtlMs: 60_000,
  label: (r) => [r.coins].flat().join(", "),
  run: async ({ coins, currency = "usd" }, ctx) => {
    type Coin = { id: string; name: string; symbol: string; market_cap_rank: number | null };
    const picked = await Promise.all(
      [...new Set(coins)].map(async (c) => {
        const r = await requestJson<{ coins?: Coin[] }>(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(c)}`, { signal: ctx.signal });
        const t = c.toLowerCase();
        const list = (r.coins ?? []).filter((x) => /^[a-z0-9._-]+$/i.test(x.id));
        const exact = list.filter((x) => [x.id, x.name, x.symbol].some((v) => v.toLowerCase() === t));
        // Many tokens copy a well-known symbol: the largest one is what people mean.
        const best = (exact.length ? exact : list).sort((a, b) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9))[0];
        return { asked: c, coin: best };
      }),
    );
    const known = picked.filter((p): p is { asked: string; coin: Coin } => !!p.coin);
    if (!known.length) return failure("get_crypto_price", `no cryptocurrency called ${coins.join(", ")}`);
    const q = new URLSearchParams({ ids: known.map((k) => k.coin.id).join(","), vs_currencies: currency, include_24hr_change: "true", include_market_cap: "true", include_last_updated_at: "true" });
    const r = await requestJson<Record<string, Record<string, number | null>>>(`https://api.coingecko.com/api/v3/simple/price?${q}`, { signal: ctx.signal });
    const lines = known.map(({ coin }) => {
      const p = r[coin.id];
      const price = p?.[currency];
      if (typeof price !== "number") return `${esc(coin.name)}: no price in ${currency.toUpperCase()}`;
      const change = p![`${currency}_24h_change`];
      const cap = p![`${currency}_market_cap`];
      const at = p!.last_updated_at;
      return `${esc(coin.name)} (${esc(coin.symbol.toUpperCase())}${coin.market_cap_rank ? `, rank ${coin.market_cap_rank}` : ""}): ${price >= 1 ? num(price) : String(Number(price.toPrecision(6)))} ${currency.toUpperCase()}${typeof change === "number" ? `, ${change >= 0 ? "+" : ""}${change.toFixed(2)}% in 24 h` : ""}${cap ? `, market cap ${num(cap, 0)}` : ""}${at ? `, at ${DateTime.fromSeconds(at, { zone: "utc" }).toFormat("d MMM yyyy HH:mm 'UTC'")}` : ""}`;
    });
    const missing = picked.filter((p) => !p.coin).map((p) => p.asked);
    return { content: block("crypto_prices", { source: "CoinGecko", note: UNTRUSTED }, [...lines, missing.length > 0 && `not found: ${esc(missing.join(", "))}`]) };
  },
});

const money = z.number().finite().min(0).max(1e13);
const cents = (n: number) => num(Math.round((n + Number.EPSILON) * 100) / 100);

export const financeTool = defineTool({
  name: "finance_calculator",
  title: "Finance calculator",
  category: "money",
  hint: "loan payments (EMI), growth of savings with regular deposits, or the deposit needed to reach a goal",
  description:
    "Exact loan and savings maths. kind=loan: monthly payment (EMI), total interest, optionally the effect of extra_monthly. kind=growth: value of principal plus monthly deposits after some years. kind=goal: monthly deposit needed to reach target. " +
    "Interest compounds monthly unless compounding says otherwise; deposits are made at the end of each month. Currency-neutral. Before tax and fees: say so.",
  input: {
    kind: z.enum(["loan", "growth", "goal"]),
    principal: money.optional().describe("Loan amount, or starting balance (default 0)."),
    annual_rate: z.number().min(0).max(200).describe("Yearly interest in percent: 8.5 means 8.5%."),
    years: z.number().positive().max(100).describe("Fractions are fine: 1.5 is 18 months."),
    monthly_deposit: money.optional().describe("growth only."),
    target: money.optional().describe("goal only."),
    extra_monthly: money.optional().describe("loan only: paid on top of the monthly payment."),
    compounding: z.enum(["monthly", "quarterly", "half_yearly", "yearly"]).optional().describe("growth and goal only. Default monthly."),
  },
  check: (i) => {
    if (Math.round(i.years * 12) < 1) return "years: shorter than one month";
    if (i.kind === "loan" && !i.principal) return "principal is required for a loan";
    if (i.kind === "goal" && !i.target) return "target is required for a goal";
    if (i.kind === "growth" && !i.principal && !i.monthly_deposit) return "give principal, monthly_deposit or both";
    if (i.kind === "loan" && i.compounding && i.compounding !== "monthly") return "loans are worked out with monthly interest only";
    return undefined;
  },
  label: (r) => `${r.kind ?? ""}: ${r.principal ?? r.target ?? r.monthly_deposit ?? ""} at ${r.annual_rate ?? "?"}% for ${r.years ?? "?"} years`,
  run: async (i) => {
    const n = Math.round(i.years * 12);
    const P = i.principal ?? 0;
    const head = { kind: i.kind, months: n, annual_rate: `${i.annual_rate}%`, note: "before tax and fees" };
    if (i.kind === "loan") {
      const r = i.annual_rate / 1200;
      const pay = r === 0 ? P / n : (P * r) / (1 - (1 + r) ** -n);
      const lines = [`monthly payment: ${cents(pay)}`, `total paid: ${cents(pay * n)}`, `total interest: ${cents(pay * n - P)}`];
      if (i.extra_monthly) {
        let left = P;
        let interest = 0;
        let months = 0;
        while (left > 0.005 && months < n) {
          const due = left * r;
          interest += due;
          left = left + due - Math.min(left + due, pay + i.extra_monthly);
          months++;
        }
        lines.push(`with ${cents(i.extra_monthly)} extra a month: paid off in ${months} months (${n - months} sooner), total interest ${cents(interest)} (${cents(pay * n - P - interest)} less)`);
      }
      return { content: block("finance", head, lines) };
    }
    const perYear = { monthly: 12, quarterly: 4, half_yearly: 2, yearly: 1 }[i.compounding ?? "monthly"];
    const r = (1 + i.annual_rate / 100 / perYear) ** (perYear / 12) - 1; // the same growth, per month
    const grow = (1 + r) ** n;
    const annuity = r === 0 ? n : (grow - 1) / r; // value at the end of depositing 1 every month
    if (i.kind === "growth") {
      const D = i.monthly_deposit ?? 0;
      const end = P * grow + D * annuity;
      return { content: block("finance", { ...head, compounding: i.compounding ?? "monthly" }, [`final value: ${cents(end)}`, `paid in: ${cents(P + D * n)}`, `growth: ${cents(end - P - D * n)}`]) };
    }
    const need = (i.target! - P * grow) / annuity;
    return {
      content: block("finance", { ...head, compounding: i.compounding ?? "monthly", target: num(i.target!) }, need <= 0
        ? [`no deposits needed: the starting balance alone grows to ${cents(P * grow)}`]
        : [`monthly deposit needed: ${cents(need)}`, `total deposits: ${cents(need * n)}`, P > 0 && `the starting balance grows to ${cents(P * grow)}`]),
    };
  },
});
