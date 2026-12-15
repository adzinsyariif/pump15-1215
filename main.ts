// Pump.fun 6H Paper Sprint entry: selective early-momentum scalper.
// The grader runs `node /bot/main.ts`; strategy logic lives in strategy.ts and the
// protocol shim is the kit SDK vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
