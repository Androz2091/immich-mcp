/** An uncompressed picture: three bytes (red, green, blue) per pixel, row by row. */
export interface Picture {
  width: number;
  height: number;
  rgb: Uint8Array;
}

/** Reads the PPM that ffmpeg writes: a line each for the format, the size and the depth. */
export function parsePpm(data: Uint8Array): Picture | undefined {
  const header = /^P6\n(\d+) (\d+)\n255\n/.exec(
    Buffer.from(data.subarray(0, 32)).toString("latin1"),
  );
  if (!header) return undefined;
  const [width, height] = [Number(header[1]), Number(header[2])];
  const rgb = data.subarray(header[0].length, header[0].length + width * height * 3);
  return rgb.length === width * height * 3 ? { width, height, rgb } : undefined;
}

/** White lines between the pictures of a sheet, in pixels. */
const GAP = 6;

/** Pictures side by side in one, in reading order, on a grid as square as it gets. */
export function sheet(pictures: Picture[]): Picture {
  const columns = Math.ceil(Math.sqrt(pictures.length));
  const rows = Math.ceil(pictures.length / columns);
  const cellWidth = Math.max(...pictures.map((picture) => picture.width));
  const cellHeight = Math.max(...pictures.map((picture) => picture.height));
  const width = columns * (cellWidth + GAP) - GAP;
  const height = rows * (cellHeight + GAP) - GAP;
  const rgb = new Uint8Array(width * height * 3).fill(255);
  pictures.forEach((picture, index) => {
    const left = (index % columns) * (cellWidth + GAP);
    const top = Math.floor(index / columns) * (cellHeight + GAP);
    for (let y = 0; y < picture.height; y++) {
      const row = picture.rgb.subarray(y * picture.width * 3, (y + 1) * picture.width * 3);
      rgb.set(row, ((top + y) * width + left) * 3);
    }
  });
  return { width, height, rgb };
}

/**
 * The characters of a time, 5 by 7 pixels, a byte per row. Drawn here rather than by ffmpeg, which
 * needs a font for it and is often built without.
 */
const GLYPHS: Record<string, number[]> = {
  "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  "2": [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  "3": [0b11111, 0b00010, 0b00100, 0b00010, 0b00001, 0b10001, 0b01110],
  "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  "6": [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  ":": [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
  ".": [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00100, 0b00100],
};
const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;

/** Writes a time in the top left corner, white on black. Changes the picture it is given. */
export function drawTime(picture: Picture, time: string): void {
  // Readable at the size the picture has, and never most of it.
  const dot = Math.max(2, Math.round(Math.max(picture.width, picture.height) / 170));
  const paint = (left: number, top: number, width: number, height: number, value: number) => {
    const right = Math.min(left + width, picture.width);
    for (let y = top; y < Math.min(top + height, picture.height); y++) {
      if (left < right) {
        picture.rgb.fill(value, (y * picture.width + left) * 3, (y * picture.width + right) * 3);
      }
    }
  };
  const advance = GLYPH_WIDTH + 1;
  paint(0, 0, (time.length * advance + 3) * dot, (GLYPH_HEIGHT + 4) * dot, 0);
  [...time].forEach((character, index) => {
    (GLYPHS[character] ?? []).forEach((bits, row) => {
      for (let column = 0; column < GLYPH_WIDTH; column++) {
        if (!(bits & (1 << (GLYPH_WIDTH - 1 - column)))) continue;
        paint((2 + index * advance + column) * dot, (2 + row) * dot, dot, dot, 255);
      }
    });
  });
}
