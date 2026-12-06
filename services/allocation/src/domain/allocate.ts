import { createHash } from 'node:crypto';

/**
 * Seat allocation as a pure function: same input, same output, whatever order the input
 * arrives in. Invariants 2 and 3 are properties of this function (and are re-enforced by
 * unique constraints when the result is stored).
 *
 * Rules (docs/solution.md, decision C3):
 * 1. Accessibility first. Candidates needing a scribe are placed first, then those needing a
 *    ground-floor seat, then everyone else. A need is met only by a suitable seat.
 * 2. Within each group: rounds by preference rank. Round 1 tries everyone's 1st district in
 *    application-time order, round 2 the 2nd district for those still unplaced, then round 3.
 * 3. Inside a district: the centre-shift slot with the most remaining suitable seats
 *    (balances load across centres and shifts; ties by centre id, then shift), lowest free seat.
 *    Candidates without needs take ordinary seats first, keeping accessible seats free.
 * 4. Still unplaced after three rounds: the district with the most suitable free seats,
 *    flagged out-of-preference. If no seat anywhere suits, the candidate is reported unplaced.
 */

export interface AllocCandidate {
  id: string;
  /** ISO timestamp; ties broken by id. */
  submittedAt: string;
  prefs: readonly string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface AllocSlot {
  centreId: string;
  district: string;
  shift: number;
  /** Free seat numbers by kind, any order. A scribe room is on the ground floor. */
  scribeSeats: number[];
  groundFloorSeats: number[];
  otherSeats: number[];
}

export interface Assignment {
  candidateId: string;
  centreId: string;
  shift: number;
  seatNo: number;
  /** 1..3 for a preferred district, 0 for out-of-preference. */
  preferenceRank: number;
}

export interface AllocationResult {
  assignments: Assignment[];
  unplaced: string[];
  byPreference: [outOfPreference: number, first: number, second: number, third: number];
  inputHash: string;
  outputHash: string;
}

type Need = 'scribe' | 'groundFloor' | 'none';

interface Slot {
  centreId: string;
  district: string;
  shift: number;
  scribe: number[];
  gf: number[];
  other: number[];
  si: number;
  gi: number;
  oi: number;
}

function needOf(c: AllocCandidate): Need {
  if (c.needsScribe) return 'scribe';
  if (c.needsGroundFloor) return 'groundFloor';
  return 'none';
}

function suitableFree(s: Slot, need: Need): number {
  const scribe = s.scribe.length - s.si;
  const gf = s.gf.length - s.gi;
  const other = s.other.length - s.oi;
  if (need === 'scribe') return scribe;
  if (need === 'groundFloor') return gf + scribe;
  return other + gf + scribe;
}

/** Take the lowest free seat of the least valuable suitable kind. */
function take(s: Slot, need: Need): number {
  if (need === 'scribe') return s.scribe[s.si++]!;
  if (need === 'groundFloor') return s.gi < s.gf.length ? s.gf[s.gi++]! : s.scribe[s.si++]!;
  if (s.oi < s.other.length) return s.other[s.oi++]!;
  if (s.gi < s.gf.length) return s.gf[s.gi++]!;
  return s.scribe[s.si++]!;
}

const byNumber = (a: number, b: number) => a - b;
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function candidateOrder(a: AllocCandidate, b: AllocCandidate): number {
  return byString(a.submittedAt, b.submittedAt) || byString(a.id, b.id);
}

export function hashInput(candidates: readonly AllocCandidate[], slots: readonly AllocSlot[]): string {
  const h = createHash('sha256');
  for (const c of [...candidates].sort(candidateOrder)) {
    h.update(`${c.id}|${c.submittedAt}|${c.prefs.join(',')}|${c.needsGroundFloor ? 1 : 0}|${c.needsScribe ? 1 : 0}\n`);
  }
  const slotKey = (s: AllocSlot) => `${s.centreId}/${s.shift}`;
  for (const s of [...slots].sort((a, b) => byString(slotKey(a), slotKey(b)))) {
    h.update(`${slotKey(s)}|${s.district}|${[...s.scribeSeats].sort(byNumber).join(',')}|${[...s.groundFloorSeats].sort(byNumber).join(',')}|${[...s.otherSeats].sort(byNumber).join(',')}\n`);
  }
  return h.digest('hex');
}

export function hashOutput(assignments: readonly Assignment[]): string {
  const lines = assignments.map((a) => `${a.candidateId}:${a.centreId}/${a.shift}/${a.seatNo}`).sort(byString);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export function allocate(candidates: readonly AllocCandidate[], slots: readonly AllocSlot[]): AllocationResult {
  // Canonical slot order: centre id, then shift. Seats ascending.
  const sorted: Slot[] = [...slots]
    .sort((a, b) => byString(a.centreId, b.centreId) || a.shift - b.shift)
    .map((s) => ({
      centreId: s.centreId,
      district: s.district,
      shift: s.shift,
      scribe: [...s.scribeSeats].sort(byNumber),
      gf: [...s.groundFloorSeats].sort(byNumber),
      other: [...s.otherSeats].sort(byNumber),
      si: 0,
      gi: 0,
      oi: 0,
    }));
  const byDistrict = new Map<string, Slot[]>();
  for (const s of sorted) {
    const list = byDistrict.get(s.district) ?? [];
    list.push(s);
    byDistrict.set(s.district, list);
  }
  const districts = [...byDistrict.keys()].sort(byString);

  const bestSlot = (district: string, need: Need): Slot | undefined => {
    let best: Slot | undefined;
    let bestFree = 0;
    for (const s of byDistrict.get(district) ?? []) {
      const free = suitableFree(s, need);
      if (free > bestFree) {
        best = s;
        bestFree = free;
      }
    }
    return best;
  };

  const assignments: Assignment[] = [];
  const unplaced: string[] = [];
  const byPreference: AllocationResult['byPreference'] = [0, 0, 0, 0];

  const ordered = [...candidates].sort(candidateOrder);
  for (const need of ['scribe', 'groundFloor', 'none'] as const) {
    let pending = ordered.filter((c) => needOf(c) === need);
    for (let rank = 1; rank <= 3 && pending.length > 0; rank++) {
      const stillPending: AllocCandidate[] = [];
      for (const c of pending) {
        const district = c.prefs[rank - 1];
        const slot = district ? bestSlot(district, need) : undefined;
        if (!slot) {
          stillPending.push(c);
          continue;
        }
        assignments.push({ candidateId: c.id, centreId: slot.centreId, shift: slot.shift, seatNo: take(slot, need), preferenceRank: rank });
        byPreference[rank as 1 | 2 | 3]++;
      }
      pending = stillPending;
    }
    for (const c of pending) {
      let target: { district: string; free: number } | undefined;
      for (const d of districts) {
        const free = (byDistrict.get(d) ?? []).reduce((n, s) => n + suitableFree(s, need), 0);
        if (free > (target?.free ?? 0)) target = { district: d, free };
      }
      const slot = target ? bestSlot(target.district, need) : undefined;
      if (!slot) {
        unplaced.push(c.id);
        continue;
      }
      assignments.push({ candidateId: c.id, centreId: slot.centreId, shift: slot.shift, seatNo: take(slot, need), preferenceRank: 0 });
      byPreference[0]++;
    }
  }

  return {
    assignments,
    unplaced,
    byPreference,
    inputHash: hashInput(candidates, slots),
    outputHash: hashOutput(assignments),
  };
}
