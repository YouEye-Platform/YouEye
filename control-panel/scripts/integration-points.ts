/**
 * Print the YouEye features apps can adopt (src/lib/market/app-format/integration-points.ts) as JSON, for the
 * Market's own scripts.
 *
 *   node --import tsx scripts/integration-points.ts
 *
 * From another checkout: YOUEYE_ROOT=<YouEye checkout> node --import tsx "$YOUEYE_ROOT/control-panel/scripts/integration-points.ts"
 * (the output adds the checkout's VERSION).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { INTEGRATION_POINTS } from '../src/lib/market/app-format/integration-points';

const root = process.env.YOUEYE_ROOT || path.join(import.meta.dirname, '..', '..');
const version = readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
process.stdout.write(`${JSON.stringify({ version, points: INTEGRATION_POINTS }, null, 2)}\n`);
