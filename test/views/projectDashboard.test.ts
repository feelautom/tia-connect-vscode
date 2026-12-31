import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectOverview } from '../../src/api/types';

vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn() }));

/** Panel whose closing can be triggered by the test, as when the user closes the tab. */
function fakePanel() {
    let onDispose = () => {};
    return {
        title: '',
        webview: { html: '' },
        reveal: vi.fn(),
        onDidDispose: (callback: () => void) => { onDispose = callback; return { dispose: () => {} }; },
        dispose: () => onDispose(),
    };
}

/** Overview of one project, with as many devices as asked, so that a refresh changes the page. */
function project(name: string, deviceNames: string[] = []): ProjectOverview {
    return {
        Name: name, Path: `C:\\Projects\\${name}\\${name}.ap21`, Devices: deviceNames.map(Name => ({ Name })),
    } as unknown as ProjectOverview;
}

describe('project dashboard', () => {
    let dashboard: typeof import('../../src/views/projectDashboard');
    let panels: ReturnType<typeof fakePanel>[];

    beforeEach(async () => {
        vi.resetModules();
        panels = [];
        // The module under test gets a fresh copy of the mock after the reset: spy on that copy.
        const { window } = await import('vscode');
        vi.spyOn(window, 'createWebviewPanel').mockImplementation(((_viewType: string, title: string) => {
            const panel = fakePanel();
            panel.title = title;
            panels.push(panel);
            return panel;
        }) as any);
        dashboard = await import('../../src/views/projectDashboard');
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it('opens when a project is loaded', () => {
        dashboard.updateProjectDashboard(project('Cell'));
        expect(panels).toHaveLength(1);
    });

    it('refreshes the page without taking the front when the same project is reloaded', () => {
        dashboard.updateProjectDashboard(project('Cell'));
        dashboard.updateProjectDashboard(project('Cell', ['PLC_NEW']));
        expect(panels).toHaveLength(1);
        expect(panels[0].reveal).not.toHaveBeenCalled();
        expect(panels[0].webview.html).toContain('PLC_NEW');
    });

    it('stays closed when the user closed it and the same project is reloaded', () => {
        dashboard.updateProjectDashboard(project('Cell'));
        panels[0].dispose();
        dashboard.updateProjectDashboard(project('Cell'));
        expect(panels).toHaveLength(1);
    });

    it('comes to the front when another project is loaded', () => {
        dashboard.updateProjectDashboard(project('Cell'));
        dashboard.updateProjectDashboard(project('Test'));
        expect(panels[0].reveal).toHaveBeenCalledTimes(1);
    });

    it('names the tab after the project it shows', () => {
        dashboard.updateProjectDashboard(project('Cell'));
        expect(panels[0].title).toContain('Cell');
        dashboard.updateProjectDashboard(project('Test'));
        expect(panels[0].title).toContain('Test');
        expect(panels[0].title).not.toContain('Cell');
    });

    it('opens again when the project was closed, then loaded again', () => {
        dashboard.updateProjectDashboard(project('Cell'));
        dashboard.disposeProjectDashboard();
        dashboard.updateProjectDashboard(project('Cell'));
        expect(panels).toHaveLength(2);
    });

    it('comes to the front, or opens again, when the user asks for it', () => {
        dashboard.showProjectDashboard(project('Cell'));
        dashboard.showProjectDashboard(project('Cell'));
        expect(panels[0].reveal).toHaveBeenCalledTimes(1);
        panels[0].dispose();
        dashboard.showProjectDashboard(project('Cell'));
        expect(panels).toHaveLength(2);
    });

    describe('content', () => {
        /** Shows a project and gives the HTML of its page. */
        const page = (overview: unknown): string => { dashboard.showProjectDashboard(overview as ProjectOverview); return panels[0].webview.html; };
        /** Commands started by the links of a page. The arguments are decoded twice, as VS Code does. */
        const commands = (html: string) => [...html.matchAll(/href="command:([\w.]+)(?:\?([^"]*))?"/g)]
            .map(([, command, args]) => ({ command, args: args ? JSON.parse(decodeURIComponent(decodeURIComponent(args))) : undefined }));

        // As T-IA Connect 3.0.314 gives it: the order number and the firmware are only in the main module.
        const cpu = {
            Name: 'PLC & "1"', Type: 'Station', ArticleNumber: null, Version: null,
            MainModule: { TypeName: 'CPU 1511-1 PN', Classification: 'CPU', ArticleNumber: '6ES7 511-1AK02-0AB0', Version: 'V2.9' },
            Blocks: ['OB', 'FB', 'FB', 'InstanceDB', 'GlobalDB', 'ArrayDB', 'New'].map((Type, i) => ({ Name: `B${i}`, Type })),
            TagTables: [{ Name: 'Tags <1>', TagCount: 1 }], Udts: [{ Name: 'UDT_Motor' }],
        };

        it('shows the order number and firmware of the main module, and the blocks by family', () => {
            const html = page({ ...project('Cell'), Devices: [cpu] });
            expect(html).toContain('CPU 1511-1 PN, 6ES7 511-1AK02-0AB0, V2.9');
            expect([...html.matchAll(/class="key \w+">([^<]*)</g)].map(match => match[1])).toEqual(['1 OB', '2 FB', '3 DB', '1 New']);
            expect(html).toContain('7 blocks');
            expect(html).toContain('Tags &lt;1&gt;');
            expect(html).not.toContain('Tags <1>');
        });

        it('starts only commands of the extension, on the device of the card, and asks VS Code to refuse the others', async () => {
            const found = commands(page({ ...project('Cell'), Devices: [cpu] }));
            expect(found.find(link => link.command === 'tiaConnect.compileDevice')?.args[0].deviceName).toBe('PLC & "1"');
            expect(found.find(link => link.command === 'tiaConnect.openTagTable')?.args[0]).toMatchObject({ deviceName: 'PLC & "1"', tagTableName: 'Tags <1>' });

            const { window } = await import('vscode');
            const { enableScripts, enableCommandUris } = vi.mocked(window.createWebviewPanel).mock.calls[0][3] as any;
            const { contributes } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
            const known = [...contributes.commands.map((entry: any) => entry.command), 'tiaCopilotChat.focus'];
            expect(enableScripts).toBe(false);
            expect(enableCommandUris.filter((command: string) => !known.includes(command))).toEqual([]);
            expect(found.filter(link => !enableCommandUris.includes(link.command))).toEqual([]);
        });

        it('keeps a name that looks like an encoded text', () => {
            const html = page({ ...project('Cell'), Devices: [{ ...cpu, Name: 'PLC%201', TagTables: [{ Name: 'Rate%20max', TagCount: 1 }] }] });
            expect(commands(html).find(link => link.command === 'tiaConnect.openTagTable')?.args[0]).toMatchObject({ deviceName: 'PLC%201', tagTableName: 'Rate%20max' });
        });

        it('gives one card per device, without compile or export for a device that has no program', () => {
            const html = page({ ...project('Cell'), Devices: [cpu, { ...cpu, Name: 'PLC_2' }, { Name: 'HMI_1', MainModule: { TypeName: 'KTP700', Classification: 'HM' }, Blocks: [], TagTables: [], Udts: [] }] });
            expect(html.match(/<section class="card">/g)).toHaveLength(3);
            expect(commands(html).filter(link => link.command === 'tiaConnect.compileDevice')).toHaveLength(2);
            expect(html).toContain('KTP700');
        });

        it('explains an empty project, and always links to FeelAutom', () => {
            const html = page(project('Empty'));
            expect(html).toContain('No devices found.');
            expect(commands(html).map(link => link.command)).toEqual(['tiaCopilotChat.focus', 'tiaConnect.switchProject', 'tiaConnect.refreshProject']);
            expect(html).toContain('href="https://feelautom.fr"');
        });
    });
});
