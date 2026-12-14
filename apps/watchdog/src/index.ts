import { createAlertSink } from './alert.ts';
import { loadWatchdogConfig } from './config.ts';
import { createKillSwitchCheck } from './kill-switch.ts';
import { probeNeo4j, probeStatus } from './probe.ts';
import { Watchdog } from './watchdog.ts';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function main(): Promise<void> {
  const config = loadWatchdogConfig();
  if (!config.enabled) {
    console.log('forge-watchdog disabled: WATCHDOG_ENABLED is off');
    return;
  }
  const statusUrl = config.statusUrl;
  if (statusUrl === null) {
    throw new Error('WATCHDOG_STATUS_URL is required when WATCHDOG_ENABLED is on.');
  }

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const watchdog = new Watchdog({
    config,
    startedAt: Date.now(),
    clock: () => Date.now(),
    isKillSwitchOn: createKillSwitchCheck(config),
    alertSink: createAlertSink({ logFile: config.logFile }),
    probeStatus: () => probeStatus(statusUrl, {
      timeoutMs: config.timeoutMs,
      host: config.statusHost,
      headers: config.statusHeaders,
    }),
    probeNeo4j: () => probeNeo4j(config.neo4jUrl, { timeoutMs: config.timeoutMs }),
    log: line => console.log(line),
  });

  console.log(
    `forge-watchdog started mode=${config.mode} interval=${config.intervalMs}ms`
    + ` timeout=${config.timeoutMs}ms grace=${config.startupGraceMs}ms status=${statusUrl}`,
  );
  while (!controller.signal.aborted) {
    try {
      await watchdog.tick();
    } catch (error) {
      console.error(`forge-watchdog tick failed: ${(error as Error).message}`);
    }
    if (controller.signal.aborted) break;
    await sleep(config.intervalMs, controller.signal);
  }
  console.log('forge-watchdog stopped');
}

main().catch(error => {
  console.error(`forge-watchdog failed: ${(error as Error).message}`);
  process.exit(1);
});
