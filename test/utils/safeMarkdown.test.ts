import { describe, expect, it } from 'vitest';
import { isAllowedHttpUrl, renderSafeMarkdown } from '../../src/utils/safeMarkdown';

describe('renderSafeMarkdown', () => {
    it('escapes raw HTML and event attributes', () => {
        const html = renderSafeMarkdown('<img src=x onerror="alert(1)">');
        expect(html).not.toContain('<img');
        expect(html).not.toContain('onerror="');
        expect(html).toContain('&lt;img');
    });

    it.each(['javascript:alert(1)', 'data:text/html,test', 'file:///etc/passwd', 'command:test'])('rejects unsafe URL scheme %s', (url) => {
        const html = renderSafeMarkdown(`[click](${url})`);
        expect(html).not.toContain('<a ');
        expect(html).toContain('click');
    });

    it('allows HTTP links and escapes attribute-breaking quotes', () => {
        const html = renderSafeMarkdown('[safe](https://example.com/?q="x")');
        expect(html).toContain('<a href="https://example.com/?q=&quot;x&quot;">safe</a>');
    });

    it('makes block names clickable, accents included, never inside a link', () => {
        const link = (name: string) => `<a class="block-link" href="#" data-block="${name}">${name}</a>`;
        expect(renderSafeMarkdown('Open `FB_Förderband` and FC_1.')).toBe(`<p>Open <code>${link('FB_Förderband')}</code> and ${link('FC_1')}.</p>`);
        expect(renderSafeMarkdown('[FB_1](https://example.com/FB_1)')).toBe('<p><a href="https://example.com/FB_1">FB_1</a></p>');
        expect(renderSafeMarkdown('MYFB_1')).toBe('<p>MYFB_1</p>');
    });

    it('renders tables, with their cells escaped', () => {
        expect(renderSafeMarkdown('| Name | Type |\n|---|:-:|\n| <b> | Bool |\nEnd')).toBe(
            '<table><thead><tr><th>Name</th><th>Type</th></tr></thead><tbody><tr><td>&lt;b&gt;</td><td>Bool</td></tr></tbody></table><p>End</p>');
    });

    it('renders numbered and bulleted lists, keeping the first number', () => {
        expect(renderSafeMarkdown('3. a\n4. b')).toBe('<ol start="3"><li>a</li><li>b</li></ol>');
        expect(renderSafeMarkdown('- a\n* b')).toBe('<ul><li>a</li><li>b</li></ul>');
    });

    it('escapes malicious content inside code fences', () => {
        const html = renderSafeMarkdown('```\n<script>alert(1)</script>\n```');
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
    });
});

describe('isAllowedHttpUrl', () => {
    it('uses protocol semantics without changing the URL text', () => {
        expect(isAllowedHttpUrl('HTTPS://example.com/path')).toBe(true);
        expect(isAllowedHttpUrl(' javascript:alert(1)')).toBe(false);
    });
});
