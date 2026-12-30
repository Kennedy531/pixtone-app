// The sound format, for the browser. This mirrors src/pixtone/protocol.py,
// transmitter.py and receiver.py, which explain the design. Phones and the
// command-line version can send pictures to each other, so change them together.

import { fromValues, previewRow, toValues, valuesPerRow } from "./color.js";

export const SAMPLE_RATE = 48000;
export const SPEEDS = { fast: 5, normal: 10, robust: 20 }; // pixel length, 0.1 ms

const BLACK_HZ = 1800;
const WHITE_HZ = 3800;
const SYNC_HZ = 1200;
const CENTRE_HZ = (BLACK_HZ + WHITE_HZ) / 2;

const CHIRP_START_HZ = 1000;
const CHIRP_END_HZ = 4000;
const CHIRP_SAMPLES = 24000;
const GAP_SAMPLES = 2400;
const TAIL_SAMPLES = 4800;

const HEADER_TONES_HZ = [[1400, 2000], [2200, 2800], [3000, 3600]];
const HEADER_BYTES = 9;
const HEADER_BITS = HEADER_BYTES * 8;
const BIT_SAMPLES = 240;
const HEADER_SAMPLES = HEADER_BITS * BIT_SAMPLES * HEADER_TONES_HZ.length;
const HEADER_OFFSET = CHIRP_SAMPLES + GAP_SAMPLES;
const ROWS_OFFSET = HEADER_OFFSET + HEADER_SAMPLES + GAP_SAMPLES;

const SYNC_SAMPLES = 240;
const PORCH_SAMPLES = 96;

const MAX_SIDE = 1024;
const VERSION = 1;
const MODE_GREY = 1;
const MODE_COLOR = 2;

const CHIRP_THRESHOLD = 0.15;
const MAX_CLOCK_ERROR = 600e-6;
const TWO_PI = 2 * Math.PI;

// ---------------------------------------------------------------- header

export function makeHeader(width, height, color, pixelTenthsMs) {
  const sideOk = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_SIDE;
  if (!sideOk(width) || !sideOk(height)) throw new Error("bad picture size");
  if (!(pixelTenthsMs >= 1 && pixelTenthsMs <= 255)) throw new Error("bad pixel length");
  const pixelSamples = (pixelTenthsMs * SAMPLE_RATE) / 10000;
  const tonesPerRow = valuesPerRow(width, color);
  const rowSamples = SYNC_SAMPLES + PORCH_SAMPLES + roundHalfEven(tonesPerRow * pixelSamples);
  const totalSamples = ROWS_OFFSET + height * rowSamples + TAIL_SAMPLES;
  // Extra audio to wait for in case the sender's clock runs slow.
  const slack = roundHalfEven(totalSamples * MAX_CLOCK_ERROR) + SAMPLE_RATE / 50;
  return {
    width, height, color, pixelTenthsMs, pixelSamples, tonesPerRow, rowSamples, totalSamples, slack,
  };
}

function headerToBits(header) {
  const bytes = new Uint8Array(HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, VERSION);
  view.setUint8(1, header.color ? MODE_COLOR : MODE_GREY);
  view.setUint16(2, header.width);
  view.setUint16(4, header.height);
  view.setUint8(6, header.pixelTenthsMs);
  view.setUint16(7, checksum(bytes.subarray(0, 7)));
  return Array.from({ length: HEADER_BITS }, (_, i) => (bytes[i >> 3] >> (7 - (i & 7))) & 1);
}

function headerFromBits(bits) {
  const bytes = new Uint8Array(HEADER_BYTES);
  bits.forEach((bit, i) => { bytes[i >> 3] |= bit << (7 - (i & 7)); });
  const view = new DataView(bytes.buffer);
  if (checksum(bytes.subarray(0, 7)) !== view.getUint16(7)) return null;
  const mode = view.getUint8(1);
  if (view.getUint8(0) !== VERSION || (mode !== MODE_GREY && mode !== MODE_COLOR)) return null;
  try {
    return makeHeader(view.getUint16(2), view.getUint16(4), mode === MODE_COLOR, view.getUint8(6));
  } catch {
    return null;
  }
}

function checksum(bytes) { // CRC-16/CCITT
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

function roundHalfEven(x) { // same rounding as Python
  const floor = Math.floor(x);
  if (x - floor !== 0.5) return Math.round(x);
  return floor % 2 === 0 ? floor : floor + 1;
}

// ----------------------------------------------------------- transmitter

function chirp() {
  const wave = new Float64Array(CHIRP_SAMPLES);
  const slope = (CHIRP_END_HZ - CHIRP_START_HZ) / (CHIRP_SAMPLES / SAMPLE_RATE);
  const fade = 480;
  for (let i = 0; i < CHIRP_SAMPLES; i++) {
    const t = i / SAMPLE_RATE;
    const edge = Math.min(i, CHIRP_SAMPLES - 1 - i);
    const level = edge < fade ? Math.sin((Math.PI / 2) * (edge / (fade - 1))) ** 2 : 1;
    wave[i] = level * Math.sin(TWO_PI * (CHIRP_START_HZ * t + (slope * t * t) / 2));
  }
  return wave;
}

/** Turn a picture (described in color.js) into audio samples. */
export function encode(picture, speed = "normal") {
  const header = makeHeader(picture.width, picture.height, picture.color, SPEEDS[speed]);
  const values = toValues(picture);
  const out = new Float32Array(header.totalSamples);
  out.set(chirp());

  let position = HEADER_OFFSET;
  let phase = 0;
  const tone = (hz, samples) => {
    for (let i = 0; i < samples; i++) {
      phase = (phase + (TWO_PI * hz) / SAMPLE_RATE) % TWO_PI;
      out[position++] = Math.sin(phase);
    }
  };
  const fadeOut = () => {
    for (let i = 0; i < 96; i++) out[position - 1 - i] *= i / 95;
  };

  const bits = headerToBits(header);
  for (const pair of HEADER_TONES_HZ) for (const bit of bits) tone(pair[bit], BIT_SAMPLES);
  fadeOut();

  position = ROWS_OFFSET;
  phase = 0;
  for (let row = 0; row < header.height; row++) {
    const rowEnd = position + header.rowSamples;
    tone(SYNC_HZ, SYNC_SAMPLES);
    tone(BLACK_HZ, PORCH_SAMPLES);
    const start = position;
    const count = header.tonesPerRow;
    for (let x = 0; x < count; x++) {
      const end = x === count - 1 ? rowEnd : start + Math.ceil((x + 1) * header.pixelSamples);
      const level = values[row * count + x] / 255;
      tone(BLACK_HZ + level * (WHITE_HZ - BLACK_HZ), end - position);
    }
  }
  fadeOut();
  return out;
}

// -------------------------------------------------------------- receiver

/**
 * Finds and decodes pictures in audio that arrives in pieces. Calls:
 *   onStart({width, height, color})   a picture has been found
 *   onRow(row, pixels, progress)      a first version of one row, once heard
 *   onPicture({width, height, color, pixels, rows})   the finished picture
 */
export class Receiver {
  constructor({ onStart, onRow, onPicture }) {
    this.onStart = onStart;
    this.onRow = onRow;
    this.onPicture = onPicture;
    this.waiting = new Float32Array(0);
    this.searched = 0;
    this.picture = null;
  }

  feed(samples) {
    while (samples.length > 0) {
      if (!this.picture) {
        this.waiting = concat(this.waiting, samples);
        samples = this.#search();
      }
      if (this.picture) {
        samples = this.picture.add(samples);
        if (this.picture.full) this.finish();
      }
    }
  }

  /** Finish now, keeping whatever has been heard of the current picture. */
  finish() {
    if (!this.picture) return;
    const result = this.picture.decode();
    this.picture = null;
    this.onPicture?.(result);
  }

  // Returns the audio that belongs to the picture, if one was found.
  #search() {
    const nothing = new Float32Array(0);
    if (this.waiting.length - this.searched < SAMPLE_RATE / 2) return nothing;
    for (const start of findChirps(this.waiting)) {
      const header = readHeader(this.waiting, start + HEADER_OFFSET);
      if (!header) continue;
      const rest = this.waiting.slice(start);
      this.waiting = nothing;
      this.searched = 0;
      this.picture = new IncomingPicture(header, this.onRow);
      const { width, height, color } = header;
      this.onStart?.({ width, height, color });
      return rest;
    }
    this.waiting = this.waiting.slice(-(ROWS_OFFSET + SAMPLE_RATE / 2));
    this.searched = this.waiting.length;
    return nothing;
  }
}

class IncomingPicture {
  constructor(header, onRow) {
    this.header = header;
    this.onRow = onRow;
    this.needed = header.totalSamples + header.slack;
    this.audio = new Float32Array(this.needed);
    this.heard = 0;
    // The audio shifted so the pixel band is centred on 0 Hz, and filtered.
    this.re = new Float32Array(this.needed);
    this.im = new Float32Array(this.needed);
    this.filtered = 0;
    this.previewed = 0;
    this.preview = new Uint8Array(header.tonesPerRow * header.height);
  }

  get full() {
    return this.heard === this.needed;
  }

  /** Take what this picture needs and return the rest. */
  add(samples) {
    const used = Math.min(samples.length, this.needed - this.heard);
    this.audio.set(samples.subarray(0, used), this.heard);
    this.heard += used;
    this.#filterUpTo(this.heard - BASEBAND.half);

    const { header } = this;
    while (this.previewed < header.height) {
      const start = ROWS_OFFSET + this.previewed * header.rowSamples;
      if (start + header.rowSamples > this.filtered) break;
      const row = this.previewed++;
      readRow(this.re, this.im, start, header, rowOf(this.preview, row, header));
      this.onRow?.(row, previewRow(this.preview, header.width, row, header.color),
        this.previewed / header.height);
    }
    return samples.subarray(used);
  }

  decode() {
    this.#filterUpTo(this.needed);
    const { header, re, im } = this;
    const { width, height, color } = header;
    const values = new Uint8Array(header.tonesPerRow * height);
    const starts = findRows(re, im, header);
    let rows = 0;
    while (rows < height
           && starts[rows] + header.rowSamples <= this.heard + TAIL_SAMPLES / 2) {
      readRow(re, im, starts[rows], header, rowOf(values, rows, header));
      rows++;
    }
    // Rows that were never heard stay black.
    const pixels = new Uint8Array((color ? 3 : 1) * width * height);
    if (rows > 0) pixels.set(fromValues(values, width, rows, color));
    return { width, height, color, pixels, rows };
  }

  #filterUpTo(end) {
    const { taps, half, cos, sin, period } = BASEBAND;
    const { audio, needed } = this;
    for (let i = this.filtered; i < end; i++) {
      let re = 0;
      let im = 0;
      const first = Math.max(0, i - half);
      const last = Math.min(needed - 1, i + half);
      for (let j = first, k = first % period; j <= last; j++) {
        const value = audio[j] * taps[j - i + half];
        re += value * cos[k];
        im -= value * sin[k];
        if (++k === period) k = 0;
      }
      this.re[i] = re;
      this.im[i] = im;
    }
    this.filtered = Math.max(this.filtered, end);
  }
}

const BASEBAND = (() => {
  const period = SAMPLE_RATE / 400; // the centre tone repeats exactly after this
  const angle = (i) => (TWO_PI * CENTRE_HZ * i) / SAMPLE_RATE;
  return {
    taps: lowPass(129, CENTRE_HZ - SYNC_HZ + 700),
    half: 64,
    period,
    cos: Float64Array.from({ length: period }, (_, i) => Math.cos(angle(i))),
    sin: Float64Array.from({ length: period }, (_, i) => Math.sin(angle(i))),
  };
})();

// Candidate tones every value is compared with. They run slightly past black
// and white so that those are not biased inwards.
const TONE_STEP = 25;
const FIRST_TONE = BLACK_HZ - 4 * TONE_STEP;
const TONES = (WHITE_HZ - BLACK_HZ) / TONE_STEP + 9;
const probeCache = new Map();

function probes(length) {
  if (!probeCache.has(length)) {
    const cos = new Float64Array(TONES * length);
    const sin = new Float64Array(TONES * length);
    for (let tone = 0; tone < TONES; tone++) {
      const hz = FIRST_TONE + tone * TONE_STEP - CENTRE_HZ;
      for (let i = 0; i < length; i++) {
        cos[tone * length + i] = Math.cos((TWO_PI * hz * i) / SAMPLE_RATE);
        sin[tone * length + i] = Math.sin((TWO_PI * hz * i) / SAMPLE_RATE);
      }
    }
    probeCache.set(length, { cos, sin });
  }
  return probeCache.get(length);
}

function rowOf(values, row, { tonesPerRow }) {
  return values.subarray(row * tonesPerRow, (row + 1) * tonesPerRow);
}

function readRow(re, im, rowStart, header, out) {
  const length = Math.floor(header.pixelSamples);
  const { cos, sin } = probes(length);
  const scores = new Float64Array(TONES);
  for (let x = 0; x < header.tonesPerRow; x++) {
    const start = rowStart + SYNC_SAMPLES + PORCH_SAMPLES + roundHalfEven(x * header.pixelSamples);
    let best = 0;
    for (let tone = 0, k = 0; tone < TONES; tone++) {
      let a = 0;
      let b = 0;
      for (let i = start; i < start + length; i++, k++) {
        a += re[i] * cos[k] + im[i] * sin[k];
        b += im[i] * cos[k] - re[i] * sin[k];
      }
      scores[tone] = Math.sqrt(a * a + b * b);
      if (scores[tone] > scores[best]) best = tone;
    }
    // Fit a curve through the best tone and its neighbours for a finer answer.
    const i = Math.min(Math.max(best, 1), TONES - 2);
    const curve = scores[i - 1] - 2 * scores[i] + scores[i + 1];
    const shift = curve < 0 ? (0.5 * (scores[i - 1] - scores[i + 1])) / curve : 0;
    const hz = FIRST_TONE + TONE_STEP * (i + Math.min(1, Math.max(-1, shift)));
    const level = (hz - BLACK_HZ) / (WHITE_HZ - BLACK_HZ);
    out[x] = Math.round(255 * Math.min(1, Math.max(0, level)));
  }
}

function findRows(re, im, header) {
  const n = SYNC_SAMPLES;
  const strength = syncStrength(re, im);
  const at = (i) => strength[Math.min(strength.length - 1, Math.max(0, i))];
  const nominal = Array.from({ length: header.height },
    (_, row) => ROWS_OFFSET + row * header.rowSamples);

  // Coarse search over clock error and starting offset, using every row at once.
  const step = Math.min(8 / nominal[nominal.length - 1], MAX_CLOCK_ERROR / 4);
  let best = { score: -1, clock: 0, shift: 0 };
  for (let clock = -MAX_CLOCK_ERROR; clock < MAX_CLOCK_ERROR + step; clock += step) {
    for (let shift = -48; shift <= 48; shift += 4) {
      let score = 0;
      for (const start of nominal) score += at(Math.round(start * (1 + clock)) + shift);
      if (score > best.score) best = { score, clock, shift };
    }
  }

  // Fine fit: a straight line through each row's own peak, favouring clear ones.
  const rough = nominal.map((start) => start * (1 + best.clock) + best.shift);
  const points = rough.map((start) => {
    let peak = { offset: 0, value: -1 };
    for (let offset = -24; offset <= 24; offset++) {
      const value = at(Math.round(start) + offset);
      if (value > peak.value) peak = { offset, value };
    }
    return { offset: peak.offset, weight: peak.value ** 8 };
  });
  const correction = fitLine(nominal, points, header.height >= 8);
  const last = re.length - header.rowSamples - n;
  return rough.map((start, row) =>
    Math.min(last, Math.max(0, Math.round(start + correction(nominal[row])))));
}

function fitLine(xs, points, sloped) {
  let total = 1e-30;
  let meanX = 0;
  let meanY = 0;
  points.forEach(({ offset, weight }, i) => {
    total += weight;
    meanX += weight * xs[i];
    meanY += weight * offset;
  });
  meanX /= total;
  meanY /= total;
  let xx = 1e-30;
  let xy = 0;
  points.forEach(({ offset, weight }, i) => {
    xx += weight * (xs[i] - meanX) ** 2;
    xy += weight * (xs[i] - meanX) * (offset - meanY);
  });
  const slope = sloped ? xy / xx : 0;
  return (x) => meanY + slope * (x - meanX);
}

/** How purely the sync tone fills the samples from each position onwards. */
function syncStrength(re, im) {
  const n = SYNC_SAMPLES;
  const period = 30; // the sync tone, relative to the centre, repeats after this
  const angle = (i) => (TWO_PI * (SYNC_HZ - CENTRE_HZ) * i) / SAMPLE_RATE;
  const cos = Float64Array.from({ length: period }, (_, i) => Math.cos(angle(i)));
  const sin = Float64Array.from({ length: period }, (_, i) => Math.sin(angle(i)));
  const strength = new Float32Array(re.length - n);
  let a = 0;
  let b = 0;
  let energy = 0;
  // n is a multiple of the period, so samples entering and leaving share a phase.
  for (let i = 0; i < re.length; i++) {
    const c = cos[i % period];
    const s = sin[i % period];
    const old = i - n;
    const oldRe = old >= 0 ? re[old] : 0;
    const oldIm = old >= 0 ? im[old] : 0;
    a += (re[i] - oldRe) * c + (im[i] - oldIm) * s;
    b += (im[i] - oldIm) * c - (re[i] - oldRe) * s;
    energy += re[i] ** 2 + im[i] ** 2 - oldRe ** 2 - oldIm ** 2;
    if (old >= 0) strength[old] = Math.sqrt((a * a + b * b) / (n * Math.max(energy, 0) + 1e-9));
  }
  return strength;
}

function readHeader(audio, start) {
  if (start + HEADER_SAMPLES > audio.length) return null;
  const votes = HEADER_TONES_HZ.map(([zero, one], copy) =>
    Array.from({ length: HEADER_BITS }, (_, bit) => {
      const from = start + (copy * HEADER_BITS + bit) * BIT_SAMPLES;
      const low = toneLevel(audio, from, zero);
      const high = toneLevel(audio, from, one);
      return (high - low) / (high + low + 1e-12);
    }));
  // Combining all copies usually works best; one clean copy is also enough.
  const combined = votes[0].map((_, bit) => votes[0][bit] + votes[1][bit] + votes[2][bit]);
  for (const vote of [combined, ...votes]) {
    const header = headerFromBits(vote.map((v) => (v > 0 ? 1 : 0)));
    if (header) return header;
  }
  return null;
}

function toneLevel(audio, start, hz) {
  let a = 0;
  let b = 0;
  for (let i = 0; i < BIT_SAMPLES; i++) {
    const angle = (TWO_PI * hz * i) / SAMPLE_RATE;
    a += audio[start + i] * Math.cos(angle);
    b += audio[start + i] * Math.sin(angle);
  }
  return Math.hypot(a, b);
}

/** Likely chirp positions, earliest first. */
function findChirps(audio) {
  const positions = audio.length - CHIRP_SAMPLES + 1;
  if (positions < 1) return [];
  let size = 1;
  while (size < audio.length + 513) size *= 2;
  const kernel = chirpKernel(size);

  // Keep only the chirp's band, then slide the chirp along it.
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(audio);
  fft(re, im);
  for (let i = 0; i < size; i++) {
    re[i] *= kernel.band[i];
    im[i] *= kernel.band[i];
  }
  const matchRe = new Float64Array(size);
  const matchIm = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    matchRe[i] = re[i] * kernel.re[i] + im[i] * kernel.im[i];
    matchIm[i] = im[i] * kernel.re[i] - re[i] * kernel.im[i];
  }
  inverseFft(re, im);
  inverseFft(matchRe, matchIm);

  const score = new Float64Array(positions);
  let energy = 0;
  for (let i = 0; i < CHIRP_SAMPLES - 1; i++) energy += re[i] ** 2;
  for (let i = 0; i < positions; i++) {
    energy += re[i + CHIRP_SAMPLES - 1] ** 2;
    const match = Math.hypot(matchRe[i], matchIm[i]);
    score[i] = match / (Math.sqrt(Math.max(energy, 0)) * kernel.norm + 1e-6);
    energy -= re[i] ** 2;
  }

  // The highest peaks, at least a quarter of a second apart.
  const peaks = [];
  for (let i = 0; i < positions; i++) {
    const isPeak = score[i] >= CHIRP_THRESHOLD
      && !(score[i - 1] > score[i]) && !(score[i + 1] >= score[i]);
    if (isPeak) peaks.push(i);
  }
  peaks.sort((a, b) => score[b] - score[a]);
  const kept = [];
  for (const peak of peaks) {
    if (kept.every((other) => Math.abs(other - peak) >= SAMPLE_RATE / 4)) kept.push(peak);
  }
  return kept.sort((a, b) => a - b);
}

let savedKernel = null;

function chirpKernel(size) {
  if (savedKernel?.size === size) return savedKernel;
  const wave = chirp();
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(wave);
  fft(re, im);
  for (let i = 0; i < size; i++) { // keep positive frequencies only, doubled
    const gain = i > 0 && i < size / 2 ? 2 : 0;
    re[i] *= gain;
    im[i] *= gain;
  }

  // Band-pass filter centred on sample 0, so it adds no delay and its spectrum
  // is purely real.
  const high = lowPass(513, CHIRP_END_HZ + 100);
  const low = lowPass(513, CHIRP_START_HZ - 100);
  const band = new Float64Array(size);
  high.forEach((value, i) => { band[(i - 256 + size) % size] = value - low[i]; });
  fft(band, new Float64Array(size));

  savedKernel = { size, re, im, band, norm: Math.sqrt(wave.reduce((sum, v) => sum + v * v, 0)) };
  return savedKernel;
}

// --------------------------------------------------------------- helpers

function concat(a, b) {
  const out = new Float32Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Low-pass filter taps (windowed sinc, Hamming window). */
function lowPass(length, cutoffHz) {
  const middle = (length - 1) / 2;
  const taps = Float64Array.from({ length }, (_, i) => {
    const x = (2 * cutoffHz * (i - middle)) / SAMPLE_RATE;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    return sinc * (0.54 - 0.46 * Math.cos((TWO_PI * i) / (length - 1)));
  });
  const sum = taps.reduce((a, b) => a + b, 0);
  return taps.map((tap) => tap / sum);
}

/** In-place FFT. The length must be a power of two. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  const { cos, sin } = twiddles(n);
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const stride = n / size;
    for (let start = 0; start < n; start += size) {
      for (let i = start, k = 0; i < start + half; i++, k += stride) {
        const j = i + half;
        const a = re[j] * cos[k] + im[j] * sin[k];
        const b = im[j] * cos[k] - re[j] * sin[k];
        re[j] = re[i] - a;
        im[j] = im[i] - b;
        re[i] += a;
        im[i] += b;
      }
    }
  }
}

function inverseFft(re, im) {
  fft(im, re); // swapping the parts reverses the direction
  for (let i = 0; i < re.length; i++) {
    re[i] /= re.length;
    im[i] /= re.length;
  }
}

let savedTwiddles = null;

function twiddles(n) {
  if (savedTwiddles?.n !== n) {
    const angle = (i) => (TWO_PI * i) / n;
    savedTwiddles = {
      n,
      cos: Float64Array.from({ length: n / 2 }, (_, i) => Math.cos(angle(i))),
      sin: Float64Array.from({ length: n / 2 }, (_, i) => Math.sin(angle(i))),
    };
  }
  return savedTwiddles;
}
