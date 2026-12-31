import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * Languages shipped besides English, named exactly like the VS Code locale. VS Code reads bundle.l10n.<locale>.json
 * without falling back from pt-br to pt or from zh-cn to zh, so a shorter file name would leave the messages in English.
 */
const LANGUAGES = ['de', 'es', 'fr', 'it', 'pl', 'pt-br', 'ru', 'zh-cn'];
const WALKTHROUGH = path.resolve('resources/walkthrough');

/** Reads one flat translation file of the repository. */
function readJson(file: string): Record<string, string> {
    return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/, '')) as Record<string, string>;
}

/** Placeholders such as {0} and command links must survive translation, whatever their order in the sentence. */
function technicalParts(text: string): string[] {
    return (text.match(/\{\d+\}|\]\([^)]*\)/g) ?? []).sort();
}

/**
 * Shape of one guide step: bold texts, arrows, and what each line is (blank, rule, list item or text). The guide holds no
 * link nor parameter, so only its shape can show that a line or a step was lost in translation.
 */
function guideShape(markdown: string): { bold: number; arrows: number; lines: string[] } {
    const lines = markdown.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/)
        .map(line => line.trim() === '' ? 'blank' : line.startsWith('---') ? 'rule' : line.startsWith('- ') ? 'item' : 'text');
    return { bold: (markdown.match(/\*\*[^*]+\*\*/g) ?? []).length, arrows: markdown.split('→').length - 1, lines };
}

describe.each(LANGUAGES)('shipped language %s', language => {
    it('translates every manifest text and keeps links and parameters', () => {
        const english = readJson('package.nls.json');
        const translated = readJson(`package.nls.${language}.json`);
        expect(Object.keys(translated).sort()).toEqual(Object.keys(english).sort());
        for (const key of Object.keys(english)) {
            expect(translated[key].trim(), key).not.toBe('');
            expect(technicalParts(translated[key]), key).toEqual(technicalParts(english[key]));
        }
    });

    it('translates every message and keeps links and parameters', () => {
        const translated = readJson(`l10n/bundle.l10n.${language}.json`);
        // The French bundle is the reference: localization.test.ts proves that it holds every key used by the code.
        expect(Object.keys(translated).sort()).toEqual(Object.keys(readJson('l10n/bundle.l10n.fr.json')).sort());
        for (const [english, text] of Object.entries(translated)) {
            expect(text.trim(), english).not.toBe('');
            expect(technicalParts(text), english).toEqual(technicalParts(english));
        }
    });

    it('translates every step of the getting started guide', () => {
        for (const step of ['install', 'start', 'link', 'project']) {
            const english = fs.readFileSync(path.join(WALKTHROUGH, `${step}.md`), 'utf8');
            const translated = fs.readFileSync(path.join(WALKTHROUGH, `${step}.nls.${language}.md`), 'utf8');
            expect(translated.trim(), step).not.toBe(english.trim());
            expect(technicalParts(translated), step).toEqual(technicalParts(english));
            expect(guideShape(translated), step).toEqual(guideShape(english));
        }
    });

    // Longest texts seen complete on a 1440 pixel wide window with the default side bar; VS Code cuts the longer ones.
    it('keeps the panel name and the step titles short enough to be read', () => {
        const translated = readJson(`package.nls.${language}.json`);
        expect(translated['view.projectExplorer'].length).toBeLessThanOrEqual(16);
        for (const step of ['install', 'start', 'link', 'project']) {
            expect(translated[`walkthrough.${step}.title`].length, step).toBeLessThanOrEqual(39);
        }
    });

    it('uses no long dash', () => {
        const texts = [`package.nls.${language}.json`, `l10n/bundle.l10n.${language}.json`].map(file => Object.values(readJson(file)).join('\n'));
        for (const step of ['install', 'start', 'link', 'project']) texts.push(fs.readFileSync(path.join(WALKTHROUGH, `${step}.nls.${language}.md`), 'utf8'));
        expect(texts.join('\n')).not.toMatch(/[\u2013\u2014]/);
    });
});

it('ships no translation file under another name', () => {
    const found = [...fs.readdirSync('.'), ...fs.readdirSync('l10n'), ...fs.readdirSync(WALKTHROUGH)]
        .map(name => /^(?:package|install|start|link|project)\.nls\.(.+)\.(?:json|md)$|^bundle\.l10n\.(.+)\.json$/.exec(name))
        .filter(match => match !== null).map(match => match[1] ?? match[2]);
    expect([...new Set(found)].sort()).toEqual(LANGUAGES);
});
