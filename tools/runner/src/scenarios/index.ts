import type { Scenario } from '../scenario.ts';
import { s01 } from './s01-payment.ts';
import { s02 } from './s02-allocation.ts';
import { s03 } from './s03-centre-cancelled.ts';
import { s04 } from './s04-admitcards.ts';
import { s05 } from './s05-photo-update.ts';
import { s07 } from './s07-hub-upload.ts';
import { s09 } from './s09-objections.ts';
import { s10 } from './s10-revised-key.ts';
import { s11 } from './s11-scoring-crash.ts';
import { s12 } from './s12-result-day.ts';
import { s13 } from './s13-notifications.ts';
import { s16 } from './s16-corrupt-sheet.ts';
import { s17 } from './s17-mixed-versions.ts';
import { s18 } from './s18-merit-rebuild.ts';

/** Scenarios implemented so far, in brief order. See docs/solution.md for the full table. */
export const SCENARIOS: Scenario[] = [s01, s02, s03, s04, s05, s07, s09, s10, s11, s12, s13, s16, s18];

/** Run by id only: scenario 17 needs the stack started with compose.mixed-versions.yml. */
export const ON_DEMAND: Scenario[] = [s17];

export function findScenario(id: string): Scenario | undefined {
  return [...SCENARIOS, ...ON_DEMAND].find((s) => s.id === id);
}
