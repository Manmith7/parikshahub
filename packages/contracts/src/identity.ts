/**
 * Roll number: the identifier printed on the admit card and bubbled on the answer sheet.
 * Derived from the candidate id, so every service computes the same one without a lookup.
 * Format: "PH" + 10 digits.
 */
export function rollNumber(candidateId: string): string {
  const n = BigInt(`0x${candidateId.replace(/-/g, '').slice(0, 12)}`);
  return `PH${n.toString().padStart(15, '0').slice(-10)}`;
}

/** The 10 digits bubbled on the sheet. */
export function rollDigits(roll: string): string {
  return roll.slice(2);
}
