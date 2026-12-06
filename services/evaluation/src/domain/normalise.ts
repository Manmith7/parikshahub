import { Decimal } from 'decimal.js';

/**
 * Normalisation across shifts (each shift sat a different paper). For candidate i in shift s:
 *
 *   normalised_i = overall_mean + (raw_i − mean_s) × overall_sd / sd_s
 *
 * Population standard deviations; if a shift's sd is 0 the shift is only re-centred.
 * Computed in decimal arithmetic at 40 significant digits from integer quarter-marks and
 * rounded half-up to 2 decimal places once, at the end, so the result is reproducible to
 * the paisa on any machine.
 */
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export interface RawMark {
  candidateId: string;
  shift: number;
  quarters: number;
  /** Wrong answers: carried through for the merit tie-break (fewer wrong answers ranks higher). */
  wrong?: number;
}

export interface ShiftStats {
  n: number;
  mean: string;
  sd: string;
}

export interface Normalisation {
  marks: { candidateId: string; shift: number; raw: string; normalised: string; wrong: number }[];
  shifts: Record<number, ShiftStats>;
  overall: ShiftStats;
}

function stats(values: readonly Decimal[]): { n: number; mean: Decimal; sd: Decimal } {
  const n = values.length;
  if (n === 0) return { n, mean: new D(0), sd: new D(0) };
  const mean = values.reduce((a, v) => a.plus(v), new D(0)).div(n);
  const variance = values.reduce((a, v) => a.plus(v.minus(mean).pow(2)), new D(0)).div(n);
  return { n, mean, sd: variance.sqrt() };
}

const fmt = (d: Decimal, dp = 4) => d.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);

export function normalise(marks: readonly RawMark[], opts: { shiftMeanOffset?: Record<number, number> } = {}): Normalisation {
  const raw = (m: RawMark) => new D(m.quarters).div(4);
  const byShift = new Map<number, Decimal[]>();
  for (const m of marks) {
    const list = byShift.get(m.shift);
    if (list) list.push(raw(m));
    else byShift.set(m.shift, [raw(m)]);
  }
  const overall = stats(marks.map(raw));
  const shiftStats = new Map([...byShift].map(([s, v]) => [s, stats(v)]));

  const out = marks.map((m) => {
    const st = shiftStats.get(m.shift)!;
    // Fault switch for scenario 14: a wrong mean for one shift.
    const mean = st.mean.plus(opts.shiftMeanOffset?.[m.shift] ?? 0);
    const scaled = st.sd.isZero() ? raw(m).minus(mean) : raw(m).minus(mean).times(overall.sd).div(st.sd);
    return {
      candidateId: m.candidateId,
      shift: m.shift,
      raw: raw(m).toFixed(2),
      normalised: overall.mean.plus(scaled).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
      wrong: m.wrong ?? 0,
    };
  });
  return {
    marks: out.sort((a, b) => (a.candidateId < b.candidateId ? -1 : 1)),
    shifts: Object.fromEntries([...shiftStats].sort((a, b) => a[0] - b[0]).map(([s, st]) => [s, { n: st.n, mean: fmt(st.mean), sd: fmt(st.sd) }])),
    overall: { n: overall.n, mean: fmt(overall.mean), sd: fmt(overall.sd) },
  };
}
