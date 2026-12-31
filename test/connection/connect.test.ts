import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

const logged: string[] = [];
vi.mock('../../src/views/outputChannel', () => ({ log: (l: string) => { logged.push(l); }, logError: (l: string) => { logged.push(l); }, debug: () => {}, showOutput: () => {} }));
vi.mock('../../src/api/signalr', () => ({ getSignalRClient: () => ({ connect: vi.fn(), disconnect: vi.fn(), onMessage: () => () => {} }) }));

import { registerProjectCommands } from '../../src/commands/projectCommands';
import { getApiKey, initializeApiKeyStorage, setApiKey } from '../../src/utils/config';
import { licenseBody, stubServer } from './helpers';

const commands = (vscode as any).commands;
const PING = { '/api/health/ping': {}, '/api/health': {} };
const NO_PROJECT = { status: 409, body: { success: false, message: 'Select a project instance before calling a project API endpoint.' } };
const REFUSED = { status: 401, body: { success: false, message: 'API key does not match this installation.' } };

let tree: any;
/** Runs the public connect command with fresh providers. */
async function connect(): Promise<void> {
    tree = { setConnected: vi.fn(), preloadProjectData: vi.fn(), refresh: vi.fn(), setBusy: vi.fn(), clearBusy: vi.fn() };
    registerProjectCommands({ subscriptions: [] } as any, tree, { startMonitoring: vi.fn(), stopMonitoring: vi.fn() } as any, { discoverTests: vi.fn() } as any, { setConnected: vi.fn(), setNoProject: vi.fn() } as any);
    await commands.executeCommand('tiaConnect.connect');
}
/** Last value published for a VS Code context key. */
const contextValue = (key: string) => commands.executed.filter((e: any) => e.command === 'setContext' && e.args[0] === key).at(-1)?.args[1];

beforeEach(async () => {
    logged.length = 0;
    commands.reset();
    (vscode.workspace as any).isTrusted = true;
    vi.restoreAllMocks();
    const secrets = new Map<string, string>();
    await initializeApiKeyStorage({ secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } } } as any);
    await setApiKey('');
    const gate = await import('../../src/security/licenseGate').catch(() => undefined);
    gate?.resetLicenseCache();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('T-IA Connect decides, the extension reports', () => {
    it('never shows "connected" with a refused key, and keeps no refused key', async () => {
        vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValue('wrong-key');
        const messages: string[] = [];
        vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async (...a: any[]) => { messages.push(a[0]); });
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (...a: any[]) => { messages.push(a[0]); });
        stubServer({ ...PING, '/api/license/features': REFUSED, '/api/projects/overview': REFUSED });
        await connect();
        expect(tree.setConnected).not.toHaveBeenCalledWith(true);
        expect(contextValue('tiaConnect.connected')).not.toBe(true);
        expect(getApiKey()).toBe('');
        expect(messages.join('\n')).toContain('API key does not match this installation.');
        expect(logged.join('\n')).not.toContain('wrong-key');
    });

    it('refuses an accepted key whose licence is not valid and shows the reason', async () => {
        await setApiKey('good');
        const messages: string[] = [];
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (...a: any[]) => { messages.push(a[0]); });
        vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async (...a: any[]) => { messages.push(a[0]); });
        stubServer({ ...PING, '/api/license/features': { status: 403, body: { success: false, message: 'License required. Renew your subscription.' } }, '/api/projects/overview': { status: 403, body: { success: false, message: 'License required. Renew your subscription.' } } });
        await connect();
        expect(tree.setConnected).not.toHaveBeenCalledWith(true);
        expect(messages.join('\n')).toContain('License required. Renew your subscription.');
    });

    it('does not connect without a key', async () => {
        vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValue(undefined);
        const { featureCalls } = stubServer({ ...PING, '/api/health': REFUSED });
        await connect();
        expect(tree.setConnected).not.toHaveBeenCalledWith(true);
        // Any call without a key makes T-IA Connect warn its user that "an AI client is trying to connect without an API key".
        expect(featureCalls().filter(call => !call.path.startsWith('/api/health')).map(call => call.path)).toEqual([]);
    });

    it('connects without a key when T-IA Connect asks for none', async () => {
        const prompt = vi.spyOn(vscode.window as any, 'showInputBox');
        stubServer({ ...PING, '/api/license/features': { body: licenseBody({ hasApi: true, hasAi: true }) }, '/api/projects/overview': NO_PROJECT });
        await connect();
        expect(tree.setConnected).toHaveBeenCalledWith(true);
        expect(prompt).not.toHaveBeenCalled();
    });
});

describe('Giving up the entry of a new key changes nothing', () => {
    const linked = { ...PING, '/api/license/features': { body: licenseBody({ hasApi: true, hasAi: true }) }, '/api/projects/overview': NO_PROJECT };
    /** Connects with a working key, then forgets what was published so far. */
    async function linkThenEnterKey(typed: string | undefined): Promise<void> {
        await setApiKey('good');
        stubServer(linked);
        await connect();
        expect(contextValue('tiaConnect.connected')).toBe(true);
        tree.setConnected.mockClear();
        stubServer({ ...linked, '/api/license/features': REFUSED });
        vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValue(typed);
        vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValue('Cancel');
        await commands.executeCommand('tiaConnect.enterApiKey');
    }
    it.each([['Escape', undefined], ['a wrong key, then Cancel', 'wrong-key']])('%s keeps the working connection', async (_name, typed) => {
        await linkThenEnterKey(typed);
        expect(contextValue('tiaConnect.connected')).toBe(true);
        expect(contextValue('tiaConnect.needsKey')).toBe(false);
        expect(tree.setConnected).not.toHaveBeenCalledWith(false);
        expect(getApiKey()).toBe('good');
    });
});

describe('Server up without a project', () => {
    it('connects and says that no project is open', async () => {
        await setApiKey('good');
        stubServer({ '/api/health/ping': {}, '/api/health': { status: 400, body: { success: false, message: 'No project' } }, '/api/license/features': { body: licenseBody({ hasApi: true, hasAi: true }) }, '/api/projects/overview': NO_PROJECT });
        await connect();
        expect(tree.setConnected).toHaveBeenCalledWith(true);
        expect(contextValue('tiaConnect.serverNotRunning')).toBe(false);
        expect(logged.join('\n')).toContain('no project open');
    });
});
