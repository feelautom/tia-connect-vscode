import * as fs from 'fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const nls = { en: JSON.parse(fs.readFileSync('package.nls.json', 'utf8')), fr: JSON.parse(fs.readFileSync('package.nls.fr.json', 'utf8')) } as Record<string, Record<string, string>>;
const everything = [JSON.stringify(manifest), ...Object.values(nls).map(value => JSON.stringify(value))].join('\n');
const commandIds: string[] = manifest.contributes.commands.map((command: any) => command.command);

describe('First-run path', () => {
    it('never makes a screen depend on a website sign-in', () => {
        expect(everything).not.toContain('tiaConnect.authenticated');
        expect(commandIds.filter(id => /login|logout|register/.test(id))).toEqual([]);
    });

    it('never sends a browser to the download API address', () => {
        expect(everything).not.toContain('/api/download/');
        expect(fs.readFileSync('README.md', 'utf8')).not.toContain('/api/download/');
    });

    it('guides the user through four steps that tick by themselves', () => {
        const steps = manifest.contributes.walkthroughs?.[0]?.steps ?? [];
        expect(steps).toHaveLength(4);
        for (const step of steps) {
            expect(step.completionEvents[0]).toMatch(/^onContext:tiaConnect\./);
            for (const language of ['en', 'fr']) {
                expect(nls[language][step.title.slice(1, -1)], `${language} ${step.id}`).toBeTruthy();
                expect(nls[language][step.description.slice(1, -1)]).toMatch(/\]\(command:tiaConnect\./);
            }
        }
    });

    it('says at the top of the README that T-IA Connect is required', () => {
        const top = fs.readFileSync('README.md', 'utf8').split('\n').slice(0, 12).join('\n');
        expect(top).toMatch(/needs the T-IA Connect software/);
        expect(top).toContain('t-ia-connect.com/en/register?utm_source=vscode-marketplace');
        expect(fs.readFileSync('README.md', 'utf8')).not.toContain('API key is configured automatically');
    });
});

describe('Places of the views', () => {
    it('keeps project, versions and tests together, and declares the Copilot panel on the right', () => {
        expect(manifest.contributes.views.tiaConnect.map((view: any) => view.id)).toEqual(['tiaProjectExplorer', 'tiaVcsExplorer', 'tiaTestExplorer']);
        expect(manifest.contributes.viewsContainers.secondarySidebar.map((container: any) => container.id)).toEqual(['tiaCopilot']);
        expect(manifest.contributes.viewsContainers.panel).toBeUndefined();
    });
});

describe('Manifest safety', () => {
    it('declares the address and the executable as machine settings a workspace cannot change', () => {
        const properties = manifest.contributes.configuration.properties;
        expect(properties['tiaConnect.serverUrl'].scope).toBe('machine');
        expect(properties['tiaConnect.executablePath'].scope).toBe('machine');
        expect(properties['tiaConnect.apiKey']).toBeUndefined();
    });

    it('translates every %key% in English and French', () => {
        const keys = [...JSON.stringify(manifest).matchAll(/"%([\w.]+)%"/g)].map(match => match[1]);
        for (const language of ['en', 'fr']) { expect(keys.filter(key => !nls[language][key]), language).toEqual([]); }
    });

    it('only links to commands that exist', () => {
        const linked = [...Object.values(nls).map(value => JSON.stringify(value)).join('\n').matchAll(/command:(tiaConnect\.\w+)/g)].map(match => match[1]);
        expect(linked.filter(id => !commandIds.includes(id))).toEqual([]);
    });

    it('hides from the palette every command that works on the selected tree item', () => {
        const hidden = (manifest.contributes.menus.commandPalette ?? []).filter((entry: any) => entry.when === 'false').map((entry: any) => entry.command);
        const files = (fs.readdirSync('src', { recursive: true }) as string[]).filter(file => file.endsWith('.ts'));
        const sources = files.map(file => fs.readFileSync(`src/${file}`, 'utf8')).join('\n');
        // A handler that declares a mandatory parameter reads it at once: started from the palette, it would fail.
        const needItem = [...sources.matchAll(/registerWorkspaceCommand\(\s*'([\w.]+)',\s*(?:async\s*)?\(\w+\s*:/g)].map(match => match[1]);
        expect(needItem).toEqual(expect.arrayContaining(['tiaConnect.exportHwConfig', 'tiaConnect.vcsDiffFile']));
        expect(hidden.sort()).toEqual(needItem.filter(id => commandIds.includes(id)).sort());
    });

    it('no longer offers HMI file commands that T-IA Connect 3.0.0 cannot serve', () => {
        expect(commandIds.filter(id => /Hmi/.test(id))).toEqual([]);
    });
});
