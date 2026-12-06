import { afterAll, describe, expect, it } from 'vitest';
import { SCENARIOS, closeChecker, runScenario } from '../src/index.ts';

const SEED = Number(process.env.SCENARIO_SEED ?? 42);

afterAll(closeChecker);

describe('scenarios (live system, faults injected, then every invariant checked)', () => {
  for (const scenario of SCENARIOS) {
    it(`scenario ${scenario.id}: ${scenario.title}`, async () => {
      const result = await runScenario(scenario, SEED);
      expect(result.error, result.error).toBeUndefined();
      for (const inv of result.invariants) expect(inv.ok, `${inv.invariant}: ${inv.detail}`).toBe(true);
    });
  }
});
