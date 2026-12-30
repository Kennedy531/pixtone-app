// Splits a picture into the values that are sent, and puts it back together.
// This mirrors src/pixtone/color.py, which explains the layout.
//
// A picture is {width, height, color, pixels}. The pixels run from 0 to 255:
// one per pixel for greyscale, or red, green and blue in turn for color.

const NEUTRAL = 128;
const SPECK = 8;

export function valuesPerRow(width, color) {
  return color ? width + Math.ceil(width / 2) : width;
}

/** One value per tone, row by row. */
export function toValues({ width, height, color, pixels }) {
  if (!color) return pixels;
  const perRow = valuesPerRow(width, true);
  const values = new Float32Array(perRow * height);
  const at = (x, y) => 3 * (Math.min(y, height - 1) * width + Math.min(x, width - 1));
  const brightness = (i) => 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
  for (let row = 0; row < height; row++) {
    for (let x = 0; x < width; x++) values[row * perRow + x] = brightness(at(x, row));

    // Even rows carry the blue difference, odd rows the red one, each averaged
    // over a block of 2 x 2 pixels.
    const [channel, scale] = row % 2 === 0 ? [2, 1.772] : [0, 1.402];
    const top = row - (row % 2);
    for (let x = 0; x < width; x += 2) {
      let sum = 0;
      for (const i of [at(x, top), at(x + 1, top), at(x, top + 1), at(x + 1, top + 1)]) {
        sum += (pixels[i + channel] - brightness(i)) / scale;
      }
      values[row * perRow + width + x / 2] = NEUTRAL + sum / 4;
    }
  }
  return values;
}

/** Turn received values back into pixels. */
export function fromValues(values, width, height, color) {
  if (!color) return Uint8Array.from(values.subarray(0, width * height));
  const perRow = valuesPerRow(width, true);
  const plane = (firstRow) => {
    const rows = [];
    for (let row = firstRow; row < height; row += 2) {
      rows.push(values.subarray(row * perRow + width, (row + 1) * perRow));
    }
    return rows;
  };
  const blue = removeSpecks(plane(0));
  const red = removeSpecks(plane(1));
  if (red.length === 0) red.push(new Float32Array(perRow - width).fill(NEUTRAL));

  const pixels = new Uint8Array(3 * width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      setPixel(pixels, 3 * (y * width + x), values[y * perRow + x],
        blend(blue, x, y), blend(red, x, y));
    }
  }
  return pixels;
}

/** A quick version of one row, for showing a picture while it arrives. */
export function previewRow(values, width, row, color) {
  const perRow = valuesPerRow(width, color);
  const from = row * perRow;
  if (!color) return values.slice(from, from + width);
  const pixels = new Uint8Array(3 * width);
  const blueRow = row - (row % 2);
  const redRow = row % 2 === 1 ? row : row - 1; // the last one heard
  for (let x = 0; x < width; x++) {
    const i = width + (x >> 1);
    setPixel(pixels, 3 * x, values[from + x], values[blueRow * perRow + i],
      redRow < 0 ? NEUTRAL : values[redRow * perRow + i]);
  }
  return pixels;
}

function setPixel(pixels, at, y, blueDifference, redDifference) {
  const red = y + 1.402 * (redDifference - NEUTRAL);
  const blue = y + 1.772 * (blueDifference - NEUTRAL);
  const green = (y - 0.299 * red - 0.114 * blue) / 0.587;
  pixels[at] = toByte(red);
  pixels[at + 1] = toByte(green);
  pixels[at + 2] = toByte(blue);
}

function toByte(value) {
  return Math.round(Math.min(255, Math.max(0, value)));
}

/** Read a half-size plane at a full-size position, blending between blocks. */
function blend(rows, x, y) {
  const place = (position, size) => {
    const p = Math.min(size - 1, Math.max(0, (position - 0.5) / 2));
    const before = Math.floor(p);
    return [before, Math.min(before + 1, size - 1), p - before];
  };
  const [top, bottom, down] = place(y, rows.length);
  const [left, right, across] = place(x, rows[0].length);
  const mix = (row) => row[left] * (1 - across) + row[right] * across;
  return mix(rows[top]) * (1 - down) + mix(rows[bottom]) * down;
}

/** Replace values that stand out from their neighbours with the middle one. */
function removeSpecks(rows) {
  return rows.map((row, y) => Float32Array.from(row, (value, x) => {
    const around = [];
    for (let dy = -1; dy <= 1; dy++) {
      const line = rows[Math.min(rows.length - 1, Math.max(0, y + dy))];
      for (let dx = -1; dx <= 1; dx++) {
        around.push(line[Math.min(line.length - 1, Math.max(0, x + dx))]);
      }
    }
    const middle = around.sort((a, b) => a - b)[4];
    return Math.abs(value - middle) > SPECK ? middle : value;
  }));
}
