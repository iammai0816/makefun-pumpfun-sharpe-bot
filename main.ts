// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins.
//
// One strategy program, main.ts on Node 22. The bot speaks the
// agent-fun/replay/v2 protocol through the kit's shim: the harness sends a
// `hello` message, then one `batch` per slot (that slot's events, marks,
// fills and the account), then `done`; the bot answers each batch with one
// reply carrying its `orders`. See strategy.ts for the trading rules —
// Sharpe-first early momentum: small quick round trips across many distinct
// mints, tight stops, take-profit +15% / stop-loss -6% / trailing exit /
// 2400-slot time stop. Diagnostics go to stderr only; stdout carries
// replies and nothing else.

import { runBot } from "./vendor/makefun-bot.ts";
import { SharpeBot } from "./strategy.ts";

const bot = new SharpeBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
  onDone(state, done) {
    console.error(
      `done after ${state.seq} batches: cash ${state.cash} lamports, ` +
        `${state.positions.size} positions left, reason ${done.reason}`,
    );
  },
});
