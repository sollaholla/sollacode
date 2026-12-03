// Compact bitmap lettering stays readable when Windows downsizes the tray icon.
const glyphs: Readonly<Record<string, string>> = {
  "0": "111101101101111",
  "1": "010110010010111",
  "2": "111001111100111",
  "3": "111001111001111",
  "4": "101101111001001",
  "5": "111100111001111",
  "6": "111100111101111",
  "7": "111001010010010",
  "8": "111101111101111",
  "9": "111101111001111",
  "+": "000010111010000",
};

export const NOTIFICATION_BADGE_ICON_SIZE = 32;

/** Draw on a Windows icon's BGRA bitmap. With no base image this is a taskbar overlay. */
export function drawNotificationBadge(count: number, base?: Buffer): Buffer {
  const size = NOTIFICATION_BADGE_ICON_SIZE;
  const bitmap =
    base?.length === size * size * 4 ? Buffer.from(base) : Buffer.alloc(size * size * 4);
  if (count <= 0) return bitmap;

  const label = count > 99 ? "99+" : String(count);
  const scale = 2;
  const textWidth = (label.length * 4 - 1) * scale;
  const height = 18;
  const width = Math.max(height, textWidth + 8);
  const left = base ? size - width : Math.floor((size - width) / 2);
  const top = base ? size - height : Math.floor((size - height) / 2);
  const radius = height / 2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x + 0.5 - Math.min(width - radius, Math.max(radius, x + 0.5));
      const dy = y + 0.5 - radius;
      if (dx * dx + dy * dy < radius * radius) {
        bitmap.writeUInt32LE(0xffd62848, ((top + y) * size + left + x) * 4);
      }
    }
  }
  const textLeft = left + Math.floor((width - textWidth) / 2);
  const textTop = top + (height - 5 * scale) / 2;
  for (const [index, character] of [...label].entries()) {
    const glyph = glyphs[character];
    if (!glyph) continue;
    for (let y = 0; y < 5 * scale; y += 1) {
      for (let x = 0; x < 3 * scale; x += 1) {
        if (glyph[Math.floor(y / scale) * 3 + Math.floor(x / scale)] === "1") {
          bitmap.writeUInt32LE(
            0xffffffff,
            ((textTop + y) * size + textLeft + index * 4 * scale + x) * 4,
          );
        }
      }
    }
  }
  return bitmap;
}
