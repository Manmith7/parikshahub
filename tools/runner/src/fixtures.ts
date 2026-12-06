import { pick } from './util.ts';

export const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
export const DEPARTMENTS = Array.from({ length: 40 }, (_, i) => `DEPT${String(i + 1).padStart(2, '0')}`);

const FIRST = ['Aarav', 'Diya', 'Ishaan', 'Kavya', 'Rohan', 'Ananya', 'Vikram', 'Meera', 'Arjun', 'Sneha', 'Rahul', 'Priya'];
const LAST = ['Rao', 'Reddy', 'Sharma', 'Naidu', 'Iyer', 'Gupta', 'Patel', 'Kumar', 'Das', 'Menon'];

/** A fictional, seeded application body. No real personal data anywhere. */
export function applicationBody(random: () => number, overrides: Record<string, unknown> = {}) {
  const districts = [...DISTRICTS].sort(() => random() - 0.5).slice(0, 3);
  const year = 1990 + Math.floor(random() * 12);
  const month = 1 + Math.floor(random() * 12);
  const day = 1 + Math.floor(random() * 28);
  return {
    name: `${pick(random, FIRST)} ${pick(random, LAST)}`,
    dob: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    phone: `+9190000${String(Math.floor(random() * 100000)).padStart(5, '0')}`,
    whatsappOptIn: random() < 0.6,
    districtPrefs: districts,
    accessibility: { groundFloor: random() < 0.02, scribe: random() < 0.005 },
    deptPrefs: [...DEPARTMENTS].sort(() => random() - 0.5).slice(0, 5),
    feeWaiver: false,
    ...overrides,
  };
}
