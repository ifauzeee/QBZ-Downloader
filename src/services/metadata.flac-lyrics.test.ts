import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MetadataService } from './metadata.js';
import type { LyricsResult } from '../types/qobuz.js';

vi.mock('../utils/logger.js', () => ({
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type LyricsWriter = { writeFlacLyricsDirect(filePath: string, lyrics: LyricsResult): void };

const VENDOR = 'reference libFLAC 1.4.3';

function blockHeader(type: number, last: boolean, size: number): Buffer {
    const h = Buffer.alloc(4);
    h[0] = (last ? 0x80 : 0) | type;
    h.writeUIntBE(size, 1, 3);
    return h;
}

function vorbisBody(comments: string[]): Buffer {
    const parts: Buffer[] = [];
    const vendor = Buffer.from(VENDOR, 'utf8');
    const vendorLen = Buffer.alloc(4);
    vendorLen.writeUInt32LE(vendor.length);
    const count = Buffer.alloc(4);
    count.writeUInt32LE(comments.length);
    parts.push(vendorLen, vendor, count);
    for (const c of comments) {
        const buf = Buffer.from(c, 'utf8');
        const len = Buffer.alloc(4);
        len.writeUInt32LE(buf.length);
        parts.push(len, buf);
    }
    return Buffer.concat(parts);
}

function readComments(file: Buffer): { comments: string[]; blocks: number[]; audioStart: number } {
    let pos = 4;
    let last = false;
    const blocks: number[] = [];
    let comments: string[] = [];
    while (!last) {
        const type = file[pos]! & 0x7f;
        last = (file[pos]! & 0x80) !== 0;
        const size = file.readUIntBE(pos + 1, 3);
        blocks.push(type);
        if (type === 4) {
            const body = file.subarray(pos + 4, pos + 4 + size);
            let p = 4 + body.readUInt32LE(0);
            const n = body.readUInt32LE(p);
            p += 4;
            comments = [];
            for (let i = 0; i < n; i++) {
                const len = body.readUInt32LE(p);
                p += 4;
                comments.push(body.toString('utf8', p, p + len));
                p += len;
            }
        }
        pos += 4 + size;
    }
    return { comments, blocks, audioStart: pos };
}

describe('writeFlacLyricsDirect', () => {
    let service: LyricsWriter;
    let dir: string;
    let track: string;
    let audio: Buffer;
    let picture: Buffer;

    beforeEach(() => {
        service = new MetadataService() as unknown as LyricsWriter;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qbz-lrc-'));
        track = path.join(dir, 'track.flac');

        // Audio larger than one copy chunk so the streamed copy loops.
        audio = Buffer.alloc(3 * 1024 * 1024 + 123);
        for (let i = 0; i < audio.length; i++) audio[i] = (i * 31) & 0xff;
        picture = Buffer.alloc(5000, 9);

        const streamInfo = Buffer.alloc(34, 1);
        const comments = vorbisBody(['TITLE=Song', 'LYRICS=old words', 'ARTIST=Band']);
        fs.writeFileSync(
            track,
            Buffer.concat([
                Buffer.from('fLaC', 'ascii'),
                blockHeader(0, false, streamInfo.length),
                streamInfo,
                blockHeader(4, false, comments.length),
                comments,
                blockHeader(6, true, picture.length),
                picture,
                audio
            ])
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('replaces lyrics comments and keeps the other blocks and audio intact', () => {
        service.writeFlacLyricsDirect(track, {
            plainLyrics: 'line one\nline two',
            source: 'lrclib'
        } as LyricsResult);

        const out = fs.readFileSync(track);
        const { comments, blocks, audioStart } = readComments(out);

        expect(out.toString('ascii', 0, 4)).toBe('fLaC');
        expect(blocks).toEqual([0, 4, 6]);
        expect(comments).toEqual([
            'TITLE=Song',
            'ARTIST=Band',
            'UNSYNCEDLYRICS=line one\nline two',
            'UNSYNCED LYRICS=line one\nline two',
            'LYRICS_SOURCE=lrclib'
        ]);
        expect(out.subarray(audioStart - picture.length, audioStart).equals(picture)).toBe(true);
        expect(out.subarray(audioStart).equals(audio)).toBe(true);
        expect(fs.readdirSync(dir)).toEqual(['track.flac']);
    });

    it('never loads the whole file into memory', () => {
        const readFileSync = vi.spyOn(fs, 'readFileSync');

        service.writeFlacLyricsDirect(track, { plainLyrics: 'a\nb' } as LyricsResult);

        expect(readFileSync).not.toHaveBeenCalled();
    });

    it('leaves a non-FLAC file untouched', () => {
        const other = path.join(dir, 'x.flac');
        fs.writeFileSync(other, Buffer.from('ID3 not a flac file'));

        service.writeFlacLyricsDirect(other, { plainLyrics: 'a\nb' } as LyricsResult);

        expect(fs.readFileSync(other).toString()).toBe('ID3 not a flac file');
    });
});
