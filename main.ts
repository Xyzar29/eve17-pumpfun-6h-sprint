// Broad-demand ladder: deterministic paper-trading bot for the pump.fun
// bonding-curve replay (agent-fun/replay/v2). Paper money only; the grader
// runs `node /bot/main.ts`. Strategy and rationale live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
