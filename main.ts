// Pump.fun 6H Paper Sprint bot: see strategy.ts for the trading idea.
// The grader runs `node /bot/main.ts`; the SDK shim is vendored beside it.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
