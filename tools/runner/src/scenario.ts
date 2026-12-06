import { type InvariantReport, checkInvariant1, checkInvariant2, checkInvariant3, checkInvariant4, checkInvariant5, checkInvariant6, checkInvariant8, checkInvariant9 } from './checker.ts';
import { System, newExamId } from './system.ts';
import { rng } from './util.ts';

export interface ScenarioContext {
  sys: System;
  seed: number;
  /** Seeded random source: every choice a scenario makes comes from here. */
  random: () => number;
  examId: string;
  log: (message: string, data?: Record<string, unknown>) => void;
}

export interface Scenario {
  id: string;
  title: string;
  run(ctx: ScenarioContext): Promise<void>;
}

export interface ScenarioResult {
  id: string;
  title: string;
  examId: string;
  seed: number;
  ok: boolean;
  ms: number;
  error?: string;
  invariants: InvariantReport[];
}

/** Every invariant that is implemented so far, checked against one exam after a scenario ran. */
export async function checkAllInvariants(sys: System, examId: string): Promise<InvariantReport[]> {
  const checks: ((s: System, e: string) => Promise<InvariantReport>)[] = [checkInvariant1, checkInvariant2, checkInvariant3, checkInvariant4, checkInvariant5, checkInvariant6, checkInvariant8, checkInvariant9];
  const out: InvariantReport[] = [];
  for (const check of checks) {
    try {
      out.push(await check(sys, examId));
    } catch (err) {
      out.push({ invariant: check.name, ok: false, detail: (err as Error).message });
    }
  }
  return out;
}

export async function runScenario(
  scenario: Scenario,
  seed: number,
  log: ScenarioContext['log'] = () => undefined,
): Promise<ScenarioResult> {
  const sys = new System();
  const examId = newExamId(`s${scenario.id.padStart(2, '0')}`, seed);
  const started = Date.now();
  const ctx: ScenarioContext = { sys, seed, random: rng(seed), examId, log };
  let error: string | undefined;
  try {
    await scenario.run(ctx);
  } catch (err) {
    error = (err as Error).stack ?? String(err);
  }
  const invariants = await checkAllInvariants(sys, examId);
  return {
    id: scenario.id,
    title: scenario.title,
    examId,
    seed,
    ok: !error && invariants.every((i) => i.ok),
    ms: Date.now() - started,
    error,
    invariants,
  };
}
