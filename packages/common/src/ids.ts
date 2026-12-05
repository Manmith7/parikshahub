import { randomBytes } from 'node:crypto';

/**
 * UUIDv7: time-ordered, so ids sort by creation and index well.
 * Uses wall-clock time deliberately (not the controllable exam clock):
 * ids must stay unique and monotonic even when a test moves time backwards.
 */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  const ms = Date.now();
  // 48-bit big-endian millisecond timestamp
  bytes[0] = Math.floor(ms / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ms / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(ms / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(ms / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(ms / 2 ** 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
