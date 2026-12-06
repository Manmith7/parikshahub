/**
 * Scoring as pure functions. Marks are kept in integer quarter-marks so that −0.25 never
 * becomes a floating-point number: correct +4, wrong −1, blank 0, dropped +4 for everyone.
 *
 * Rules (docs/solution.md):
 * - A question may accept more than one answer: any accepted option is correct.
 * - A dropped question gives every candidate the full mark, whatever they marked.
 * - More than one bubble marked ('*') is an invalid response: 0, no penalty (C9).
 */
export type Outcome = 'C' | 'W' | 'B' | 'M' | 'D';

export interface KeyEntry {
  accepted: string[];
  dropped: boolean;
}

export const QUARTERS: Record<Outcome, number> = { C: 4, W: -1, B: 0, M: 0, D: 4 };

export interface SheetScore {
  quarters: number;
  correct: number;
  wrong: number;
  blank: number;
  invalid: number;
  dropped: number;
  /** One outcome letter per question. */
  outcome: string;
}

export function outcomeOf(answer: string, entry: KeyEntry): Outcome {
  if (entry.dropped) return 'D';
  if (answer === '-') return 'B';
  if (answer === '*') return 'M';
  return entry.accepted.includes(answer) ? 'C' : 'W';
}

export function scoreSheet(answers: string, key: readonly KeyEntry[]): SheetScore {
  if (answers.length !== key.length) throw new Error(`answers have ${answers.length} questions, key has ${key.length}`);
  const s: SheetScore = { quarters: 0, correct: 0, wrong: 0, blank: 0, invalid: 0, dropped: 0, outcome: '' };
  for (let q = 0; q < key.length; q++) {
    const o = outcomeOf(answers[q]!, key[q]!);
    s.quarters += QUARTERS[o];
    s.outcome += o;
    if (o === 'C') s.correct++;
    else if (o === 'W') s.wrong++;
    else if (o === 'B') s.blank++;
    else if (o === 'M') s.invalid++;
    else s.dropped++;
  }
  return s;
}

export const formatQuarters = (q: number) => (q / 4).toFixed(2);

export interface QuestionChange {
  question: number;
  yourAnswer: string;
  keyBefore: string;
  keyAfter: string;
  marksBefore: string;
  marksAfter: string;
  why: string;
}

const describeKey = (e: KeyEntry) => (e.dropped ? 'dropped' : e.accepted.join(' or '));

/** Why a candidate's raw marks differ between two keys, question by question. */
export function explainKeyChange(answers: string, before: readonly KeyEntry[], after: readonly KeyEntry[]): QuestionChange[] {
  const out: QuestionChange[] = [];
  for (let q = 0; q < after.length; q++) {
    const b = before[q]!;
    const a = after[q]!;
    if (describeKey(a) === describeKey(b)) continue;
    const ans = answers[q]!;
    const ob = outcomeOf(ans, b);
    const oa = outcomeOf(ans, a);
    const yourAnswer = ans === '-' ? 'blank' : ans === '*' ? 'more than one mark' : ans;
    let why: string;
    if (a.dropped) why = 'Question dropped: every candidate gets the full mark.';
    else if (b.dropped) why = 'Question reinstated.';
    else why = `Answer key changed from ${describeKey(b)} to ${describeKey(a)}; you answered ${yourAnswer}.`;
    out.push({
      question: q + 1,
      yourAnswer,
      keyBefore: describeKey(b),
      keyAfter: describeKey(a),
      marksBefore: formatQuarters(QUARTERS[ob]),
      marksAfter: formatQuarters(QUARTERS[oa]),
      why,
    });
  }
  return out;
}
