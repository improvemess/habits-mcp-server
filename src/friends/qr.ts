import qrcode from 'qrcode-generator';

/** A QR code as one SVG path (`M x y h1 v1 h-1z` per dark module), drawn client-side without markup. */
export interface QrPath {
  /** Modules per side, without the quiet zone (the page adds 4 modules around it). */
  size: number;
  path: string;
}

/** Encodes text (Byte mode, error correction M) as a QR code. Throws if it does not fit. */
export function toQrPath(text: string): QrPath {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const parts: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) {
        parts.push(`M${col} ${row}h1v1h-1z`);
      }
    }
  }
  return { size, path: parts.join('') };
}
