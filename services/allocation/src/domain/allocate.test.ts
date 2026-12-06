import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type AllocCandidate, type AllocSlot, type AllocationResult, allocate } from './allocate.ts';

/** Deterministic generator for a realistic exam: n candidates, 30 districts, ~5% slack. */
function exam(n: number, seed = 1, slack = 1.05): { candidates: AllocCandidate[]; slots: AllocSlot[] } {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const districts = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
  const base = Date.UTC(2026, 9, 1);
  const candidates: AllocCandidate[] = Array.from({ length: n }, (_, i) => {
    const prefs = new Set<string>();
    while (prefs.size < 3) prefs.add(districts[Math.floor(rand() * 30)]!);
    return {
      id: `c${String(i).padStart(7, '0')}`,
      submittedAt: new Date(base + Math.floor(rand() * 30 * 86_400_000)).toISOString(),
      prefs: [...prefs],
      needsGroundFloor: rand() < 0.02,
      needsScribe: rand() < 0.005,
    };
  });
  const centresPerDistrict = 15;
  const seatsPerShift = Math.ceil((n * slack) / (30 * centresPerDistrict * 3));
  const slots: AllocSlot[] = [];
  for (const d of districts) {
    for (let c = 1; c <= centresPerDistrict; c++) {
      for (let shift = 1; shift <= 3; shift++) {
        const scribe = Math.max(1, Math.floor(seatsPerShift * 0.01));
        const gf = Math.max(1, Math.floor(seatsPerShift * 0.05));
        const seat = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
        slots.push({
          centreId: `${d}-C${String(c).padStart(2, '0')}`,
          district: d,
          shift,
          scribeSeats: seat(1, scribe),
          groundFloorSeats: seat(scribe + 1, gf),
          otherSeats: seat(scribe + gf + 1, Math.max(0, seatsPerShift - scribe - gf)),
        });
      }
    }
  }
  return { candidates, slots };
}

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed || 1;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Invariants 2 and 3 plus accessibility, checked against the inputs. */
function checkResult(candidates: readonly AllocCandidate[], slots: readonly AllocSlot[], r: AllocationResult): void {
  const kind = new Map<string, 'scribe' | 'gf' | 'other'>();
  for (const s of slots) {
    for (const n of s.scribeSeats) kind.set(`${s.centreId}/${s.shift}/${n}`, 'scribe');
    for (const n of s.groundFloorSeats) kind.set(`${s.centreId}/${s.shift}/${n}`, 'gf');
    for (const n of s.otherSeats) kind.set(`${s.centreId}/${s.shift}/${n}`, 'other');
  }
  const seen = new Set<string>();
  const placed = new Set<string>();
  const byId = new Map(candidates.map((c) => [c.id, c]));
  for (const a of r.assignments) {
    const key = `${a.centreId}/${a.shift}/${a.seatNo}`;
    const k = kind.get(key);
    expect(k, `assigned seat ${key} does not exist`).toBeDefined();
    expect(seen.has(key), `seat ${key} assigned twice`).toBe(false);
    seen.add(key);
    expect(placed.has(a.candidateId), `candidate ${a.candidateId} placed twice`).toBe(false);
    placed.add(a.candidateId);
    const c = byId.get(a.candidateId)!;
    if (c.needsScribe) expect(k).toBe('scribe');
    else if (c.needsGroundFloor) expect(k === 'gf' || k === 'scribe').toBe(true);
    if (a.preferenceRank > 0) {
      const slot = slots.find((s) => s.centreId === a.centreId)!;
      expect(c.prefs[a.preferenceRank - 1]).toBe(slot.district);
    }
  }
  expect(placed.size + r.unplaced.length).toBe(candidates.length);
}

describe('allocate', () => {
  it('places everyone on a suitable seat when there is slack, and is deterministic', () => {
    const { candidates, slots } = exam(20_000, 7);
    const r = allocate(candidates, slots);
    checkResult(candidates, slots, r);
    expect(r.unplaced).toEqual([]);
    expect(r.byPreference[1]).toBeGreaterThan(candidates.length * 0.8);
    expect(allocate(candidates, slots).outputHash).toBe(r.outputHash);
  });

  it('does not depend on input order (shuffle invariance)', () => {
    const { candidates, slots } = exam(5_000, 3);
    const r = allocate(candidates, slots);
    const shuffled = allocate(shuffle(candidates, 11), shuffle(slots, 13).map((s) => ({ ...s, otherSeats: shuffle(s.otherSeats, 17) })));
    expect(shuffled.outputHash).toBe(r.outputHash);
    expect(shuffled.inputHash).toBe(r.inputHash);
  });

  it('gives accessible seats to PwD candidates even when they apply last', () => {
    const slots: AllocSlot[] = [{ centreId: 'X', district: 'D1', shift: 1, scribeSeats: [1], groundFloorSeats: [2], otherSeats: [] }];
    const candidates: AllocCandidate[] = [
      { id: 'a', submittedAt: '2026-01-01T00:00:00Z', prefs: ['D1', 'D1', 'D1'], needsGroundFloor: false, needsScribe: false },
      { id: 'b', submittedAt: '2026-01-02T00:00:00Z', prefs: ['D1', 'D1', 'D1'], needsGroundFloor: false, needsScribe: true },
    ];
    const r = allocate(candidates, slots);
    expect(r.assignments.find((a) => a.candidateId === 'b')?.seatNo).toBe(1);
    expect(r.assignments.find((a) => a.candidateId === 'a')?.seatNo).toBe(2);
  });

  it('reports candidates it cannot place instead of overfilling', () => {
    const slots: AllocSlot[] = [{ centreId: 'X', district: 'D1', shift: 1, scribeSeats: [], groundFloorSeats: [], otherSeats: [1, 2] }];
    const candidates: AllocCandidate[] = ['a', 'b', 'c'].map((id, i) => ({
      id,
      submittedAt: `2026-01-0${i + 1}T00:00:00Z`,
      prefs: ['D1', 'D2', 'D3'],
      needsGroundFloor: false,
      needsScribe: false,
    }));
    const r = allocate(candidates, slots);
    expect(r.assignments.map((a) => a.candidateId)).toEqual(['a', 'b']);
    expect(r.unplaced).toEqual(['c']);
  });

  it('property: capacity, uniqueness, accessibility and shuffle invariance hold for random inputs', () => {
    const districts = ['D1', 'D2', 'D3', 'D4'];
    const slotArb = fc.record({
      centre: fc.integer({ min: 1, max: 6 }),
      district: fc.constantFrom(...districts),
      shift: fc.integer({ min: 1, max: 3 }),
      scribe: fc.integer({ min: 0, max: 2 }),
      gf: fc.integer({ min: 0, max: 3 }),
      other: fc.integer({ min: 0, max: 8 }),
    });
    const candArb = fc.record({
      prefs: fc.uniqueArray(fc.constantFrom(...districts), { minLength: 3, maxLength: 3 }),
      t: fc.integer({ min: 0, max: 50 }),
      gf: fc.boolean(),
      scribe: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(slotArb, { maxLength: 15 }), fc.array(candArb, { maxLength: 80 }), fc.integer(), (rawSlots, rawCands, seed) => {
        const unique = new Map<string, AllocSlot>();
        for (const s of rawSlots) {
          // A centre is in exactly one district.
          const centreId = `C${s.centre}`;
          const district = districts[s.centre % districts.length]!;
          const seat = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
          unique.set(`${centreId}/${s.shift}`, {
            centreId,
            district,
            shift: s.shift,
            scribeSeats: seat(1, s.scribe),
            groundFloorSeats: seat(1 + s.scribe, s.gf),
            otherSeats: seat(1 + s.scribe + s.gf, s.other),
          });
        }
        const slots = [...unique.values()];
        const candidates: AllocCandidate[] = rawCands.map((c, i) => ({
          id: `c${String(i).padStart(3, '0')}`,
          submittedAt: new Date(Date.UTC(2026, 0, 1) + c.t * 60_000).toISOString(),
          prefs: c.prefs,
          needsGroundFloor: c.gf && rawCands.length % 7 === 0,
          needsScribe: c.scribe && i % 5 === 0,
        }));
        const r = allocate(candidates, slots);
        checkResult(candidates, slots, r);
        const capacity = slots.reduce((n, s) => n + s.scribeSeats.length + s.groundFloorSeats.length + s.otherSeats.length, 0);
        expect(r.assignments.length).toBeLessThanOrEqual(capacity);
        const again = allocate(shuffle(candidates, seed >>> 0), shuffle(slots, (seed >>> 0) + 1));
        expect(again.outputHash).toBe(r.outputHash);
      }),
      { numRuns: 300 },
    );
  });

  it('allocates the full 9 lakh candidates in memory', () => {
    const { candidates, slots } = exam(900_000, 2026);
    const started = performance.now();
    const r = allocate(candidates, slots);
    const ms = performance.now() - started;
    console.log(
      `9,00,000 candidates over ${slots.length} centre-shifts in ${Math.round(ms)} ms; preference ranks 1/2/3/out = ${r.byPreference.slice(1).join('/')}/${r.byPreference[0]}`,
    );
    expect(r.unplaced.length).toBe(0);
    expect(r.assignments.length).toBe(900_000);
    checkResult(candidates, slots, r);
  }, 120_000);
});
