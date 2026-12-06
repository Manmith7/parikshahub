import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { parseQrToken, qrToken, rollNumber } from './cards.ts';
import { renderCardPdf } from './render.ts';

const content = {
  examId: 'demo-2026',
  rollNumber: 'PH0000012345',
  name: 'Kavya Rao',
  version: 2,
  seat: { centreId: 'D01-C01', centreName: 'Centre 1, District D01', district: 'D01', shift: 2, seatNo: 17, groundFloor: true, scribeRoom: false },
  verifyUrl: 'http://localhost:8080/api/admitcard/public/verify/x.2.y',
};

describe('admit card rendering', () => {
  it('is byte-for-byte deterministic, so a re-render after a crash rewrites the same object', async () => {
    const photo = await QRCode.toBuffer('photo', { type: 'png' });
    const a = await renderCardPdf({ ...content, photo });
    const b = await renderCardPdf({ ...content, photo });
    expect(a.subarray(0, 5).toString()).toBe('%PDF-');
    expect(a.equals(b)).toBe(true);
    const other = await renderCardPdf({ ...content, photo: null });
    expect(other.equals(a)).toBe(false);
  });

  it('QR tokens verify only with the right secret and version', () => {
    const t = qrToken('s3cret', '0190a1b2-0000-7000-8000-000000000001', 3);
    expect(parseQrToken('s3cret', t)).toEqual({ cardId: '0190a1b2-0000-7000-8000-000000000001', version: 3 });
    expect(parseQrToken('other', t)).toBeNull();
    expect(parseQrToken('s3cret', t.replace('.3.', '.4.'))).toBeNull();
    expect(rollNumber('0190a1b2-0000-7000-8000-000000000001')).toMatch(/^PH\d{10}$/);
  });
});
