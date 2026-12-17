// Entrypoint for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// The strategy lives in strategy.ts; this file only wires it into the kit's
// bot shim, which owns the stdin/stdout wire protocol with the harness.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniper } from './strategy.ts';

await runBot(createSniper());
