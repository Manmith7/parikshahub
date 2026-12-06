import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import QRCode from 'qrcode';

export interface CardContent {
  examId: string;
  rollNumber: string;
  name: string;
  version: number;
  seat: { centreId: string; centreName: string; district: string; shift: number; seatNo: number; groundFloor: boolean; scribeRoom: boolean };
  photo: Buffer | null;
  verifyUrl: string;
}

const SHIFT_TIMES: Record<number, string> = { 1: '09:00 - 11:30', 2: '13:00 - 15:30', 3: '17:00 - 19:30' };

const isPng = (b: Buffer) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/**
 * One A5 admit card. Deterministic: the same content always gives the same bytes (no
 * timestamps or producer metadata), so a re-render after a crash rewrites an identical object.
 */
export async function renderCardPdf(c: CardContent): Promise<Buffer> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([420, 595]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.15);

  page.drawRectangle({ x: 0, y: 545, width: 420, height: 50, color: rgb(0.12, 0.25, 0.45) });
  page.drawText('ParikshaHub - Admit Card', { x: 24, y: 572, size: 16, font: bold, color: rgb(1, 1, 1) });
  page.drawText(`Exam ${c.examId}  |  Card version ${c.version}`, { x: 24, y: 555, size: 9, font, color: rgb(0.9, 0.9, 0.95) });

  // Photo box.
  const px = 300;
  const py = 400;
  page.drawRectangle({ x: px, y: py, width: 96, height: 120, borderColor: ink, borderWidth: 1 });
  if (c.photo) {
    const img = isPng(c.photo) ? await doc.embedPng(c.photo) : await doc.embedJpg(c.photo);
    const scale = Math.min(94 / img.width, 118 / img.height);
    page.drawImage(img, { x: px + 1, y: py + 1, width: img.width * scale, height: img.height * scale });
  } else {
    page.drawText('No photo', { x: px + 24, y: py + 56, size: 9, font, color: rgb(0.5, 0.5, 0.5) });
  }

  const rows: [string, string][] = [
    ['Roll number', c.rollNumber],
    ['Name', c.name],
    ['Centre', `${c.seat.centreName} (${c.seat.centreId})`],
    ['District', c.seat.district],
    ['Shift', `${c.seat.shift}  (${SHIFT_TIMES[c.seat.shift] ?? ''})`],
    ['Seat', String(c.seat.seatNo)],
    ['Accessibility', c.seat.scribeRoom ? 'Scribe room, ground floor' : c.seat.groundFloor ? 'Ground floor' : '-'],
  ];
  let y = 505;
  for (const [label, value] of rows) {
    page.drawText(label, { x: 24, y, size: 9, font, color: rgb(0.4, 0.4, 0.45) });
    page.drawText(value.slice(0, 60), { x: 110, y, size: 11, font: bold, color: ink });
    y -= 22;
  }

  const qr = await QRCode.toBuffer(c.verifyUrl, { type: 'png', errorCorrectionLevel: 'M', margin: 1, width: 180 });
  const qrImg = await doc.embedPng(qr);
  page.drawImage(qrImg, { x: 24, y: 140, width: 150, height: 150 });
  page.drawText('Scan to verify this card.', { x: 190, y: 250, size: 10, font: bold, color: ink });
  page.drawText('A replaced card shows as INVALID.', { x: 190, y: 234, size: 9, font, color: ink });

  const rules = [
    'Bring this card and a photo ID. Report 45 minutes before the shift.',
    'Only the latest version of this card is valid.',
  ];
  y = 100;
  for (const r of rules) {
    page.drawText(r, { x: 24, y, size: 8, font, color: rgb(0.35, 0.35, 0.4) });
    y -= 14;
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
