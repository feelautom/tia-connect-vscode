import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

const logged: string[] = [];
vi.mock('../../src/views/outputChannel', () => ({ log: (l: string) => { logged.push(l); }, logError: (l: string) => { logged.push(l); }, debug: () => {}, showOutput: () => {} }));
vi.mock('../../src/api/signalr', () => ({ getSignalRClient: () => ({ connected: false, connect: vi.fn(), disconnect: vi.fn(), onMessage: () => () => {} }) }));

import { registerProjectCommands } from '../../src/commands/projectCommands';
import { ProjectTreeProvider } from '../../src/providers/projectTreeProvider';
import { checkAiAccess, resetLicenseCache } from '../../src/security/licenseGate';
import { initializeApiKeyStorage, setApiKey } from '../../src/utils/config';
import { licenseBody, ScriptedReply, stubServer } from './helpers';

const commands = (vscode as any).commands;
const TARGET = 'C:\\P\\B.ap21';
/** Answer of T-IA Connect 3.0.0 when the open project holds unsaved changes (27/12/2026). */
const MODIFIED = '[open_project_modified] The job was rejected for the reported business reason. Nothing was written.';

/** Answer of one finished job, with the exact shape of GET /api/jobs/{id} read on T-IA Connect 3.0.0. */
const job = (status: string, message?: string, code = 'job_failed'): ScriptedReply => ({
    body: { response: { success: true, data: {
        id: 'j', status, description: 'Job', result: null, progress: 0, progressMessage: null,
        errorMessage: message ?? null, error: message ? { code, message, operationState: 'failed' } : null,
    } }, success: true },
});
/** The broker entry of GET /api/instances: it routes requests and never holds a project. */
const BROKER = { instanceId: 'main', role: 'Broker', isBroker: true, isActive: false, port: 9000, state: 'Running', selectable: false, projectTransition: 'none' };
/** One project instance as GET /api/instances of T-IA Connect 3.0.314 describes it; selected and without project by default. */
const instance = (over: Record<string, unknown> = {}) => ({
    instanceId: 'Fa246a1f', role: 'Project', isBroker: false, isActive: true, port: 9001, projectName: null, projectPath: null,
    state: 'Running', healthStatus: 'no_project', healthy: true, selectable: true, projectTransition: 'none', ...over,
});
/** Refusal of T-IA Connect 3.0.314 while no project instance is selected (29/12/2026). */
const NO_INSTANCE: ScriptedReply = { status: 409, body: { success: false, message: 'Select a project instance before using project features.' } };
const submitted = (jobId: string): ScriptedReply => ({ status: 202, body: { success: true, data: { jobId } } });

describe('switching to another project', () => {
    let tree: any;
    /** How many times the project overview was asked to T-IA Connect during the last switch. */
    let overviewReads = 0;
    let shown: { info: string[]; error: string[] };

    beforeEach(async () => {
        logged.length = 0;
        commands.reset();
        (vscode.workspace as any).isTrusted = true;
        vi.restoreAllMocks();
        const secrets = new Map<string, string>();
        await initializeApiKeyStorage({ secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } } } as any);
        await setApiKey('good');
        resetLicenseCache();
        shown = { info: [], error: [] };
        vi.spyOn(vscode.window as any, 'showInformationMessage').mockImplementation(async (m: any) => { shown.info.push(m); });
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (m: any) => { shown.error.push(m); });
        tree = { setConnected: vi.fn(), refresh: vi.fn(), setBusy: vi.fn(), clearBusy: vi.fn() };
        registerProjectCommands({ subscriptions: [] } as any, tree, { startMonitoring: vi.fn(), stopMonitoring: vi.fn() } as any, { discoverTests: vi.fn() } as any);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    /**
     * Picks project B from the recent list while project A is open. `answer` is the user's choice about unsaved
     * changes; `close` and `open` are the results of the two jobs, the second one after `openingMs`; `extra` replaces or
     * adds answers. Returns the posts sent to T-IA Connect.
     */
    async function switchTo(close: ScriptedReply, open: ScriptedReply, answer?: string, openingMs = 0, extra: Parameters<typeof stubServer>[0] = {}): Promise<string[]> {
        vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValue(answer);
        const pick = vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => items.find((i: any) => i.projectPath === TARGET));
        let closes = 0, opening = 0;
        overviewReads = 0;
        const { calls } = stubServer({
            '/api/projects': { body: { success: true, data: [] } },
            '/api/projects/overview': () => {
                overviewReads++;
                return open.body && JSON.stringify(open.body).includes('Failed')
                    ? { status: 409, body: { success: false, message: 'No project is open.' } }
                    : { body: { success: true, data: { Name: 'B', Path: TARGET, Devices: [] } } };
            },
            '/api/projects/history': { body: { success: true, data: [{ path: TARGET, name: 'B', lastOpened: '2026-12-27T10:00:00Z' }] } },
            'POST /api/projects/actions/close': () => submitted(closes++ === 0 ? 'close' : 'close-again'),
            'POST /api/projects/actions/open': () => { opening = Date.now(); return submitted('open'); },
            '/api/jobs/close': close,
            '/api/jobs/close-again': job('Completed'),
            '/api/jobs/open': () => (Date.now() - opening >= openingMs ? open : job('Running')),
            '/api/instances': { body: { success: true, data: [BROKER, instance()] } },
            ...extra,
        });
        await commands.executeCommand('tiaConnect.switchProject');
        expect((pick.mock.calls[0][0] as any[]).map(i => i.description).join()).not.toContain('Invalid Date');
        return calls.filter(call => call.method === 'POST' && /^\/api\/project(s|-instances)\//.test(call.path)).map(call => call.path);
    }

    it('opens the chosen project after closing an unchanged one', async () => {
        expect(await switchTo(job('Completed'), job('Completed'))).toEqual(['/api/projects/actions/close', '/api/projects/actions/open']);
        expect(shown.info.join()).toContain('B.ap21');
    });

    it.each([['Save', 'saveModifiedProject=true'], ["Don't Save", 'discardModifiedProject=true']])('asks about unsaved changes: %s', async (answer, option) => {
        const posts = await switchTo(job('Failed', MODIFIED, 'open_project_modified'), job('Completed'), answer);
        expect(posts).toEqual(['/api/projects/actions/close', `/api/projects/actions/close?${option}`, '/api/projects/actions/open']);
    });

    it('leaves the open project alone when the user cancels', async () => {
        const posts = await switchTo(job('Failed', MODIFIED, 'open_project_modified'), job('Completed'));
        expect(posts).toEqual(['/api/projects/actions/close']);
        expect(shown.info).toEqual([]);
        expect(tree.refresh).not.toHaveBeenCalled();
    });

    it('stops with the reason when the open project cannot be closed', async () => {
        const posts = await switchTo(job('Failed', 'TIA Portal is busy.'), job('Completed'));
        expect(posts).toEqual(['/api/projects/actions/close']);
        expect(shown.error.join()).toContain('TIA Portal is busy.');
        expect(shown.error.join()).not.toContain('object Object');
        expect(shown.info).toEqual([]);
    });

    describe('without a selected project instance', () => {
        /**
         * Plays a T-IA Connect whose broker refuses every project call until an instance is selected, like 3.0.314.
         * Returns the posts and the bodies sent to select an instance.
         */
        async function switchWith(instances: unknown[], extra: Parameters<typeof stubServer>[0] = {}) {
            let selected = false;
            const selections: any[] = [];
            const posts = await switchTo(job('Completed'), job('Completed'), undefined, 0, {
                '/api/instances': { body: { success: true, data: [BROKER, ...instances] } },
                'POST /api/projects/actions/close': NO_INSTANCE,
                'POST /api/projects/actions/open': () => (selected ? submitted('open') : NO_INSTANCE),
                'POST /api/project-instances/actions/start': { body: { success: true, data: instance({ instanceId: 'NewOne', port: 9002, isActive: false }) } },
                'POST /api/project-instances/actions/select': () => { selected = true; return { body: { success: true, data: {} } }; },
                ...extra,
            });
            const calls = (globalThis.fetch as any).mock.calls;
            for (const [url, init] of calls) { if (String(url).endsWith('/actions/select')) { selections.push(JSON.parse(init.body)); } }
            return { posts, selections };
        }

        it('starts an instance, selects it, then opens the project', async () => {
            const { posts, selections } = await switchWith([]);
            expect(posts).toEqual(['/api/projects/actions/close', '/api/project-instances/actions/start', '/api/project-instances/actions/select', '/api/projects/actions/open']);
            expect(selections).toEqual([{ InstanceId: 'NewOne', Port: 9002 }]);
            expect(shown.error).toEqual([]);
            expect(shown.info.join()).toContain('B.ap21');
        });

        it('reuses a free instance instead of starting another one', async () => {
            const { posts, selections } = await switchWith([instance({ isActive: false })]);
            expect(posts).not.toContain('/api/project-instances/actions/start');
            expect(selections).toEqual([{ InstanceId: 'Fa246a1f', Port: 9001 }]);
            expect(shown.info.join()).toContain('B.ap21');
        });

        it.each([
            ['holds another project', { projectName: 'A', projectPath: 'C:\\P\\A.ap21', healthStatus: 'ready' }],
            ['holds a project whose path is hidden from this key', { healthStatus: 'ready' }],
            ['is opening a project', { projectTransition: 'opening', selectable: false }],
            ['belongs to another T-IA Connect process', { state: 'Registered', healthStatus: 'registered', projectTransition: undefined }],
            ['T-IA Connect does not offer, such as a stopped one', { state: 'Stopped', healthy: false, selectable: false, healthStatus: 'unhealthy' }],
        ])('never takes an instance that %s', async (_why, over) => {
            const { selections } = await switchWith([instance({ isActive: false, ...over })]);
            expect(selections).toEqual([{ InstanceId: 'NewOne', Port: 9002 }]);
        });

        it('shows the reason of T-IA Connect when no instance can be started', async () => {
            const { posts } = await switchWith([], {
                'POST /api/project-instances/actions/start': { status: 409, body: { success: false, message: 'Maximum 1 open projects reached.' } },
            });
            expect(posts).not.toContain('/api/projects/actions/open');
            expect(shown.error.join()).toContain('Maximum 1 open projects reached.');
            expect(shown.info).toEqual([]);
        });
    });

    it('starts an instance when closing the project ended the selected one', async () => {
        const posts = await switchTo(job('Completed'), job('Completed'), undefined, 0, {
            '/api/instances': { body: { success: true, data: [BROKER] } },
            'POST /api/project-instances/actions/start': { body: { success: true, data: instance({ instanceId: 'NewOne', port: 9002 }) } },
            'POST /api/project-instances/actions/select': {},
        });
        expect(posts).toEqual(['/api/projects/actions/close', '/api/project-instances/actions/start', '/api/project-instances/actions/select', '/api/projects/actions/open']);
    });

    it('opens at once in the selected instance, even while T-IA Connect still says that it is closing', async () => {
        let reads = 0;
        const posts = await switchTo(job('Completed'), job('Completed'), undefined, 0, {
            // An instance started by the window of T-IA Connect stays "closing" about 30 s, then it is stopped.
            '/api/instances': () => { reads++; return { body: { success: true, data: [BROKER, instance({ projectTransition: 'closing', selectable: false, healthStatus: 'project_transitioning', projectPath: 'C:\\P\\A.ap21' })] } }; },
        });
        expect(posts).toEqual(['/api/projects/actions/close', '/api/projects/actions/open']);
        expect(reads).toBe(1);
    });

    it('leaves the selected instance when it holds another project', async () => {
        const posts = await switchTo(job('Completed'), job('Completed'), undefined, 0, {
            '/api/instances': { body: { success: true, data: [BROKER, instance({ projectName: 'C', projectPath: 'C:\\P\\C.ap21', healthStatus: 'ready' })] } },
            'POST /api/project-instances/actions/start': { body: { success: true, data: instance({ instanceId: 'NewOne', port: 9002 }) } },
            'POST /api/project-instances/actions/select': {},
        });
        expect(posts).toEqual(['/api/projects/actions/close', '/api/project-instances/actions/start', '/api/project-instances/actions/select', '/api/projects/actions/open']);
    });

    it('opens directly with a T-IA Connect that has no list of instances', async () => {
        const posts = await switchTo(job('Completed'), job('Completed'), undefined, 0, { '/api/instances': { status: 404, body: { success: false, message: 'HTTP 404' } } });
        expect(posts).toEqual(['/api/projects/actions/close', '/api/projects/actions/open']);
    });

    it('never announces a project that did not open', async () => {
        await switchTo(job('Completed'), job('Failed', 'Project file not found.'));
        expect(shown.info).toEqual([]);
        expect(shown.error.join()).toContain('Project file not found.');
    });

    /**
     * Asks for the first level like VS Code 1.151 does: the first change is served at once but asynchronously, and the
     * changes of the next 200 ms are served together at the end. Asking inside the event would hide a double load.
     */
    function redrawLikeVsCode(real: ProjectTreeProvider): void {
        let waiting = false, again = false;
        const draw = () => { setTimeout(() => void real.getChildren(), 0); };
        real.onDidChangeTreeData(() => {
            if (waiting) { again = true; return; }
            waiting = true;
            draw();
            setTimeout(() => { waiting = false; if (again) { again = false; draw(); } }, 200);
        });
    }

    it.each([
        ['the new project once', job('Completed'), ['B'], 1],
        ['nothing of the closed project when the new one does not open', job('Failed', 'Project file not found.'), [], 1],
    ])('shows %s', async (_title, open, expected, reads) => {
        commands.reset();
        const real = new ProjectTreeProvider();
        const loaded: string[] = [];
        real.setConnected(true);
        real.preloadProjectData({ Name: 'A', Path: 'C:\\P\\A.ap21', Devices: [] } as any);
        real.onProjectLoaded(overview => { loaded.push(overview.Name); });
        redrawLikeVsCode(real);
        registerProjectCommands({ subscriptions: [] } as any, real, { startMonitoring: vi.fn(), stopMonitoring: vi.fn() } as any, { discoverTests: vi.fn() } as any);
        // The opening lasts longer than the 200 ms of VS Code, as a real one always does.
        await switchTo(job('Completed'), open, undefined, 300);
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(loaded).toEqual(expected);
        expect(overviewReads).toBe(reads);
    });

    it('stops the AI tools once the user has disconnected', async () => {
        stubServer({ '/api/license/features': { body: licenseBody({ hasAi: true }) } });
        expect((await checkAiAccess()).allowed).toBe(true);
        vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => items[0]);
        await commands.executeCommand('tiaConnect.disconnect');
        expect(await checkAiAccess()).toMatchObject({ allowed: false, reason: expect.stringContaining('disconnected') });
    });
});
