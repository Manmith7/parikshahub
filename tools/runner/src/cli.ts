import { closeChecker } from './checker.ts';
import { type ScenarioResult, runScenario } from './scenario.ts';
import { ON_DEMAND, SCENARIOS, findScenario } from './scenarios/index.ts';

/**
 * Scenario runner. Runs scenarios end to end against the live system, injecting faults,
 * then checks every implemented invariant. Repeatable from a seed.
 *
 *   node tools/runner/src/cli.ts list
 *   node tools/runner/src/cli.ts scenario 1 --seed 42
 *   node tools/runner/src/cli.ts scenario all --seed 7
 */
function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function print(r: ScenarioResult): void {
  console.log(`\n${r.ok ? 'PASS' : 'FAIL'}  scenario ${r.id}: ${r.title}`);
  console.log(`      exam=${r.examId} seed=${r.seed} ${(r.ms / 1000).toFixed(1)}s`);
  if (r.error) console.log(`      error: ${r.error.split('\n').slice(0, 4).join('\n             ')}`);
  for (const inv of r.invariants) console.log(`      invariant ${inv.ok ? 'ok  ' : 'FAIL'} ${inv.invariant}: ${inv.detail}`);
}

async function main(): Promise<number> {
  const [command, target] = process.argv.slice(2);
  if (command === 'list' || !command) {
    for (const s of SCENARIOS) console.log(`${s.id.padStart(3)}  ${s.title}`);
    for (const s of ON_DEMAND) console.log(`${s.id.padStart(3)}  ${s.title}  (by id only: needs compose.mixed-versions.yml)`);
    return 0;
  }
  if (command !== 'scenario' || !target) {
    console.error('usage: cli.ts list | cli.ts scenario <id|all> [--seed N]');
    return 2;
  }
  const seed = Number(arg('seed', '42'));
  const selected = target === 'all' ? SCENARIOS : [findScenario(target)].filter((s) => s !== undefined);
  if (selected.length === 0) {
    console.error(`unknown scenario ${target}; run "list"`);
    return 2;
  }
  const results: ScenarioResult[] = [];
  for (const s of selected) {
    const r = await runScenario(s, seed, (msg, data) => console.log(`  [${s.id}] ${msg}${data ? ` ${JSON.stringify(data)}` : ''}`));
    print(r);
    results.push(r);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
  return failed === 0 ? 0 : 1;
}

const code = await main().finally(closeChecker);
process.exit(code);
