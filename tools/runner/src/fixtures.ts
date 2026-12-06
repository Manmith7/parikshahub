import zlib from 'node:zlib';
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

/** A small solid-colour PNG (a stand-in passport photo), built without any image library. */
export function pngImage(width: number, height: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
