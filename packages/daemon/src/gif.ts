/**
 * Pure-TypeScript GIF89a encoder with a uniform 6x6x6 + grayscale 256-color
 * palette and variable-width LZW compression (zero external dependencies).
 */

export interface GifFrame {
  width: number;
  height: number;
  /** RGBA byte array of length width * height * 4. */
  rgba: Uint8Array;
  /** Delay in centiseconds (1/100 s), e.g. 50 = 500 ms. */
  delayCs: number;
}

function buildPalette(): Uint8Array {
  const pal = new Uint8Array(256 * 3);
  let idx = 0;
  // 6x6x6 RGB color cube (216 colors)
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        pal[idx++] = Math.round((r * 255) / 5);
        pal[idx++] = Math.round((g * 255) / 5);
        pal[idx++] = Math.round((b * 255) / 5);
      }
    }
  }
  // 40 grayscale shades for smooth UI text/borders
  for (let i = 0; i < 40; i++) {
    const v = Math.round((i * 255) / 39);
    pal[idx++] = v;
    pal[idx++] = v;
    pal[idx++] = v;
  }
  return pal;
}

const GLOBAL_PALETTE = buildPalette();

function quantizeRgba(rgba: Uint8Array, pixelCount: number): Uint8Array {
  const out = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const r = rgba[o] ?? 0;
    const g = rgba[o + 1] ?? 0;
    const b = rgba[o + 2] ?? 0;
    const ri = Math.round((r * 5) / 255);
    const gi = Math.round((g * 5) / 255);
    const bi = Math.round((b * 5) / 255);
    out[i] = ri * 36 + gi * 6 + bi;
  }
  return out;
}

function lzwEncode(indices: Uint8Array, minCodeSize = 8): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const bytes: number[] = [];

  let bitBuf = 0;
  let bitCount = 0;

  const emit = (code: number, size: number): void => {
    bitBuf |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  };

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let table = new Map<number, number>();

  const reset = (): void => {
    table = new Map<number, number>();
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  };

  emit(clearCode, codeSize);

  if (indices.length > 0) {
    let prefix = indices[0] ?? 0;
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i] ?? 0;
      const key = (prefix << 8) | k;
      const found = table.get(key);
      if (found !== undefined) {
        prefix = found;
      } else {
        emit(prefix, codeSize);
        if (nextCode < 4096) {
          table.set(key, nextCode++);
          if (nextCode > (1 << codeSize) && codeSize < 12) {
            codeSize++;
          }
        } else {
          emit(clearCode, codeSize);
          reset();
        }
        prefix = k;
      }
    }
    emit(prefix, codeSize);
  }

  emit(eoiCode, codeSize);
  if (bitCount > 0) {
    bytes.push(bitBuf & 0xff);
  }

  // Pack into GIF sub-blocks (max 255 bytes each) + 0x00 terminator
  const blocks: number[] = [minCodeSize];
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, Math.min(i + 255, bytes.length));
    blocks.push(chunk.length, ...chunk);
  }
  blocks.push(0);
  return new Uint8Array(blocks);
}

function u16le(n: number): [number, number] {
  return [n & 0xff, (n >> 8) & 0xff];
}

export function encodeGif(frames: readonly GifFrame[]): Uint8Array {
  if (frames.length === 0) {
    throw new Error("encodeGif requires at least one frame");
  }
  const first = frames[0]!;
  const width = first.width;
  const height = first.height;
  const chunks: Uint8Array[] = [];

  // Header + Logical Screen Descriptor (Global Color Table, 256 colors)
  chunks.push(
    new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      ...u16le(width),
      ...u16le(height),
      0xf7, // GCT flag=1, color res=7, sort=0, size=7 (256)
      0x00, // background color index
      0x00, // pixel aspect ratio
    ]),
  );
  chunks.push(GLOBAL_PALETTE);

  // NETSCAPE2.0 looping extension (infinite loop)
  chunks.push(
    new Uint8Array([
      0x21, 0xff, 0x0b,
      0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
      0x03, 0x01, 0x00, 0x00, 0x00,
    ]),
  );

  for (const frame of frames) {
    const delay = Math.max(2, Math.min(65535, Math.round(frame.delayCs)));
    // Graphic Control Extension
    chunks.push(
      new Uint8Array([
        0x21, 0xf9, 0x04,
        0x04, // dispose=1 (do not dispose)
        ...u16le(delay),
        0x00, // transparent index (unused)
        0x00,
      ]),
    );
    // Image Descriptor
    chunks.push(
      new Uint8Array([
        0x2c,
        0x00, 0x00, // left
        0x00, 0x00, // top
        ...u16le(frame.width),
        ...u16le(frame.height),
        0x00, // no local color table
      ]),
    );
    const indices = quantizeRgba(frame.rgba, frame.width * frame.height);
    chunks.push(lzwEncode(indices, 8));
  }

  // Trailer
  chunks.push(new Uint8Array([0x3b]));

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
