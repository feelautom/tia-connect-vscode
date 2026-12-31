import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readme = readFileSync(resolve(process.cwd(), 'README.md'), 'utf8');

describe('Marketplace README commercial copy', () => {
    it('says that the extension is free and that the software needs a plan', () => {
        expect(readme).toContain('This extension is free, but it does not work alone.');
        expect(readme).toContain('It needs the T-IA Connect software, with an active plan');
        expect(readme).toContain('| This VS Code extension | Free |');
        expect(readme).toContain('Active plan required: [see the plans](https://t-ia-connect.com/en/pricing)');
        expect(readme).not.toContain('configured automatically');
    });

    it('only announces functions proven with T-IA Connect 3.0', () => {
        // The GRAPH view shows no sequence yet, so the page must not promise it.
        expect(readme).not.toMatch(/look at GRAPH|GRAPH viewer/i);
        expect(readme).toContain('LAD, FBD and GRAPH blocks cannot be edited in VS Code.');
    });

    it('loads its pictures over https, as the Marketplace requires', () => {
        const pictures = [...readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map(match => match[1]);
        expect(pictures.filter(address => !address.startsWith('https://') || address.endsWith('.svg'))).toEqual([]);
    });

    it('does not reintroduce the obsolete free-trial or tool-count claims', () => {
        expect(readme).not.toContain('create one for free');
        expect(readme).not.toContain('100+ Tools');
        expect(readme).not.toContain('100+ tools');
        expect(readme).not.toContain('393 Tools');
        expect(readme).not.toContain('393 tools');
        expect(readme).not.toContain('free trial available');
    });
});
