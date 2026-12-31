import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspace } from 'vscode';

const logged: string[] = [];
vi.mock('../../src/views/outputChannel', () => ({
    log: (line: string) => { logged.push(line); }, logError: (line: string) => { logged.push(line); }, debug: () => {}, showOutput: () => {},
}));

import { TiaClient } from '../../src/api/client';
import { compileDevice } from '../../src/api/blocks';
import { discoverRunningInstance, isServerRunning } from '../../src/install/serverDetector';
import { getApiKey, initializeApiKeyStorage, setApiKey } from '../../src/utils/config';
import { isNoProjectMessage } from '../../src/api/errors';
import { SignalRClient } from '../../src/api/signalr';
import { stubServer } from './helpers';

/** Extension context backed by an in-memory secret store. */
function createContext(initial: Record<string, string> = {}) {
    const secrets = new Map(Object.entries(initial));
    return {
        store: secrets,
        secrets: {
            get: async (key: string) => secrets.get(key),
            store: async (key: string, value: string) => { secrets.set(key, value); },
            delete: async (key: string) => { secrets.delete(key); },
        },
    } as any;
}

beforeEach(() => { logged.length = 0; (workspace as any).isTrusted = true; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('T-IA Connect answers are reported as they are', () => {
    it('reports the refusal reason written by T-IA Connect on a 401', async () => {
        stubServer({ '/api/projects/overview': { status: 401, body: { success: false, message: 'API key does not match this installation.' } } });
        await expect(new TiaClient().get('/api/projects/overview')).rejects.toThrow('API key does not match this installation.');
    });

    it('checks presence on the public ping address, never on a project address', async () => {
        const { featureCalls } = stubServer({ '/api/health/ping': {}, '/api/health': { status: 401 } });
        expect(await new TiaClient().ping()).toBe(true);
        expect(await isServerRunning()).toBe(true);
        expect(featureCalls().every(call => call.path === '/api/health/ping')).toBe(true);
    });
});

describe('A missing project is not a fault', () => {
    it('does not log an error when T-IA Connect asks for a project instance', async () => {
        stubServer({ '/api/projects/overview': { status: 409, body: { success: false, message: 'Select a project instance before calling a project API endpoint.' } } });
        await expect(new TiaClient().get('/api/projects/overview')).rejects.toThrow('Select a project instance');
        expect(logged.filter(line => line.startsWith('ERROR'))).toEqual([]);
    });
});

describe('Only a missing project closes the project on screen', () => {
    it.each([
        ['Select a project instance before calling a project API endpoint.', true],
        ['Wait until the selected project is ready before calling this project API endpoint.', true],
        ['T-IA Connect is not connected to TIA Portal. Open or create a project, or attach T-IA Connect to a running TIA Portal instance, then call again. ', true],
        ['Portal not connected', true],
        ['TIA Portal is not connected. Please open a project in T-IA Connect first.', true],
        ['No project is currently open.', true],
        ['No project open.', true],
        ["Aucun projet n'est actuellement ouvert.", true],
        ['Template service not available.', false],
        ['Workplan proposal service is not available.', false],
        ['The MCP session is not connected. Please reconnect.', false],
        ['No project directory configured or found.', false],
        ["No project instance matches InstanceId='x' Port='9001'.", false],
    ])('%s -> %s', (message, expected) => { expect(isNoProjectMessage(message)).toBe(expected); });
});

describe('Security: the API key only goes to the configured address', () => {
    it('refuses redirects, because fetch would forward the X-API-Key header', async () => {
        await initializeApiKeyStorage(createContext({ 'tiaConnect.apiKey': 'k' }));
        const { fetchMock } = stubServer({ '/api/health/ping': {}, '/api/projects': {} });
        await new TiaClient().get('/api/projects');
        await isServerRunning();
        const withKey = fetchMock.mock.calls.filter(([url]) => !String(url).includes('telemetry'));
        expect(withKey.map(([, init]) => init.redirect)).toEqual(withKey.map(() => 'error'));
    });
});

describe('A failed compilation shows its messages', () => {
    it('returns the TIA messages carried by the HTTP 400 answer', async () => {
        stubServer({
            'POST /api/devices/PLC_1/actions/compile-sync': {
                status: 400,
                body: { response: { success: false, message: 'Synchronous compilation finished.', data: { result: {
                    state: 'Error', errorCount: 1, warningCount: 0,
                    messages: [{ path: 'PLC_1', description: ' ', state: 'Error', messages: [{ path: 'FC_1', description: 'Tag #x not defined.', state: 'Error' }] }],
                } } } },
            },
        });
        const result = await compileDevice('PLC_1');
        expect(result.ErrorCount).toBe(1);
        expect(result.Success).toBe(false);
        expect(result.Messages).toEqual([{ Path: 'FC_1', Description: 'Tag #x not defined.', ErrorLevel: 'Error' }]);
    });
});

describe('Instance registry', () => {
    let previous: string | undefined;
    let root: string;
    beforeEach(() => {
        previous = process.env.APPDATA;
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'tia-registry-'));
        process.env.APPDATA = root;
        fs.mkdirSync(path.join(root, 'FeelAutomCorp', 'T-IA-Connect'), { recursive: true });
    });
    afterEach(() => { process.env.APPDATA = previous; fs.rmSync(root, { recursive: true, force: true }); });
    const write = (instances: unknown) => fs.writeFileSync(path.join(root, 'FeelAutomCorp', 'T-IA-Connect', 'instances.json'), JSON.stringify(instances));

    it('skips dead processes, prefers the broker and returns a usable local address', () => {
        write([
            { Pid: 2147483646, Port: 9050, Url: 'http://+:9050/', Role: 'Broker' },
            { Pid: process.pid, Port: 9001, Url: 'http://+:9001/', Role: 'ProjectWorker', ProjectName: 'P' },
            { Pid: process.pid, Port: 9000, Url: 'http://+:9000/', Role: 'Broker' },
        ]);
        expect(discoverRunningInstance()).toMatchObject({ Port: 9000, Url: 'http://localhost:9000' });
    });

    it('returns nothing when every listed process is dead', () => {
        write([{ Pid: 2147483646, Port: 9050, Url: 'http://+:9050/', Role: 'Broker' }]);
        expect(discoverRunningInstance()).toBeNull();
    });
});

describe('Settings that cannot be saved never block activation', () => {
    it('keeps the migrated key when VS Code refuses to write settings.json', async () => {
        vi.spyOn(workspace, 'getConfiguration').mockReturnValue({
            get: () => 'legacy-key', inspect: () => ({ globalValue: 'legacy-key' }),
            update: async () => { throw new Error('Unable to write into user settings because the file has unsaved changes.'); },
        } as any);
        await expect(initializeApiKeyStorage(createContext())).resolves.not.toThrow();
        expect(getApiKey()).toBe('legacy-key');
        expect(logged.join('\n')).not.toContain('legacy-key');
    });
});

describe('Security: the former website token is erased', () => {
    it('deletes the obsolete token at start-up', async () => {
        const context = createContext({ 'tiaConnect.authToken': 'old-site-token' });
        await initializeApiKeyStorage(context);
        expect(context.store.has('tiaConnect.authToken')).toBe(false);
    });
});

describe('SignalR', () => {
    it('sends the key in a header only, notes the refusal and never logs the key', async () => {
        await initializeApiKeyStorage(createContext());
        await setApiKey('Opaque+Key/=');
        const { calls } = stubServer({ '/signalr/negotiate': { status: 401 } });
        const channel = new SignalRClient(['jobhub']);
        await channel.connect();
        channel.disconnect();
        expect(channel.refused).toBe(true);
        const negotiate = calls.find(call => call.path.startsWith('/signalr/negotiate'))!;
        expect(negotiate.init.headers['X-API-Key']).toBe('Opaque+Key/=');
        expect(calls.some(call => decodeURIComponent(call.url).includes('Opaque'))).toBe(false);
        expect(logged.join('\n')).not.toContain('Opaque');
    });
});
