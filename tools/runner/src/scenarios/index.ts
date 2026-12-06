import type { Scenario } from '../scenario.ts';
import { s01 } from './s01-payment.ts';
import { s02 } from './s02-allocation.ts';
import { s04 } from './s04-admitcards.ts';
import { s05 } from './s05-photo-update.ts';
import { s07 } from './s07-hub-upload.ts';
import { s10 } from './s10-revised-key.ts';
import { s12 } from './s12-result-day.ts';
import { s13 } from './s13-notifications.ts';

/** Scenarios implemented so far, in brief order. See docs/solution.md for the full table. */
export const SCENARIOS: Scenario[] = [s01, s02, s04, s05, s07, s10, s12, s13];

export function findScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}
