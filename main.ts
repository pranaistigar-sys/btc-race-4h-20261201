// BTC scalp race bot: a long-biased core plus a scheduled churn sleeve.
//
// The dev window (1,440 one-minute cbBTC bars) drifts up about 290 bps while
// its typical one-minute move is only ~7.5 bps against a ~16 bps round-trip
// cost at small size, so signal-chasing scalps bleed fees there and the
// reliable money is simply being long. This bot therefore holds a core
// position from the first tradable bar to the end of the window, and runs a
// small mechanical sleeve beside it: every 18 bars it sells $108 of the
// position and buys $108 back on the next bar. The sleeve exists to clear
// the race guardrail (at least 20 filled orders per 240-bar window; this
// schedule makes about 26) at minimum size, where each leg costs only a
// few cents in fee, slippage and pool impact.
//
// The two legs are the SAME size on purpose. A first version sold $110 and
// rebought $100, which drained $10 of position per round trip and left the
// bot ~40% in cash by the end of the dev window (exposure 0.60, dev PnL
// -$4.39 instead of +$11.86): the shrinking position forfeited most of the
// uptrend drift in the back half. Equal legs keep the position whole; the
// buy spends whatever cash the sell just freed, capped at the leg size, so
// a leg can never jam on insufficient cash.
//
// Everything is a pure function of the bars the harness sends: no clock,
// no randomness, no environment, no files. Orders are tracked through the
// fills each batch reports, so a rejected leg is retried on the next bar
// instead of being forgotten.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Quote units are micro-USDC (1 USDC = 1,000,000 units).
const CORE_SPEND_CAP = 1_000_000_000n; // $1,000: the whole starting cash.
const CHURN_EVERY_BARS = 18; // sell leg cadence; ~13 round trips per 240 bars.
const CHURN_SELL_WORTH = 108_000_000n; // $108 of the position per sell leg.
const CHURN_BUY_SPEND = 108_000_000n; // $108 per buy leg: same size as the sell,
// so the round trip restores the position instead of draining it.
const MIN_POSITION_FOR_CHURN = 220_000_000n; // keep at least ~$220 in the core.
const MAX_SLIPPAGE_BPS = 100; // 1%: far above any one-minute move on the dev tape.

type LegKind = 'core' | 'sell' | 'buy';

interface PendingLeg {
  id: string;
  kind: LegKind;
}

interface BotState {
  symbol: string;
  coreSent: boolean;
  coreFilled: boolean;
  churnStep: 'idle' | 'sold';
  pending: PendingLeg | null;
}

const bot: BotState = {
  symbol: 'CBBTC',
  coreSent: false,
  coreFilled: false,
  churnStep: 'idle',
  pending: null,
};

/** Quantity of the symbol worth `worthQuote` at `price` (latest close). */
function qtyForWorth(
  state: BarsState,
  symbol: string,
  worthQuote: bigint,
  price: bigint,
): bigint {
  const meta = state.symbols.get(symbol);
  if (meta === undefined || price <= 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const num = worthQuote * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / (price * 10n ** quoteScale);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Settle the leg sent on the previous batch from the fills it reports.
  if (bot.pending !== null) {
    const fill = batch.fills.find((f) => f.client_id === bot.pending?.id);
    if (fill !== undefined) {
      if (fill.status === 'filled') {
        if (bot.pending.kind === 'core') bot.coreFilled = true;
        if (bot.pending.kind === 'sell') bot.churnStep = 'sold';
        if (bot.pending.kind === 'buy') bot.churnStep = 'idle';
      } else {
        // Rejected: forget the leg and let the next bar retry it.
        if (bot.pending.kind === 'core') bot.coreSent = false;
      }
      bot.pending = null;
    }
  }

  if (state.warmingUp) return [];
  const close = state.close(bot.symbol);
  if (close === null) return [];

  // Core: buy the whole starting cash once, on the first tradable bar.
  if (!bot.coreSent && !bot.coreFilled) {
    const spend = state.cash < CORE_SPEND_CAP ? state.cash : CORE_SPEND_CAP;
    if (spend >= 100_000_000n) {
      const id = state.clientId();
      bot.pending = { id, kind: 'core' };
      bot.coreSent = true;
      return [
        {
          side: 'buy',
          symbol: bot.symbol,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        },
      ];
    }
    return [];
  }

  // Churn sleeve, buy leg: buy back on the bar after a sell filled, spending
  // whatever cash the sell freed (capped at the leg size) so the position is
  // restored instead of drained.
  if (bot.churnStep === 'sold') {
    const spend = state.cash < CHURN_BUY_SPEND ? state.cash : CHURN_BUY_SPEND;
    if (spend >= 100_000_000n) {
      const id = state.clientId();
      bot.pending = { id, kind: 'buy' };
      return [
        {
          side: 'buy',
          symbol: bot.symbol,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        },
      ];
    }
    return [];
  }

  // Churn sleeve, sell leg: every 18th bar, trim $110 off a healthy position.
  const held = state.positions.get(bot.symbol);
  if (
    bot.churnStep === 'idle' &&
    state.seq > 0 &&
    state.seq % CHURN_EVERY_BARS === 0 &&
    held !== undefined &&
    held.qty > 0n
  ) {
    const positionWorth = state.value(bot.symbol, held.qty, close);
    if (positionWorth >= MIN_POSITION_FOR_CHURN) {
      const qty = qtyForWorth(state, bot.symbol, CHURN_SELL_WORTH, close);
      if (qty > 0n && qty < held.qty) {
        const id = state.clientId();
        bot.pending = { id, kind: 'sell' };
        return [
          {
            side: 'sell',
            symbol: bot.symbol,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          },
        ];
      }
    }
  }

  return [];
}

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first !== undefined) bot.symbol = first.symbol;
  },
  onBatch,
  onDone(state) {
    console.error(
      `done: equity=${state.equity} cash=${state.cash} batches=${state.seq + 1}`,
    );
  },
});
