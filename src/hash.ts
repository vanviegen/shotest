/**
 * Content-addressed screenshot names.
 *
 * A screenshot is named by a hash of its decoded pixels (plus dimensions), not
 * of its encoded bytes. That keeps the name stable across encoders: the PNG a
 * test writes and the lossless WebP a baseline is later recompressed to carry
 * the same pixels, so they carry the same name. It also dedupes: two steps —
 * or two tests — that produce identical frames share a single pool file.
 *
 * 16 hex chars = 64 bits. Screenshot pools count in the thousands, where the
 * birthday bound puts an accidental collision around 1 in 10^12 — and a
 * collision would only merge two frames that were then reviewed as one.
 */

import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const IMAGE_HASH_LENGTH = 16;

/** Matches pool files derived from an image hash (images and HTML snapshots). */
export const POOL_FILE_RE = /^([0-9a-f]{16})\.(png|webp|body\.html|head\.html)$/;

/** An image's decoded pixels, rows top to bottom, `channels` bytes per pixel. */
export interface Pixels {
    data: Buffer;
    width: number;
    height: number;
    channels: number;
}

export async function decodePixels(input: Buffer | string): Promise<Pixels> {
    const { data, info } = await sharp(input).raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: info.channels };
}

export function hashPixels(pixels: Pixels): string {
    return createHash('sha256')
        .update(`${pixels.width}x${pixels.height}:`)
        .update(pixels.data)
        .digest('hex')
        .slice(0, IMAGE_HASH_LENGTH);
}

export function encodePng(pixels: Pixels): Promise<Buffer> {
    const { width, height, channels } = pixels;
    return sharp(pixels.data, { raw: { width, height, channels: channels as 3 | 4 } }).png().toBuffer();
}

export type Box = { x: number; y: number; width: number; height: number };

/** The pixels within `box`. */
export function cropPixels(pixels: Pixels, box: Box): Pixels {
    const rowBytes = pixels.width * pixels.channels;
    const rows: Buffer[] = [];
    for (let y = box.y; y < box.y + box.height; y++) {
        const start = y * rowBytes + box.x * pixels.channels;
        rows.push(pixels.data.subarray(start, start + box.width * pixels.channels));
    }
    return { data: Buffer.concat(rows), width: box.width, height: box.height, channels: pixels.channels };
}

/** The image that tiles, each placed at its box, cover exactly: cropPixels undone. */
export function composePixels(tiles: Array<Box & { pixels: Pixels }>): Pixels {
    const width = Math.max(...tiles.map((tile) => tile.x + tile.width));
    const height = Math.max(...tiles.map((tile) => tile.y + tile.height));
    const channels = tiles[0].pixels.channels;
    const data = Buffer.alloc(width * height * channels);
    for (const tile of tiles) {
        const tileRow = tile.width * channels;
        for (let y = 0; y < tile.height; y++) {
            tile.pixels.data.copy(data, ((tile.y + y) * width + tile.x) * channels, y * tileRow, (y + 1) * tileRow);
        }
    }
    return { data, width, height, channels };
}

/**
 * Where two same-sized images differ: the bounding box of the differing
 * pixels (in image pixels, with the image width for scaling), `false` when
 * they are identical, `null` when their dimensions differ.
 */
export async function diffImageBox(a: Buffer, b: Buffer): Promise<{ x: number; y: number; width: number; height: number; imageWidth: number } | false | null> {
    const [ia, ib] = await Promise.all([a, b].map((buf) => sharp(buf).raw().toBuffer({ resolveWithObject: true })));
    if (ia.info.width !== ib.info.width || ia.info.height !== ib.info.height || ia.info.channels !== ib.info.channels) return null;
    const { width, height, channels } = ia.info;
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
        const row = y * width * channels;
        for (let x = 0; x < width; x++) {
            const offset = row + x * channels;
            for (let c = 0; c < channels; c++) {
                if (ia.data[offset + c] !== ib.data[offset + c]) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                    break;
                }
            }
        }
    }
    if (maxX < 0) return false;
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, imageWidth: width };
}
