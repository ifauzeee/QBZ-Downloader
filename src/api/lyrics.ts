import { createAxiosInstance } from '../utils/http.js';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { logger } from '../utils/logger.js';

import { AxiosInstance } from 'axios';

interface LrclibResponse {
    syncedLyrics?: string;
    plainLyrics?: string;
    instrumental: boolean;
    duration: number;
    offset?: number;
}

interface LyricsSearchResult {
    success: boolean;
    source?: string;
    data?: LrclibResponse;
    error?: string;
}

interface ParsedLyric {
    time: number;
    timeStr: string;
    text: string;
}

interface SyltLine {
    text: string;
    timeStamp: number;
}

interface ProcessedLyrics {
    success: boolean;
    source?: string;
    syncedLyrics?: string | null;
    synced?: string | null;
    plainLyrics?: string | null;
    parsedLyrics?: ParsedLyric[] | null;
    syltFormat?: SyltLine[] | null;
    instrumental?: boolean;
    offset?: number;
    error?: string;
}

type HtmlNode = DefaultTreeAdapterTypes.Node;

function findLyricsContainers(node: HtmlNode): HtmlNode[] {
    if (
        'attrs' in node &&
        node.attrs.some((attr) => attr.name === 'data-lyrics-container' && attr.value === 'true')
    ) {
        return [node];
    }
    return 'childNodes' in node ? node.childNodes.flatMap(findLyricsContainers) : [];
}

function textOf(node: HtmlNode): string {
    if (node.nodeName === 'br') return '\n';
    if ('value' in node) return node.value;
    return 'childNodes' in node ? node.childNodes.map(textOf).join('') : '';
}

class LyricsProvider {
    providers: { name: string; enabled: boolean }[];
    userAgent: string;
    client: AxiosInstance;

    constructor() {
        this.providers = [
            { name: 'LRCLIB', enabled: true },
            { name: 'Genius', enabled: true }
        ];
        this.userAgent =
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';
        this.client = createAxiosInstance({
            timeout: 10000,
            headers: { 'User-Agent': this.userAgent }
        });
    }

    async searchLrclib(
        title: string,
        artist: string,
        album = '',
        duration = 0
    ): Promise<LyricsSearchResult> {
        try {
            logger.debug(`LRCLIB /get: ${title} - ${artist} (${Math.round(duration)}s)`, 'LYRICS');
            const response = await this.client.get('https://lrclib.net/api/get', {
                params: {
                    track_name: title,
                    artist_name: artist,
                    album_name: album,
                    duration: Math.round(duration)
                },
                timeout: 10000
            });

            if (response.data) {
                return {
                    success: true,
                    source: 'LRCLIB',
                    data: {
                        syncedLyrics: response.data.syncedLyrics || null,
                        plainLyrics: response.data.plainLyrics || null,
                        instrumental: response.data.instrumental || false,
                        duration: response.data.duration || 0
                    }
                };
            }
            return { success: false, error: 'No lyrics found' };
        } catch (error: unknown) {
            return { success: false, error: (error as Error).message };
        }
    }

    async searchLrclibBest(title: string, artist: string): Promise<LyricsSearchResult> {
        try {
            logger.debug(`LRCLIB /search: ${title} ${artist}`, 'LYRICS');
            const response = await this.client.get('https://lrclib.net/api/search', {
                params: {
                    q: `${title} ${artist}`
                },
                timeout: 10000
            });

            if (response.data && response.data.length > 0) {
                const match = response.data[0];
                return {
                    success: true,
                    source: 'LRCLIB',
                    data: {
                        syncedLyrics: match.syncedLyrics || null,
                        plainLyrics: match.plainLyrics || null,
                        instrumental: match.instrumental || false,
                        duration: match.duration || 0
                    }
                };
            }
            return { success: false, error: 'No lyrics found' };
        } catch (error: unknown) {
            return { success: false, error: (error as Error).message };
        }
    }

    async searchGenius(title: string, artist: string): Promise<LyricsSearchResult> {
        try {
            logger.debug('Searching Genius fallback...');

            const query = `${title} ${artist}`;
            const searchUrl = `https://genius.com/api/search/multi?per_page=1&q=${encodeURIComponent(query)}`;

            const searchRes = await this.client.get(searchUrl, {
                headers: { 'User-Agent': this.userAgent }
            });

            const hits = searchRes.data?.response?.sections?.[0]?.hits || [];
            if (hits.length === 0) return { success: false };

            const songUrl = hits[0].result.url;

            const pageRes = await this.client.get(songUrl, {
                headers: { 'User-Agent': this.userAgent }
            });
            const lyrics = findLyricsContainers(parse(pageRes.data))
                .map(textOf)
                .join('\n\n')
                .trim();

            if (lyrics) {
                return {
                    success: true,
                    source: 'Genius',
                    data: {
                        syncedLyrics: undefined,
                        plainLyrics: lyrics,
                        instrumental: false,
                        duration: 0
                    }
                };
            }

            return { success: false, error: 'Lyrics content not found' };
        } catch (error: unknown) {
            return { success: false, error: (error as Error).message };
        }
    }

    parseLrc(lrcText: string | null | undefined) {
        if (!lrcText) return null;

        const lines = lrcText.split('\n');
        const lyrics = [];
        const timeRegex = /^\[(\d{2}):(\d{2})\.(\d{2,3})\]/;

        for (const line of lines) {
            const match = line.match(timeRegex);
            if (match) {
                const minutes = parseInt(match[1]!);
                const seconds = parseInt(match[2]!);
                const milliseconds = parseInt(match[3]!.padEnd(3, '0'));
                const timeMs = (minutes * 60 + seconds) * 1000 + milliseconds;
                const text = line.replace(timeRegex, '').trim();

                if (text) {
                    lyrics.push({
                        time: timeMs,
                        timeStr: `${match[1]!}:${match[2]!}.${match[3]!}`,
                        text: text
                    });
                }
            }
        }

        return lyrics;
    }

    toSylt(syncedLyrics: string | null | undefined) {
        const parsed = this.parseLrc(syncedLyrics);
        if (!parsed) return null;

        return parsed.map((line) => ({
            text: line.text,
            timeStamp: line.time
        }));
    }

    toLrcEmbed(syncedLyrics: string) {
        if (!syncedLyrics) return null;
        return syncedLyrics;
    }

    async getLyrics(
        title: string,
        artist: string,
        album = '',
        duration = 0,
        albumArtist = ''
    ): Promise<ProcessedLyrics> {
        title = title.trim();
        artist = artist.trim();
        album = album.trim();
        albumArtist = albumArtist.trim();

        logger.info(`Acquiring lyrics for: "${title}" by "${artist}"`, 'LYRICS');

        let result = await this.searchLrclib(title, artist, album, duration);
        if (result.success && (result.data?.syncedLyrics || result.data?.plainLyrics)) {
            return this.formatResult(result);
        }

        result = await this.searchLrclibBest(title, artist);
        if (result.success && (result.data?.syncedLyrics || result.data?.plainLyrics)) {
            return this.formatResult(result);
        }

        if (albumArtist && albumArtist !== artist) {
            result = await this.searchLrclibBest(title, albumArtist);
            if (result.success && (result.data?.syncedLyrics || result.data?.plainLyrics)) {
                return this.formatResult(result);
            }
        }

        const cleanTitle = this.cleanTitle(title);
        const cleanArtist = artist.split(/[,&]/)[0]!.trim();
        const cleanAlbumArtist = albumArtist ? albumArtist.split(/[,&]/)[0]!.trim() : '';

        if (cleanTitle !== title || (cleanArtist !== artist && cleanArtist !== '')) {
            logger.warn(
                `Retrying lyrics with cleaned metadata: "${cleanTitle}" by "${cleanArtist}"`
            );
            result = await this.searchLrclibBest(cleanTitle, cleanArtist);
            if (result.success && (result.data?.syncedLyrics || result.data?.plainLyrics)) {
                return this.formatResult(result);
            }
        }

        if (albumArtist && cleanAlbumArtist !== albumArtist && cleanAlbumArtist !== cleanArtist) {
            logger.warn(
                `Retrying lyrics with cleaned album artist: "${cleanTitle}" by "${cleanAlbumArtist}"`
            );
            result = await this.searchLrclibBest(cleanTitle, cleanAlbumArtist);
            if (result.success && (result.data?.syncedLyrics || result.data?.plainLyrics)) {
                return this.formatResult(result);
            }
        }

        result = await this.searchGenius(title, artist);
        if (result.success && result.data?.plainLyrics) {
            return this.formatResult(result);
        }

        if (cleanTitle !== title || cleanArtist !== artist) {
            result = await this.searchGenius(cleanTitle, cleanArtist);
            if (result.success && result.data?.plainLyrics) {
                return this.formatResult(result);
            }
        }

        // Final desperate attempt: Search title only on LRCLIB (risky but better than nothing)
        if (title.length > 5) {
            result = await this.searchLrclibBest(cleanTitle, '');
            if (result.success && (result.data?.syncedLyrics || result.data?.plainLyrics)) {
                // Verify duration if possible to avoid wrong song
                if (
                    duration > 0 &&
                    result.data?.duration &&
                    Math.abs(result.data.duration - duration) > 15
                ) {
                    logger.debug(
                        `Lyrics duration mismatch for "${title}": found ${result.data.duration}s, expected ${duration}s. Skipping.`,
                        'LYRICS'
                    );
                } else {
                    return this.formatResult(result);
                }
            }
        }

        return { success: false, error: 'No lyrics found from any source' };
    }

    cleanTitle(title: string) {
        return title
            .replace(/\s*\(feat\..*?\)/gi, '')
            .replace(/\s*\(ft\..*?\)/gi, '')
            .replace(/\s*\[feat\..*?\]/gi, '')
            .replace(/\s*\[ft\..*?\]/gi, '')
            .replace(/\s*\(with.*?\)/gi, '')
            .replace(/\s*\(.*?remaster.*?\)/gi, '')
            .replace(/\s*\[.*?remaster.*?\].*?/gi, '')
            .replace(/\s*\(live.*?\)/gi, '')
            .replace(/\s*\[live.*?\].*?/gi, '')
            .replace(/\s*\(radio edit\)/gi, '')
            .replace(/\s*- radio edit/gi, '')
            .replace(/\s*- remastered/gi, '')
            .replace(/\s*\(instrumental.*?\)/gi, '')
            .replace(/\s*\[instrumental.*?\]/gi, '')
            .replace(/\s*\(orchestral.*?\)/gi, '')
            .replace(/\s*\[orchestral.*?\]/gi, '')
            .replace(/\s*\(acoustic.*?\)/gi, '')
            .replace(/\s*\[acoustic.*?\]/gi, '')
            .replace(/\s*\(explicit.*?\)/gi, '')
            .replace(/\s*\[explicit.*?\]/gi, '')
            .replace(/\s*\(clean.*?\)/gi, '')
            .replace(/\s*\[clean.*?\]/gi, '')
            .replace(/\s*\(version.*?\)/gi, '')
            .replace(/\s*\[version.*?\]/gi, '')
            .replace(/\s*- version/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    formatResult(result: LyricsSearchResult): ProcessedLyrics {
        return {
            success: true,
            source: result.source,
            syncedLyrics: result.data?.syncedLyrics,
            synced: result.data?.syncedLyrics,
            plainLyrics: result.data?.plainLyrics,
            parsedLyrics: this.parseLrc(result.data?.syncedLyrics),
            syltFormat: this.toSylt(result.data?.syncedLyrics),
            instrumental: result.data?.instrumental
        };
    }

    formatForDisplay(lyrics: ProcessedLyrics | null, maxLines = 10) {
        if (!lyrics) return 'No lyrics available';

        if (lyrics.syncedLyrics) {
            const parsed = this.parseLrc(lyrics.syncedLyrics);
            if (parsed) {
                return (
                    parsed
                        .slice(0, maxLines)
                        .map((l) => `[${l.timeStr}] ${l.text}`)
                        .join('\n') + (parsed.length > maxLines ? '\n...' : '')
                );
            }
        }

        if (lyrics.plainLyrics) {
            const lines = lyrics.plainLyrics.split('\n').slice(0, maxLines);
            return (
                lines.join('\n') + (lyrics.plainLyrics.split('\n').length > maxLines ? '\n...' : '')
            );
        }

        return 'No lyrics available';
    }
}

export default LyricsProvider;
