import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

const directory = new URL('../icons/', import.meta.url);
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(name, data = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(name, 4, 4, 'ascii');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// Signed distance to the pointer, in the same 36-unit square as the popup logo.
const vertices = [[8, 6], [30, 18], [20, 20], [25, 28], [20, 31], [15, 22], [10, 28]];
function pointerDistance(x, y) {
  let inside = false;
  let squared = Infinity;
  for (let i = 0; i < vertices.length; i++) {
    const [ax, ay] = vertices[i];
    const [bx, by] = vertices[(i + 1) % vertices.length];
    const dx = bx - ax, dy = by - ay;
    if ((ay > y) !== (by > y) && x < ax + (y - ay) * dx / dy) inside = !inside;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    squared = Math.min(squared, (x - ax - dx * t) ** 2 + (y - ay - dy * t) ** 2);
  }
  return Math.sqrt(squared) * (inside ? -1 : 1);
}

function raster(size) {
  const stride = size * 4 + 1;
  const pixels = Buffer.alloc(stride * size); // Filter byte 0 (None) at the start of each row.
  const samples = size <= 32 ? 12 : 6;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      let r = 0, g = 0, b = 0, coverage = 0;
      for (let j = 0; j < samples; j++) {
        for (let i = 0; i < samples; i++) {
          const x = (col + (i + 0.5) / samples) * 36 / size;
          const y = (row + (j + 0.5) / samples) * 36 / size;
          const cx = Math.max(0, Math.abs(x - 18) - 9);
          const cy = Math.max(0, Math.abs(y - 18) - 9);
          if (cx * cx + cy * cy > 81) continue;
          coverage++;
          const distance = pointerDistance(x, y);
          const mix = Math.max(0, Math.min(1, (x * .32 + y * .68 - 12) / 15));
          const red = 54 + 113 * mix, green = 218 - 79 * mix, blue = 254;
          if (distance <= 0) {
            const edge = distance > -.65 ? .46 : 0;
            r += red + (255 - red) * edge;
            g += green + (255 - green) * edge;
            b += blue;
          } else {
            const glow = .38 * Math.exp(-distance * distance / 14);
            r += 15 + (red - 15) * glow;
            g += 23 + (green - 23) * glow;
            b += 42 + (blue - 42) * glow;
          }
        }
      }
      if (!coverage) continue;
      const offset = row * stride + 1 + col * 4;
      pixels[offset] = Math.round(r / coverage);
      pixels[offset + 1] = Math.round(g / coverage);
      pixels[offset + 2] = Math.round(b / coverage);
      pixels[offset + 3] = Math.round(255 * coverage / (samples * samples));
    }
  }
  return pixels;
}

function png(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6; // Truecolor with alpha, standard compression/filter, no interlace.
  const pixels = raster(size);
  const data = deflateSync(pixels, { level: 9 });
  if (!inflateSync(data).equals(pixels)) throw new Error('PNG compression round trip failed');
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', data), chunk('IEND')]);
}

if (crc32(Buffer.from('123456789')) !== 0xcbf43926) throw new Error('CRC32 self-test failed');
mkdirSync(directory, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const name = 'icon-' + size + '.png';
  const bytes = png(size);
  writeFileSync(new URL(name, directory), bytes);
  console.log('Generated icons/' + name + ' (' + bytes.length + ' bytes)');
}
