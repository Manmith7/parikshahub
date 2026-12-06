import type { Scenario } from '../scenario.ts';
import { s01 } from './s01-payment.ts';

/** Scenarios implemented so far, in brief order. See docs/solution.md for the full table. */
export const SCENARIOS: Scenario[] = [s01];

export function findScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}
