import { runStandaloneBin } from './runtime.ts';

try {
  await runStandaloneBin();
} catch (error) {
  console.error(`teamcli-console: ${(error as Error).message}`);
  process.exit(1);
}
