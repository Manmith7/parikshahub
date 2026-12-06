import { PNG } from 'pngjs';

/**
 * The answer-sheet format: a grayscale PNG grid of bubbles.
 *
 *   rows 0..9     roll number: row r is digit position r, cell d (0..9) filled for digit d
 *   rows 10..159  questions 1..150: cells 0..3 are options A..D
 *
 * Each cell is CELL×CELL pixels; a mark fills its inner square. The scanning-hub simulator
 * encodes sheets with `encodeSheet`; the scan service's reader decodes them with `readSheet`.
 */
export const QUESTIONS = 150;
export const OPTIONS = ['A', 'B', 'C', 'D'] as const;
export type Option = (typeof OPTIONS)[number];
const ROLL_ROWS = 10;
const COLS = 10;
const CELL = 8;
const INNER = 6;
export const SHEET_WIDTH = COLS * CELL;
export const SHEET_HEIGHT = (ROLL_ROWS + QUESTIONS) * CELL;

/** Darkness above this is a mark; below EMPTY is no mark; between is unsure (needs a person). */
const FILLED = 0.55;
const EMPTY = 0.2;

export interface SheetMarks {
  /** 10 digits. */
  rollDigits: string;
  /** For each of the 150 questions, the options marked (usually 0 or 1). */
  marks: readonly (readonly Option[])[];
  /** Cells drawn faint, as a smudge or an erased mark: [question 1..150, option]. */
  smudges?: readonly [number, Option][];
}

export function encodeSheet(sheet: SheetMarks): Buffer {
  if (!/^\d{10}$/.test(sheet.rollDigits)) throw new Error('roll must be 10 digits');
  const png = new PNG({ width: SHEET_WIDTH, height: SHEET_HEIGHT, colorType: 0, inputColorType: 0, bitDepth: 8, inputHasAlpha: false });
  png.data = Buffer.alloc(SHEET_WIDTH * SHEET_HEIGHT, 255);
  const fill = (row: number, col: number, shade: number) => {
    const off = (CELL - INNER) / 2;
    for (let y = 0; y < INNER; y++) {
      for (let x = 0; x < INNER; x++) {
        png.data[(row * CELL + off + y) * SHEET_WIDTH + col * CELL + off + x] = shade;
      }
    }
  };
  // Light outline of every bubble, as printed on the paper (well below the EMPTY threshold).
  for (let row = 0; row < ROLL_ROWS + QUESTIONS; row++) {
    const cols = row < ROLL_ROWS ? COLS : OPTIONS.length;
    for (let col = 0; col < cols; col++) png.data[(row * CELL + 1) * SHEET_WIDTH + col * CELL + 1] = 200;
  }
  [...sheet.rollDigits].forEach((d, r) => fill(r, Number(d), 20));
  sheet.marks.forEach((opts, q) => {
    for (const o of opts) fill(ROLL_ROWS + q, OPTIONS.indexOf(o), 20);
  });
  for (const [q, o] of sheet.smudges ?? []) fill(ROLL_ROWS + q - 1, OPTIONS.indexOf(o), 150);
  return PNG.sync.write(png, { colorType: 0, inputColorType: 0, bitDepth: 8, inputHasAlpha: false });
}

export class CorruptSheetError extends Error {}

export interface SheetReading {
  /** "PH" + digits, or null if the roll grid could not be read with confidence. */
  rollNumber: string | null;
  /** 150 chars: A-D, '-' blank, '*' more than one mark. Unsure cells read as unmarked. */
  answers: string;
  /** Question numbers (1-based) with an unsure cell; non-empty means a person must review. */
  unsure: number[];
  confident: boolean;
}

/** Decode a sheet image. Throws CorruptSheetError for anything that is not a valid sheet. */
export function readSheet(image: Buffer): SheetReading {
  let png: PNG;
  try {
    png = PNG.sync.read(image);
  } catch (err) {
    throw new CorruptSheetError(`not a readable PNG: ${(err as Error).message}`);
  }
  if (png.width !== SHEET_WIDTH || png.height !== SHEET_HEIGHT) {
    throw new CorruptSheetError(`unexpected sheet size ${png.width}x${png.height}`);
  }
  // pngjs decodes to RGBA; use the red channel (the sheet is grayscale).
  const darkness = (row: number, col: number) => {
    const off = (CELL - INNER) / 2 + 1;
    let sum = 0;
    let n = 0;
    for (let y = 0; y < INNER - 2; y++) {
      for (let x = 0; x < INNER - 2; x++) {
        sum += png.data[((row * CELL + off + y) * SHEET_WIDTH + col * CELL + off + x) * 4]!;
        n++;
      }
    }
    return 1 - sum / n / 255;
  };
  const state = (d: number) => (d >= FILLED ? 'mark' : d <= EMPTY ? 'none' : 'unsure');

  let rollOk = true;
  let digits = '';
  for (let r = 0; r < ROLL_ROWS; r++) {
    const states = Array.from({ length: COLS }, (_, c) => state(darkness(r, c)));
    const marked = states.flatMap((s, c) => (s === 'mark' ? [c] : []));
    if (marked.length !== 1 || states.includes('unsure')) rollOk = false;
    digits += marked.length === 1 ? String(marked[0]) : '?';
  }

  const unsure: number[] = [];
  let answers = '';
  for (let q = 0; q < QUESTIONS; q++) {
    const states = OPTIONS.map((_, c) => state(darkness(ROLL_ROWS + q, c)));
    if (states.includes('unsure')) unsure.push(q + 1);
    const marked = states.flatMap((s, c) => (s === 'mark' ? [OPTIONS[c]!] : []));
    answers += marked.length === 0 ? '-' : marked.length === 1 ? marked[0]! : '*';
  }
  return { rollNumber: rollOk ? `PH${digits}` : null, answers, unsure, confident: rollOk && unsure.length === 0 };
}
