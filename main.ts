// Entrypoint: hand the ensemble strategy to the vendored replay shim.
// The shim reads the hello and each batch of orders context from stdin and
// writes one reply per batch; see strategy.ts for the trading rules.
import { runBot } from './vendor/makefun-bot.ts';
import { decide } from './strategy.ts';

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
