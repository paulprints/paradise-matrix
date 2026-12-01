import { loadConfig } from './config.ts';
import { loadDotEnv } from './env.ts';
import { UserStore } from './auth/db.ts';
import { createApp } from './app.ts';
import { createMarket } from './data/market.ts';
import { externalProvider, yahooProvider, type Provider } from './data/providers.ts';
import { LiveHub } from './shares/live.ts';
import { TickStream } from './data/stream.ts';
import { SharesStore } from './shares/store.ts';

loadDotEnv();
const config = loadConfig();
const store = await UserStore.open(config.databasePath);
const providers: Provider[] = config.providers.map((p) =>
  p === 'external' ? externalProvider(config.externalDataUrl!, config.externalApiKey ?? undefined) : yahooProvider());
const shares = await SharesStore.open(store.db);
const live = new LiveHub({ config, store, shares });
// Live stock ticks: one shared Massive connection (one per key is allowed, so not on two servers at once).
const ticks = config.massiveApiKey ? new TickStream(config.massiveApiKey, config.massiveStreamUrl ?? undefined) : null;
const app = createApp({ config, store, market: createMarket(providers), shares, live, ticks });

const server = app.listen(config.port, () => {
  live.attach(server);
  console.log(`[server] paradise-matrix on :${config.port} (${config.nodeEnv}) providers=${config.providers.join('>')} users=${config.databasePath}`);
  store.count().then((n) => { if (n === 0) console.warn('[server] no users yet — create one: npm run users -w apps/server -- add <name> --admin'); });
});
const stop = () => { ticks?.close(); server.close(() => store.close().finally(() => process.exit(0))); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
