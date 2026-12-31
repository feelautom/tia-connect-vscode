import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

vi.mock('../../src/views/outputChannel', () => ({ log: () => {}, logError: () => {}, debug: () => {}, showOutput: () => {} }));
vi.mock('../../src/api/signalr', () => ({ getSignalRClient: () => ({ connect: vi.fn(), disconnect: vi.fn(), onMessage: () => () => {} }) }));

import { registerProjectCommands } from '../../src/commands/projectCommands';
import { SetupMonitor } from '../../src/onboarding/setupMonitor';
import { ProjectTreeProvider } from '../../src/providers/projectTreeProvider';
import { client } from '../../src/api/client';
import { initializeApiKeyStorage, setApiKey } from '../../src/utils/config';
import { licenseBody, ScriptedReply, stubServer } from './helpers';

const commands = (vscode as any).commands;
/** Answer read on T-IA Connect 3.0.0 once its project was closed while VS Code stayed linked. */
const NOT_READY = { status: 409, body: { success: false, message: 'Wait until the selected project is ready before calling this project API endpoint.' } };
const PROJECT = (name: string) => ({ body: { success: true, data: { projectName: name, projectPath: `C:\\P\\${name}.ap21`, devices: [] } } });
const INSTANCE = (name?: string) => ({ body: { success: true, data: [{ isBroker: true, isActive: false }, { isActive: true, projectName: name, projectPath: name && `C:\\P\\${name}.ap21`, projectTransition: 'none' }] } });
const contextValue = (key: string) => commands.executed.filter((e: any) => e.command === 'setContext' && e.args[0] === key).at(-1)?.args[1];

let overview: ScriptedReply;
let instances: ScriptedReply;
let tree: ProjectTreeProvider;
let scm: any;
let actions: any;
let monitor: SetupMonitor;

beforeEach(async () => {
    vi.useFakeTimers();
    commands.reset();
    (vscode.workspace as any).isTrusted = true;
    const secrets = new Map<string, string>();
    await initializeApiKeyStorage({ secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } } } as any);
    await setApiKey('good');
    (await import('../../src/security/licenseGate')).resetLicenseCache();
    overview = PROJECT('A');
    instances = INSTANCE('A');
    stubServer({
        '/api/health/ping': {}, '/api/health': {},
        '/api/license/features': { body: licenseBody({ hasApi: true, hasAi: true }) },
        '/api/projects/overview': () => overview,
        '/api/instances': () => instances,
        '/api/projects/devices': () => NOT_READY,
    });
    tree = new ProjectTreeProvider();
    scm = { startMonitoring: vi.fn(), stopMonitoring: vi.fn(), refresh: vi.fn() };
    actions = { connectSilently: vi.fn(), connectionLost: vi.fn(), projectOpened: vi.fn(), projectClosed: vi.fn() };
    monitor = new SetupMonitor(actions);
    registerProjectCommands({ subscriptions: [] } as any, tree, scm, { discoverTests: vi.fn() } as any, { setConnected: vi.fn(), setNoProject: vi.fn() } as any, monitor);
    await commands.executeCommand('tiaConnect.connect');
});
afterEach(() => { monitor.dispose(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('The project is closed in T-IA Connect while VS Code is linked', () => {
    it('shows step 4 and drops the old tree when the user connects again', async () => {
        expect((await tree.getChildren())[0].label).toBe('A');
        const errors = vi.spyOn(vscode.window as any, 'showErrorMessage');
        overview = NOT_READY;
        await commands.executeCommand('tiaConnect.connect');

        expect(errors).not.toHaveBeenCalled();
        expect(contextValue('tiaConnect.connected')).toBe(true);
        expect(contextValue('tiaConnect.projectOpen')).toBe(false);
        expect(await tree.getChildren()).toEqual([]);
    });

    it('notices the closing by itself, once', async () => {
        overview = NOT_READY;
        instances = INSTANCE();
        for (let pass = 0; pass < 3; pass++) {
            vi.advanceTimersByTime(30_000);
            await monitor.check(true);
        }
        expect(actions.projectClosed).toHaveBeenCalledTimes(1);
        expect(contextValue('tiaConnect.projectOpen')).toBe(false);
    });

    it('notices it at the first call refused for that reason', async () => {
        await client.get('/api/projects/devices').catch(() => undefined);
        expect(actions.projectClosed).toHaveBeenCalledTimes(1);
    });

    it('follows another project opened in T-IA Connect', async () => {
        overview = PROJECT('B');
        instances = INSTANCE('B');
        vi.advanceTimersByTime(30_000);
        await monitor.check(true);
        expect(actions.projectOpened).toHaveBeenCalledTimes(1);
        expect(actions.projectClosed).not.toHaveBeenCalled();
    });

    it('does not read the whole project while nothing changed', async () => {
        const before = (fetch as any).mock.calls.filter((c: any) => c[0].endsWith('/api/projects/overview')).length;
        vi.advanceTimersByTime(30_000);
        await monitor.check(true);
        expect((fetch as any).mock.calls.filter((c: any) => c[0].endsWith('/api/projects/overview')).length).toBe(before);
    });

    it('changes nothing when T-IA Connect cannot tell which project is open', async () => {
        instances = { status: 404, body: { success: false, message: 'HTTP 404' } };
        vi.advanceTimersByTime(30_000);
        await monitor.check(true);
        expect(actions.projectClosed).not.toHaveBeenCalled();
        expect(actions.projectOpened).not.toHaveBeenCalled();
    });
});
