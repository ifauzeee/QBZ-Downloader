import NodeID3 from 'node-id3';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { logger } from '../utils/logger.js';
import { Track, Album, Artist, LyricsResult } from '../types/qobuz.js';

const LYRICS_KEYS = new Set(['LYRICS', 'SYNCEDLYRICS', 'UNSYNCEDLYRICS', 'UNSYNCED LYRICS']);

// Chunk size for streaming FLAC audio frames when rewriting the metadata header.
const FLAC_COPY_CHUNK = 1024 * 1024;

interface VorbisCommentBlock {
    body: Buffer;
    headerByte: number;
    blockStart: number;
    blockEnd: number;
    fileSize: number;
}

/**
 * Walk the FLAC metadata block headers and read only the VORBIS_COMMENT
 * block. The audio frames are never loaded.
 */
function locateVorbisCommentBlock(filePath: string): VorbisCommentBlock | null {
    const fd = fs.openSync(filePath, 'r');
    try {
        const fileSize = fs.fstatSync(fd).size;
        const header = Buffer.alloc(4);
        if (fs.readSync(fd, header, 0, 4, 0) !== 4) return null;
        if (header.toString('ascii') !== 'fLaC') return null;

        let pos = 4;
        let lastBlock = false;
        while (!lastBlock && pos + 4 <= fileSize) {
            if (fs.readSync(fd, header, 0, 4, pos) !== 4) return null;
            const headerByte = header[0]!;
            const blockType = headerByte & 0x7f;
            lastBlock = (headerByte & 0x80) !== 0;
            const blockSize = header.readUIntBE(1, 3);
            const blockEnd = pos + 4 + blockSize;

            if (blockType === 4) {
                if (blockEnd > fileSize) return null;
                const body = Buffer.alloc(blockSize);
                if (fs.readSync(fd, body, 0, blockSize, pos + 4) !== blockSize) return null;
                return { body, headerByte, blockStart: pos, blockEnd, fileSize };
            }

            pos = blockEnd;
        }
        return null;
    } finally {
        fs.closeSync(fd);
    }
}

function writeFully(fd: number, buf: Buffer): void {
    let off = 0;
    while (off < buf.length) {
        off += fs.writeSync(fd, buf, off, buf.length - off);
    }
}

function copyFileRange(src: number, dst: number, start: number, end: number): void {
    if (end <= start) return;
    const chunk = Buffer.allocUnsafe(Math.min(FLAC_COPY_CHUNK, end - start));
    let pos = start;
    while (pos < end) {
        const n = fs.readSync(src, chunk, 0, Math.min(chunk.length, end - pos), pos);
        if (n === 0) throw new Error('Unexpected end of FLAC file');
        writeFully(dst, chunk.subarray(0, n));
        pos += n;
    }
}

// A FLAC metadata block length is a 24-bit field, so a METADATA_BLOCK_PICTURE
// body (picture data plus its header fields) cannot exceed 16 MiB. Qobuz "max"
// covers are often ~20 MB, and ffmpeg drops an oversized picture silently
// (exit 0), producing an untagged file that looks like a successful write.
// Anything above this is downscaled before embedding. The 1 KiB of slack
// covers the fixed header fields that sit in front of the image data.
const FLAC_PICTURE_PAYLOAD_LIMIT = 16 * 1024 * 1024 - 1024;
const FLAC_COVER_MAX_DIMENSION = 1500;

export type RawData = Record<string, unknown>;

export interface Metadata {
    title: string;
    artist: string;
    album: string;
    year: string | number;
    trackNumber: number | string;
    totalTracks: number | string;
    discNumber: number | string;
    totalDiscs: number | string;
    genre: string;

    albumArtist: string;
    composer: string;
    conductor: string;
    producer: string;
    mixer: string;
    remixer: string;
    lyricist: string;
    writer: string;
    arranger: string;
    engineer: string;

    label: string;
    copyright: string;
    isrc: string;
    upc: string;
    barcode: string;
    catalogNumber: string;

    releaseDate: string;
    originalReleaseDate: string;
    releaseType: string;
    version: string;

    duration: number;
    durationFormatted: string;
    bitDepth: number;
    sampleRate: number;
    bitrate: number;
    channels: number;

    qobuzTrackId: string;
    qobuzAlbumId: string;
    qobuzArtistId: string;
    streamable: boolean;
    hiresStreamable: boolean;
    hiresAvailable: boolean;
    parental: boolean;

    coverUrl: string;

    description: string;
    comment: string;
    encodedBy: string;

    performers: RawData;
    credits: RawData;
    allArtists: string[];

    rawTrack: RawData;
    rawAlbum: RawData;

    replayGain?: string;
}
export class MetadataService {
    supportedFormats: string[];

    constructor() {
        this.supportedFormats = ['flac', 'mp3', 'm4a'];
    }

    normalizeName(name: string) {
        if (!name) return '';
        return name
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/-/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    joinWithAnd(names: string[]): string {
        if (!names || names.length === 0) return '';
        const filteredNames = names.filter(Boolean);
        if (filteredNames.length === 0) return '';
        if (filteredNames.length === 1) return filteredNames[0]!;
        if (filteredNames.length === 2) return `${filteredNames[0]} & ${filteredNames[1]}`;
        const last = filteredNames.pop();
        return `${filteredNames.join(', ')} & ${last}`;
    }

    selectCoverUrl(image: RawData = {}, preferredSize = 'max'): string {
        return this.getCoverUrlCandidates(image, preferredSize)[0] || '';
    }

    getCoverUrlCandidates(image: RawData = {}, preferredSize = 'max', seedUrl = ''): string[] {
        const size = (preferredSize || 'max').toLowerCase();
        const fieldOrder =
            size === 'small'
                ? ['small', 'thumbnail', 'large', 'extralarge', 'mega']
                : size === 'large'
                  ? ['large', 'extralarge', 'mega', 'small', 'thumbnail']
                  : ['mega', 'extralarge', 'large', 'small', 'thumbnail'];

        const baseUrls = [seedUrl, ...fieldOrder.map((field) => image?.[field])].filter(
            (url): url is string => typeof url === 'string' && url.trim().length > 0
        );

        const candidates: string[] = [];
        const add = (url: string) => {
            const trimmed = url.trim();
            if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
        };

        for (const url of baseUrls) {
            if (size === 'max') {
                add(this.replaceQobuzCoverSize(url, 'org'));
                add(this.replaceQobuzCoverSize(url, 'max'));
            } else if (size === 'large') {
                add(this.replaceQobuzCoverSize(url, '600'));
            } else if (size === 'small') {
                add(this.replaceQobuzCoverSize(url, '230'));
            }

            add(url);
        }

        return candidates;
    }

    private replaceQobuzCoverSize(url: string, size: string): string {
        return url.replace(/_(?:\d+|max|org)(\.[a-z0-9]+)(?:\?.*)?$/i, `_${size}$1`);
    }

    async extractMetadata(
        trackData: Track,
        albumData: Album,
        fileInfo: Record<string, unknown> = {}
    ): Promise<Metadata> {
        const album = (
            albumData && Object.keys(albumData).length > 0 ? albumData : trackData.album || {}
        ) as Album;
        const artist = (trackData.performer || trackData.artist || {}) as Artist;
        const composer = (trackData.composer || {}) as Artist;

        const performers = this.extractPerformers(trackData, albumData);
        const credits = this.extractCredits(albumData);

        const allArtistNames = new Set<string>();

        if (performers.main.length > 0) {
            performers.main.forEach((p: { name: string }) => allArtistNames.add(p.name));
        } else {
            const fallback = (trackData.performer?.name ||
                trackData.artist?.name ||
                'Unknown') as string;
            allArtistNames.add(fallback);
        }

        if (performers.featured.length > 0) {
            performers.featured.forEach((f: string) => allArtistNames.add(f));
        }

        const names = Array.from(allArtistNames);
        const mainArtist = this.joinWithAnd(names);

        const composerName = this.joinWithAnd(
            performers.composers.length > 0
                ? performers.composers.map((p: { name: string }) => p.name)
                : ([trackData.composer?.name || (composer as Artist).name].filter(
                      Boolean
                  ) as string[])
        );

        const metadata: Metadata = {
            title: trackData.title || '',
            artist: mainArtist,
            album: album.title || '',
            year: album.released_at ? new Date(album.released_at * 1000).getFullYear() : '',
            trackNumber: trackData.track_number || 1,
            totalTracks: album.tracks_count || 1,
            discNumber: trackData.media_number || 1,
            totalDiscs: album.media_count || 1,
            genre: (() => {
                const list = album.genres_list || [];
                let bestGenre = '';

                if (list.length > 0) {
                    const lastItem = list[list.length - 1]!;
                    const name =
                        typeof lastItem === 'string'
                            ? lastItem
                            : (lastItem as { name: string }).name;
                    bestGenre = name.split('→').pop()!.trim();
                } else if ((album.genre as { name?: string })?.name) {
                    bestGenre = (album.genre as { name: string }).name;
                }

                const GENRE_TRANSLATIONS: Record<string, string> = {
                    'Alternatif et Indé': 'Alternative & Indie',
                    Ambiance: 'Ambient',
                    'Bandes originales de films': 'Soundtrack',
                    'Chanson française': 'French Chanson',
                    Classique: 'Classical',
                    'Comédies musicales': 'Musicals',
                    'Dance/Électro': 'Dance & Electronic',
                    Électronique: 'Electronic',
                    'Hip-Hop/Rap': 'Hip-Hop & Rap',
                    Indé: 'Indie',
                    Jeunesse: 'Kids',
                    'Livres audio': 'Audiobooks',
                    'Livre audio': 'Audiobook',
                    'Musique africaine': 'African Music',
                    'Musique asiatique': 'Asian Music',
                    'Musique de film': 'Soundtrack',
                    'Musiques de films': 'Soundtracks',
                    'Musique du monde': 'World Music',
                    'Musique européenne (hors variété)': 'European Music',
                    'Musique latine': 'Latin Music',
                    'Musique religieuse': 'Religious Music',
                    'Musique de relaxation': 'Relaxation',
                    'Musiques électroniques': 'Electronic',
                    'Nouvel Âge': 'New Age',
                    Opéra: 'Opera',
                    'Reggae/Ska': 'Reggae & Ska',
                    'Religieux / Gospel': 'Religious & Gospel',
                    'Soul/Funk/R&B': 'R&B, Soul & Funk',
                    'Variété française': 'French Pop',
                    'Variétés internationales': 'International Pop',
                    'Musiques de Noël': 'Christmas Music',
                    'Musique de Noël': 'Christmas Music',
                    Noël: 'Christmas',
                    Blues: 'Blues',
                    Country: 'Country',
                    Jazz: 'Jazz',
                    Métal: 'Metal',
                    'Musique contemporaine': 'Contemporary Music',
                    'Musique expérimentale': 'Experimental',
                    Punk: 'Punk',
                    'R&B': 'R&B',
                    Rap: 'Rap',
                    Reggae: 'Reggae',
                    'Rock alternatif': 'Alternative Rock',
                    'Rock indépendant': 'Indie Rock',
                    Ska: 'Ska',
                    Soul: 'Soul',
                    'Spoken Word': 'Spoken Word',
                    Techno: 'Techno',
                    Trance: 'Trance',
                    'Trip-Hop': 'Trip-Hop',
                    'Alternative und Indie': 'Alternative & Indie',
                    'Elektronische Musik': 'Electronic',
                    Filmmusik: 'Film Music',
                    Filmsoundtracks: 'Soundtrack',
                    Hörbücher: 'Audiobooks',
                    Kinder: 'Kids',
                    Kinderlieder: "Children's Music",
                    Klassik: 'Classical',
                    Weltmusik: 'World Music',
                    Volksmusik: 'Folk Music',
                    Weihnachtsmusik: 'Christmas Music',
                    Weihnachten: 'Christmas',
                    Weihnachtslieder: 'Christmas Songs',
                    'Deutsche Musik': 'German Music',
                    Schlager: 'Schlager',
                    'Música alternativa': 'Alternative Music',
                    'Música clásica': 'Classical Music',
                    'Música electrónica': 'Electronic Music',
                    'Música latina': 'Latin Music',
                    'Música navideña': 'Christmas Music',
                    Navidad: 'Christmas',
                    'Bandas sonoras': 'Soundtracks',
                    'Musica classica': 'Classical Music',
                    'Musica elettronica': 'Electronic Music',
                    'Colonne sonore': 'Soundtracks',
                    'Musica natalizia': 'Christmas Music',
                    Natale: 'Christmas',
                    'Música clássica': 'Classical Music',
                    'Música eletrônica': 'Electronic Music',
                    'Trilhas sonoras': 'Soundtracks',
                    'Música de Natal': 'Christmas Music',
                    Natal: 'Christmas',
                    Ambience: 'Ambient',
                    Soundtracks: 'Soundtrack',
                    Alternative: 'Alternative',
                    'Hard Rock': 'Hard Rock',
                    'Heavy Metal': 'Heavy Metal',
                    Pop: 'Pop',
                    Rock: 'Rock',
                    'Christmas Music': 'Christmas Music',
                    Christmas: 'Christmas',
                    Holiday: 'Holiday',
                    'Holiday Music': 'Holiday Music'
                };

                const lowerGenre = bestGenre.toLowerCase().trim();
                const matchedKey = Object.keys(GENRE_TRANSLATIONS).find(
                    (k) => k.toLowerCase().trim() === lowerGenre
                );

                return matchedKey ? GENRE_TRANSLATIONS[matchedKey]! : bestGenre;
            })(),

            albumArtist: (album.artist as { name?: string })?.name || artist.name || '',
            composer: composerName,
            conductor: performers.conductor || '',
            producer: (
                performers.producers.map((p: { name: string }) => p.name).join('; ') ||
                credits.producer ||
                ''
            ).trim(),
            mixer: (
                performers.mixers.map((p: { name: string }) => p.name).join('; ') ||
                credits.mixer ||
                ''
            ).trim(),
            remixer: credits.remixer || '',
            lyricist:
                credits.lyricist ||
                performers.writers
                    .filter(
                        (p: { role: string }) =>
                            p.role.toLowerCase().includes('lyricist') ||
                            p.role.toLowerCase().includes('author')
                    )
                    .map((p: { name: string }) => p.name)
                    .join('; ') ||
                composerName ||
                '',
            writer: (
                performers.writers.map((p: { name: string }) => p.name).join('; ') ||
                credits.writer ||
                composerName ||
                ''
            ).trim(),
            arranger: credits.arranger || '',
            engineer: (
                performers.engineers.map((p: { name: string }) => p.name).join('; ') ||
                credits.engineer ||
                ''
            ).trim(),

            label: (album.label as { name?: string })?.name || '',
            copyright: album.copyright || '',
            isrc: trackData.isrc || '',
            upc: album.upc || '',
            barcode: album.upc || '',
            catalogNumber: (album.catalog_number as string) || '',

            releaseDate: this.formatDate(album.released_at as number),
            originalReleaseDate: this.formatDate(album.released_at as number),
            releaseType: (album.release_type as string) || 'album',
            version: (trackData.version as string) || '',

            duration: trackData.duration || 0,
            durationFormatted: this.formatDuration(trackData.duration),
            bitDepth: (fileInfo.bitDepth as number) || trackData.maximum_bit_depth || 16,
            sampleRate: (fileInfo.sampleRate as number) || trackData.maximum_sampling_rate || 44.1,
            bitrate: (fileInfo.bitrate as number) || 0,
            channels: (fileInfo.channels as number) || 2,

            qobuzTrackId: trackData.id?.toString() || '',
            qobuzAlbumId: album.id?.toString() || '',
            qobuzArtistId: artist.id?.toString() || '',
            streamable: trackData.streamable || false,
            hiresStreamable: trackData.hires_streamable || trackData.hires || false,
            hiresAvailable: album.hires || trackData.hires || false,
            parental: trackData.parental_warning || false,

            coverUrl: this.selectCoverUrl(album.image, 'max'),

            description: album.description || '',
            comment: 'downloader by qbz-dl https://github.com/ifauzeee/QBZ-Downloader',
            encodedBy: '',

            performers: performers,
            credits: credits,
            allArtists: this.getAllArtists(trackData, albumData) as string[],

            rawTrack: trackData,
            rawAlbum: albumData
        };

        return metadata;
    }

    extractPerformers(trackData: Track, _albumData: Album) {
        const performers: {
            main: { name: string; role: string }[];
            featured: string[];
            conductor: string;
            orchestra: string;
            choir: string;
            ensemble: string;
            composers: { name: string; role: string }[];
            producers: { name: string; role: string }[];
            writers: { name: string; role: string }[];
            engineers: { name: string; role: string }[];
            mixers: { name: string; role: string }[];
        } = {
            main: [],
            featured: [],
            conductor: '',
            orchestra: '',
            choir: '',
            ensemble: '',
            composers: [],
            producers: [],
            writers: [],
            engineers: [],
            mixers: []
        };

        const addPerformer = (
            name: string,
            role: string,
            targetList: { name: string; role: string }[]
        ) => {
            const normalized = this.normalizeName(name);
            const exists = targetList.some((p) => this.normalizeName(p.name) === normalized);
            if (!exists) {
                targetList.push({ name, role });
            }
        };

        if (trackData.performers && typeof trackData.performers === 'string') {
            const perfs = trackData.performers.split(' - ');
            for (const perf of perfs) {
                const parts = perf.split(', ');
                const name = parts[0];
                const role = parts.slice(1).join(', ');

                if (role && name) {
                    const roleLower = role.toLowerCase();

                    if (roleLower.includes('composer')) {
                        addPerformer(name, role, performers.composers);
                    }
                    if (roleLower.includes('producer')) {
                        addPerformer(name, role, performers.producers);
                    }
                    if (
                        roleLower.includes('writer') ||
                        roleLower.includes('lyricist') ||
                        roleLower.includes('author')
                    ) {
                        addPerformer(name, role, performers.writers);
                    }
                    if (
                        roleLower.includes('engineer') ||
                        roleLower.includes('mastering') ||
                        roleLower.includes('recording')
                    ) {
                        addPerformer(name, role, performers.engineers);
                    }
                    if (roleLower.includes('mixer')) {
                        addPerformer(name, role, performers.mixers);
                    }

                    if (roleLower.includes('conductor')) performers.conductor = name;
                    else if (roleLower.includes('orchestra')) performers.orchestra = name;
                    else if (roleLower.includes('choir')) performers.choir = name;

                    if (roleLower.includes('featured artist') || roleLower.includes('featuring')) {
                        const normalized = this.normalizeName(name);
                        const exists = performers.featured.some(
                            (n: string) => this.normalizeName(n) === normalized
                        );
                        if (!exists) {
                            performers.featured.push(name);
                        }
                    }

                    if (
                        roleLower.includes('main artist') ||
                        roleLower.includes('mainartist') ||
                        roleLower === 'performer'
                    ) {
                        addPerformer(name, role, performers.main);
                    }
                }
            }
        }

        return performers;
    }

    extractCredits(albumData: Album) {
        const credits: Record<string, string> = {
            producer: '',
            mixer: '',
            remixer: '',
            lyricist: '',
            writer: '',
            arranger: '',
            engineer: '',
            masteredBy: '',
            recordedBy: ''
        };

        if (albumData?.credits && Array.isArray(albumData.credits)) {
            const creditMap: Record<string, string> = {
                Producer: 'producer',
                Mixer: 'mixer',
                'Mixed By': 'mixer',
                Remixer: 'remixer',
                Lyricist: 'lyricist',
                Songwriter: 'writer',
                Writer: 'writer',
                Arranger: 'arranger',
                Engineer: 'engineer',
                Mastering: 'masteredBy',
                Recording: 'recordedBy'
            };

            for (const credit of albumData.credits as { role?: string; name?: string }[]) {
                for (const [key, field] of Object.entries(creditMap)) {
                    if (credit.role?.includes(key)) {
                        const existing = credits[field];
                        credits[field] = existing
                            ? `${existing}; ${credit.name}`
                            : credit.name || '';
                    }
                }
            }
        }

        return credits;
    }

    getAllArtists(trackData: Track, albumData: Album) {
        const artists = new Set();

        if ((trackData.performer as { name?: string })?.name)
            artists.add((trackData.performer as { name: string }).name);
        if ((trackData.artist as { name?: string })?.name)
            artists.add((trackData.artist as { name: string }).name);
        if ((trackData.composer as { name?: string })?.name)
            artists.add((trackData.composer as { name: string }).name);
        if ((albumData?.artist as { name?: string })?.name)
            artists.add((albumData.artist as { name: string }).name);

        return Array.from(artists);
    }

    formatDate(timestamp?: number) {
        if (!timestamp) return '';
        const date = new Date(timestamp * 1000);
        return date.toISOString().split('T')[0]!;
    }

    formatDuration(seconds?: number) {
        if (!seconds) return '0:00';
        const mins = Math.floor(seconds / 60);
        const secs = Math.floor(seconds % 60);
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    }

    formatDurationLong(seconds?: number) {
        if (!seconds) return '00:00:00';
        const hrs = Math.floor(seconds / 3600);
        const mins = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);
        return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }

    buildId3Tags(
        metadata: Metadata,
        coverBuffer: Buffer | null = null,
        lyrics: LyricsResult | null = null
    ) {
        const tags: NodeID3.Tags = {
            title: metadata.title,
            artist: metadata.artist,
            album: metadata.album,
            year: metadata.year?.toString() || '',
            trackNumber: `${metadata.trackNumber}/${metadata.totalTracks}`,
            partOfSet: `${metadata.discNumber}/${metadata.totalDiscs}`,
            genre: metadata.genre,

            composer: metadata.composer,
            conductor: metadata.conductor,
            publisher: metadata.label,
            copyright: metadata.copyright,
            encodedBy: metadata.encodedBy,

            ISRC: metadata.isrc,
            originalReleaseTime: metadata.originalReleaseDate,
            comment: {
                language: 'eng',
                text: metadata.comment
            },

            userDefinedText: [
                { description: 'BARCODE', value: String(metadata.upc || '') },
                { description: 'CATALOGNUMBER', value: String(metadata.catalogNumber || '') },
                { description: 'LABEL', value: String(metadata.label || '') },
                { description: 'RELEASETYPE', value: String(metadata.releaseType || '') }
            ].filter((t) => t.value)
        };

        if (metadata.albumArtist) {
            tags.performerInfo = metadata.albumArtist;
        }

        if (coverBuffer) {
            tags.image = {
                mime: 'image/jpeg',
                type: { id: 3, name: 'front cover' },
                description: 'Cover',
                imageBuffer: coverBuffer
            };
        }

        if (lyrics) {
            const synced = lyrics.syncedLyrics;
            const plain = lyrics.plainLyrics || lyrics.syncedLyrics;

            // Derive proper plain text with line breaks from synced lyrics
            // when the API only returns plain text as a single continuous string.
            const safePlain = (() => {
                const raw = typeof plain === 'string' ? plain : '';
                if (raw && raw.includes('\n')) return raw;
                // Strip BOM + LRC timestamps to get proper line-separated plain text.
                // LRCLIB may serve syncedLyrics with a UTF-8 BOM (\uFEFF) that would
                // cause the first timestamp to survive the regex.
                if (synced) {
                    const stripped = (typeof synced === 'string' ? synced : '')
                        .replace(/^\uFEFF/, '')
                        .replace(/^\[\d{2}:\d{2}\.\d{2,3}\]\s*/gm, '')
                        .trim();
                    if (stripped) return stripped;
                }
                return raw;
            })();

            // Priority for unsynchronisedLyrics: synced (LRC format) then plain
            // Many modern players (BlackPlayer, Musicolet, etc.) look for LRC in USLT
            const mainLyrics = synced || safePlain;

            if (mainLyrics) {
                tags.unsynchronisedLyrics = {
                    language: 'eng',
                    text: typeof mainLyrics === 'string' ? mainLyrics : ''
                };
            }

            if (lyrics.syltFormat && Array.isArray(lyrics.syltFormat)) {
                tags.synchronisedLyrics = [
                    {
                        language: 'eng',
                        timeStampFormat: 2,
                        contentType: 1,
                        shortText: 'Lyrics',
                        synchronisedText: (
                            lyrics.syltFormat as { text: string; timeStamp: number }[]
                        ).map((l: { text: string; timeStamp: number }) => ({
                            text: l.text,
                            timeStamp: l.timeStamp
                        }))
                    }
                ];
            }
        }

        return tags;
    }

    buildFlacTags(metadata: Metadata, lyrics: LyricsResult | null = null) {
        const comments = [
            ['TITLE', metadata.title],
            ['ARTIST', metadata.artist],
            ['ALBUM', metadata.album],
            ['DATE', metadata.releaseDate],
            ['YEAR', metadata.year?.toString()],
            ['TRACKNUMBER', metadata.trackNumber?.toString()],
            ['TRACKTOTAL', metadata.totalTracks?.toString()],
            ['DISCNUMBER', metadata.discNumber?.toString()],
            ['DISCTOTAL', metadata.totalDiscs?.toString()],
            ['GENRE', metadata.genre],

            ['ALBUMARTIST', metadata.albumArtist],
            ['COMPOSER', metadata.composer],
            ['CONDUCTOR', metadata.conductor],
            ['PRODUCER', metadata.producer],
            ['MIXER', metadata.mixer],
            ['ARRANGER', metadata.arranger],
            ['ENGINEER', metadata.engineer],
            ['LYRICIST', metadata.lyricist],
            ['WRITER', metadata.writer],

            ['LABEL', metadata.label],
            ['PUBLISHER', metadata.label],
            ['COPYRIGHT', metadata.copyright],
            ['ISRC', metadata.isrc],
            ['BARCODE', metadata.upc],
            ['UPC', metadata.upc],
            ['CATALOGNUMBER', metadata.catalogNumber],

            ['ORIGINALDATE', metadata.originalReleaseDate],
            ['RELEASEDATE', metadata.releaseDate],
            ['RELEASETYPE', metadata.releaseType],
            ['MEDIA', 'Digital Media'],
            ['VERSION', metadata.version],

            ['ENCODER', metadata.encodedBy],
            ['COMMENT', metadata.comment]
        ];

        if (lyrics) {
            const synced = lyrics.syncedLyrics;

            if (synced) {
                const syncedStr = typeof synced === 'string' ? synced : '';
                comments.push(['SYNCEDLYRICS', syncedStr]);
                // Many players expect LRC format in the LYRICS tag for synced display
                comments.push(['LYRICS', syncedStr]);
            }

            // LRCLIB returns plainLyrics as a single continuous string without \n.
            // When available, strip timestamps from synced lyrics to get proper line breaks.
            const rawPlain = typeof lyrics.plainLyrics === 'string' ? lyrics.plainLyrics : '';
            const plain =
                rawPlain && rawPlain.includes('\n')
                    ? rawPlain
                    : synced
                      ? (typeof synced === 'string' ? synced : '')
                            .replace(/^\uFEFF/, '')
                            .replace(/^\[\d{2}:\d{2}\.\d{2,3}\]\s*/gm, '')
                            .trim()
                      : rawPlain;

            if (plain) {
                comments.push(['UNSYNCEDLYRICS', plain]);
                comments.push(['UNSYNCED LYRICS', plain]);
                // If no synced lyrics, use plain for the main tag
                if (!synced) {
                    comments.push(['LYRICS', plain]);
                }
            }

            if (lyrics.source) {
                comments.push(['LYRICS_SOURCE', lyrics.source]);
            }
        }

        const validComments = comments.filter(([_key, value]) => {
            if (value === undefined || value === null) return false;
            const str = value.toString();
            return str.trim().length > 0;
        });

        const expandedComments: string[][] = [];
        for (const [key, value] of validComments) {
            if (typeof value === 'string' && value.includes('; ')) {
                const parts = value.split('; ');
                parts.forEach((p) => expandedComments.push([key!, p]));
            } else {
                expandedComments.push([key!, value?.toString() || '']);
            }
        }

        return expandedComments;
    }

    async writeId3Tags(filePath: string, tags: NodeID3.Tags) {
        return new Promise((resolve, reject) => {
            const success = NodeID3.write(tags, filePath);
            if (success) {
                resolve({ success: true });
            } else {
                reject(new Error('Failed to write ID3 tags'));
            }
        });
    }

    getMetadataDisplay(metadata: Metadata) {
        return {
            '📀 Title': metadata.title,
            '🎤 Artist': metadata.artist,
            '💿 Album': metadata.album,
            '📅 Year': metadata.year,
            '🔢 Track': `${metadata.trackNumber}/${metadata.totalTracks}`,
            '💽 Disc': `${metadata.discNumber}/${metadata.totalDiscs}`,
            '🎵 Genre': metadata.genre,
            '🏷️ Label': metadata.label,
            '©️ Copyright': metadata.copyright,
            '🔗 ISRC': metadata.isrc,
            '📊 Quality': `${metadata.bitDepth}bit/${metadata.sampleRate}kHz`,
            '⏱️ Duration': metadata.durationFormatted,
            '✨ Hi-Res': metadata.hiresAvailable ? '✅' : '❌'
        };
    }
    private escapeFFMetadataVal(value: string): string {
        // ffmetadata format: backslash \n \r \= and leading #; must be escaped.
        // Order matters — backslash first so we don't double-escape.
        return value
            .replace(/\\/g, '\\\\')
            .replace(/=/g, '\\=')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\r')
            .replace(/^#/gm, '\\#')
            .replace(/^;/gm, '\\;');
    }

    async writeFlacTags(filePath: string, tags: string[][], coverBuffer: Buffer | null = null) {
        // Unique per-invocation temp files. Using a fixed `filePath + '.tmp'`
        // caused collisions when multiple tracks were tagged concurrently (the
        // album downloader runs several in parallel), where one operation would
        // read/rename a temp file another had just created or deleted.
        const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const tempPath = `${filePath}.${uniqueSuffix}.tmp`;
        const coverPath = `${filePath}.${uniqueSuffix}.cover.tmp.jpg`;
        const scaledCoverPath = `${filePath}.${uniqueSuffix}.cover.scaled.jpg`;
        const metaPath = `${filePath}.${uniqueSuffix}.meta.txt`;

        const clean = () => {
            try {
                if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
            } catch {}
            try {
                if (fs.existsSync(coverPath)) fs.unlinkSync(coverPath);
            } catch {}
            try {
                if (fs.existsSync(scaledCoverPath)) fs.unlinkSync(scaledCoverPath);
            } catch {}
            try {
                if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
            } catch {}
        };

        try {
            const { resolveBinaryPath } = await import('../utils/binaries.js');
            const ffmpeg = resolveBinaryPath('ffmpeg');

            // Write metadata to a temp file (ffmetadata format) instead of
            // passing inline -metadata flags. The inline approach would put
            // every tag value in the command line args, which on Windows
            // hits the ~32K CreateProcess limit when lyrics or performer
            // credits are long (Issue #57).
            const metaEntries = tags
                .filter(([, val]) => val)
                .map(([key, val]) => `${key}=${this.escapeFFMetadataVal(val!.toString())}`);
            fs.writeFileSync(metaPath, ';FFMETADATA1\n' + metaEntries.join('\n'), 'utf8');

            const args: string[] = ['-y', '-i', filePath];

            if (coverBuffer) {
                fs.writeFileSync(coverPath, coverBuffer);
                let embedCoverPath = coverPath;

                // A FLAC METADATA_BLOCK_PICTURE that overflows the 24-bit block
                // length is dropped silently by ffmpeg (exit 0), leaving the
                // track untagged. Re-encode an oversized cover so it survives.
                if (coverBuffer.length > FLAC_PICTURE_PAYLOAD_LIMIT) {
                    await new Promise<void>((resolve, reject) => {
                        execFile(
                            ffmpeg,
                            [
                                '-y',
                                '-i',
                                coverPath,
                                '-vf',
                                `scale=${FLAC_COVER_MAX_DIMENSION}:${FLAC_COVER_MAX_DIMENSION}:force_original_aspect_ratio=decrease`,
                                '-q:v',
                                '2',
                                scaledCoverPath
                            ],
                            { timeout: 60000 },
                            (error, _stdout, stderr) => {
                                if (error) {
                                    const detail = (stderr || error.message || '')
                                        .trim()
                                        .split('\n')
                                        .slice(-3)
                                        .join('\n');
                                    reject(
                                        new Error(
                                            `ffmpeg cover downscale failed: ${detail || error.message}`
                                        )
                                    );
                                } else {
                                    resolve();
                                }
                            }
                        );
                    });
                    logger.debug(
                        `Downscaled oversized FLAC cover for ${path.basename(filePath)}`,
                        'META'
                    );
                    embedCoverPath = scaledCoverPath;
                }

                // inputs: [0]=flac, [1]=cover, [2]=metadata file
                args.push('-i', embedCoverPath, '-f', 'ffmetadata', '-i', metaPath);
                args.push(
                    '-map',
                    '0:0',
                    '-map',
                    '1:0',
                    '-map_metadata',
                    '2',
                    '-c',
                    'copy',
                    '-disposition:v:0',
                    'attached_pic'
                );
            } else {
                // inputs: [0]=flac, [1]=metadata file
                args.push('-f', 'ffmetadata', '-i', metaPath);
                args.push('-map', '0:0', '-map_metadata', '1', '-c', 'copy');
            }

            // The temp output ends in `.tmp`, so ffmpeg cannot guess the output
            // muxer from the extension — force it, or every tag write fails with
            // "Unable to find a suitable output format".
            args.push('-f', 'flac', tempPath);

            await new Promise<void>((resolve, reject) => {
                execFile(ffmpeg, args, { timeout: 60000 }, (error, _stdout, stderr) => {
                    if (error) {
                        const detail = (stderr || error.message || '')
                            .trim()
                            .split('\n')
                            .slice(-3)
                            .join('\n');
                        reject(new Error(`ffmpeg tagging failed: ${detail || error.message}`));
                    } else {
                        resolve();
                    }
                });
            });

            const stats = fs.statSync(tempPath);
            if (stats.size <= 1000) {
                clean();
                throw new Error('Tagging resulted in invalid file size');
            }

            // Swap through a backup rather than unlinking the original first.
            // The old order (unlink original -> rename temp into place) left no
            // copy on disk if the rename failed — an SMB lock, an AV hold or a
            // transient EPERM — and the catch below then removed the tagged temp
            // via clean(), destroying both copies of the track. Mirrors the
            // backup/restore swap already used by DownloadService.
            const backupPath = `${filePath}.${uniqueSuffix}.bak`;
            fs.renameSync(filePath, backupPath);
            try {
                fs.renameSync(tempPath, filePath);
            } catch (e) {
                try {
                    fs.renameSync(backupPath, filePath);
                } catch (restoreError) {
                    const detail =
                        restoreError instanceof Error ? restoreError.message : String(restoreError);
                    logger.error(
                        `Failed to restore original after tagging error (${detail}). The untagged original is preserved at: ${backupPath}`,
                        'META'
                    );
                }
                throw e;
            }
            // The swap already succeeded, so failing to remove the backup must
            // not surface as a tagging error — callers delete the track on throw.
            try {
                fs.unlinkSync(backupPath);
            } catch {}
        } catch (e) {
            clean();
            throw e instanceof Error ? e : new Error(String(e));
        } finally {
            clean();
        }
    }

    /**
     * Write lyrics Vorbis comments directly into the FLAC file, bypassing
     * ffmpeg's ffmetadata pipeline entirely.
     *
     * ffmpeg's ffmetadata parser on Windows discards the backslash in `\n`
     * escape sequences, writing a bare `n` (0x6E) into the Vorbis comment
     * instead of an actual newline (0x0A).  By writing the lyrics entries
     * ourselves at the binary level we can preserve real newline characters.
     */
    private writeFlacLyricsDirect(filePath: string, lyrics: LyricsResult): void {
        const entries: Array<{ key: string; value: string }> = [];

        const synced = lyrics.syncedLyrics;
        if (synced) {
            const s = typeof synced === 'string' ? synced : '';
            entries.push({ key: 'SYNCEDLYRICS', value: s });
            entries.push({ key: 'LYRICS', value: s });
        }

        const rawPlain = typeof lyrics.plainLyrics === 'string' ? lyrics.plainLyrics : '';
        const plain =
            rawPlain && rawPlain.includes('\n')
                ? rawPlain
                : synced
                  ? (typeof synced === 'string' ? synced : '')
                        .replace(/^\uFEFF/, '')
                        .replace(/^\[\d{2}:\d{2}\.\d{2,3}\]\s*/gm, '')
                        .trim()
                  : rawPlain;

        if (plain) {
            entries.push({ key: 'UNSYNCEDLYRICS', value: plain });
            entries.push({ key: 'UNSYNCED LYRICS', value: plain });
        }

        if (lyrics.source) {
            entries.push({ key: 'LYRICS_SOURCE', value: lyrics.source });
        }

        if (entries.length === 0) return;

        const located = locateVorbisCommentBlock(filePath);
        if (!located) return;
        const { body, headerByte, blockStart, blockEnd, fileSize } = located;

        // parse existing Vorbis comments, dropping old lyrics entries
        let p = 0;
        if (p + 4 > body.length) return;
        const vendorLen = body.readUInt32LE(p);
        p += 4 + vendorLen;
        if (p > body.length) return;
        if (p + 4 > body.length) return;
        const numComments = body.readUInt32LE(p);
        p += 4;

        const kept: Buffer[] = [];
        for (let i = 0; i < numComments; i++) {
            if (p + 4 > body.length) break;
            const commentLen = body.readUInt32LE(p);
            p += 4;
            if (p + commentLen > body.length) break;
            const commentStr = body.toString('utf8', p, p + commentLen);
            const eqIdx = commentStr.indexOf('=');
            const key = eqIdx > 0 ? commentStr.slice(0, eqIdx) : '';

            if (LYRICS_KEYS.has(key)) {
                p += commentLen;
                continue;
            }

            const lenBuf = Buffer.alloc(4);
            lenBuf.writeUInt32LE(commentLen);
            kept.push(lenBuf, body.subarray(p, p + commentLen));
            p += commentLen;
        }

        // append fresh lyrics entries
        for (const entry of entries) {
            const comment = `${entry.key}=${entry.value}`;
            const commentBuf = Buffer.from(comment, 'utf8');
            const lenBuf = Buffer.alloc(4);
            lenBuf.writeUInt32LE(commentBuf.length);
            kept.push(lenBuf, commentBuf);
        }

        // rebuild Vorbis comment body
        const vendorLenBuf = body.subarray(0, 4);
        const vendorStrBuf = body.subarray(4, 4 + body.readUInt32LE(0));
        const numBuf = Buffer.alloc(4);
        numBuf.writeUInt32LE(kept.length / 2);
        const newBody = Buffer.concat([vendorLenBuf, vendorStrBuf, numBuf, ...kept]);

        // new metadata block header with the new size
        const sizeBuf = Buffer.alloc(3);
        sizeBuf.writeUIntBE(newBody.length, 0, 3);
        const newBlock = Buffer.concat([Buffer.from([headerByte, ...sizeBuf]), newBody]);

        // Stream the file into a temp copy instead of buffering it: hi-res
        // tracks run to hundreds of MB, and only the comment block changes.
        const tmp = `${filePath}.lrc-${Date.now()}.tmp`;
        try {
            const src = fs.openSync(filePath, 'r');
            try {
                const out = fs.openSync(tmp, 'w');
                try {
                    copyFileRange(src, out, 0, blockStart);
                    writeFully(out, newBlock);
                    copyFileRange(src, out, blockEnd, fileSize);
                } finally {
                    fs.closeSync(out);
                }
            } finally {
                fs.closeSync(src);
            }
            fs.renameSync(tmp, filePath);
        } catch {
            try {
                fs.unlinkSync(tmp);
            } catch {
                /* ignore */
            }
            throw new Error('Failed to write lyrics to FLAC');
        }
    }

    private static taggingLock: Promise<void> = Promise.resolve();

    async writeMetadata(
        filePath: string,
        metadata: Metadata,
        _quality: number,
        lyrics: LyricsResult | null = null,
        coverBuffer: Buffer | null = null
    ) {
        const operation = async () => {
            try {
                logger.debug(
                    `Writing metadata to ${path.basename(filePath)} (Lyrics: ${lyrics ? 'Yes' : 'No'})`,
                    'META'
                );
                if (filePath.endsWith('.flac')) {
                    const tags = this.buildFlacTags(metadata, lyrics);
                    // Strip lyrics tags from ffmpeg — its ffmetadata parser
                    // on Windows drops backslash in \n escapes, writing bare
                    // n instead of real newlines.  We inject them directly.
                    const filtered = lyrics ? tags.filter((p) => !LYRICS_KEYS.has(p[0]!)) : tags;
                    await this.writeFlacTags(filePath, filtered, coverBuffer);
                    if (lyrics) {
                        this.writeFlacLyricsDirect(filePath, lyrics);
                    }
                } else if (filePath.endsWith('.mp3')) {
                    const tags = this.buildId3Tags(metadata, coverBuffer, lyrics);
                    await this.writeId3Tags(filePath, tags);
                }
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                console.error(`[TAG] Failed to tag ${filePath}: ${message}`);
                throw error;
            }
        };

        const currentOperation = MetadataService.taggingLock.then(operation, operation);
        MetadataService.taggingLock = currentOperation.catch(() => {});

        return currentOperation;
    }
}

export default MetadataService;
