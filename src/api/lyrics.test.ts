import { describe, expect, it, vi } from 'vitest';
import LyricsProvider from './lyrics.js';

const page = `<!doctype html><html><body>
<div class="header">Not lyrics</div>
<div data-lyrics-container="true" class="x">First &amp; line<br>Second <a href="/1"><span>linked<br/>words</span></a><!-- hidden --></div>
<div data-lyrics-container="false">Skipped</div>
<div data-lyrics-container="true"><i>It&#x27;s</i> caf&eacute;</div>
</body></html>`;

function providerFor(html: string) {
    const provider = new LyricsProvider();
    const get = vi
        .fn()
        .mockResolvedValueOnce({
            data: {
                response: { sections: [{ hits: [{ result: { url: 'https://genius.com/x' } }] }] }
            }
        })
        .mockResolvedValueOnce({ data: html });
    Object.assign(provider, { client: { get } });
    return provider;
}

describe('searchGenius', () => {
    it('reads every lyrics container and keeps line breaks', async () => {
        const result = await providerFor(page).searchGenius('Title', 'Artist');
        expect(result.data?.plainLyrics).toBe("First & line\nSecond linked\nwords\n\nIt's café");
    });

    it('fails when the page has no lyrics', async () => {
        const result = await providerFor('<p>Nothing</p>').searchGenius('Title', 'Artist');
        expect(result).toEqual({ success: false, error: 'Lyrics content not found' });
    });
});
