import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FamilyOsHub } from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultTemplatesDir = path.resolve(__dirname, '../../../../templates/bots');
const defaultStaticDir = path.resolve(__dirname, '../../../../apps/desktop/dist');

const host = process.env.FAMILY_OS_HOST || undefined;
const port = Number.parseInt(process.env.FAMILY_OS_PORT ?? '4848', 10);
const dataDir = process.env.FAMILY_OS_DATA_DIR || undefined;
const templatesDir = process.env.FAMILY_OS_TEMPLATES_DIR ?? defaultTemplatesDir;
const staticDir = process.env.FAMILY_OS_STATIC_DIR ?? defaultStaticDir;
const masterKey = process.env.FAMILY_OS_MASTER_KEY || undefined;

async function main(): Promise<void> {
  const hub = new FamilyOsHub({
    host,
    port: Number.isNaN(port) ? 4848 : port,
    dataDir,
    templatesDir,
    staticDir,
    masterKey,
    seedDemo: true,
  });

  const addr = await hub.start();
  const net = hub.server.getNetworkSettings();
  console.log(
    JSON.stringify({
      event: 'family_os_hub_ready',
      url: addr.url,
      wsUrl: addr.wsUrl,
      host: addr.host,
      port: addr.port,
      bindMode: net.bindMode,
      pairingBaseUrl: net.pairingBaseUrl,
      dataDir: hub.dataDir,
    })
  );

  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('Failed to start Family OS Hub:', err);
  process.exit(1);
});
