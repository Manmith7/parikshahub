/**
 * Merit order, as the rules state it: higher normalised marks first; ties broken by fewer
 * wrong answers, then by earlier date of birth. Candidates equal on all three share a rank
 * (standard competition ranking, "1224"); roll number only fixes the listing order among them.
 */
export interface Rankable {
  normalised: string;
  wrong: number;
  dob: string;
  rollNumber: string;
}

/** Normalised marks are fixed-point strings with 2 decimals: compare them exactly, as integers. */
const hundredths = (s: string) => BigInt(s.replace('.', ''));

export function compareMerit(a: Rankable, b: Rankable): number {
  const na = hundredths(a.normalised);
  const nb = hundredths(b.normalised);
  if (na !== nb) return na > nb ? -1 : 1;
  if (a.wrong !== b.wrong) return a.wrong - b.wrong;
  if (a.dob !== b.dob) return a.dob < b.dob ? -1 : 1;
  return 0;
}

export function rankMarks<T extends Rankable>(rows: readonly T[]): (T & { rank: number })[] {
  const sorted = [...rows].sort((a, b) => compareMerit(a, b) || (a.rollNumber < b.rollNumber ? -1 : a.rollNumber > b.rollNumber ? 1 : 0));
  let rank = 0;
  return sorted.map((r, i) => {
    const prev = sorted[i - 1];
    if (!prev || compareMerit(prev, r) !== 0) rank = i + 1;
    return { ...r, rank };
  });
}
