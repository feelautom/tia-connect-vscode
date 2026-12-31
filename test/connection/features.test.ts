import { normalizeCompilationResult } from '../../src/api/blocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

vi.mock('../../src/views/outputChannel', () => ({ log: () => {}, logError: () => {}, debug: () => {}, showOutput: () => {}, getOutputChannel: () => ({}) }));

import { registerLanguageModelTools } from '../../src/chat/languageModelTools';
import { generateAndImportBlock } from '../../src/api/blocks';
import { exportHardwareConfig, importHardwareConfig } from '../../src/api/hardware';
import { retrieveProject } from '../../src/api/project';
import { checkAiAccess } from '../../src/security/licenseGate';
import { initializeApiKeyStorage, setApiKey } from '../../src/utils/config';
import { licenseBody, stubServer } from './helpers';

const lm = (vscode as any).lm;

/** Invokes a registered tool like VS Code does and returns its parsed JSON answer. */
async function invoke(name: string, input: unknown = {}): Promise<any> {
    const result = await lm.registered.get(name).invoke({ input }, {});
    return JSON.parse(result.content[0].value);
}

beforeEach(async () => {
    (vscode.workspace as any).isTrusted = true;
    // Every real call carries the key of the connection; without one, T-IA Connect is asked first whether it wants one.
    const secrets = new Map<string, string>();
    await initializeApiKeyStorage({ secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } } } as any);
    await setApiKey('good');
    lm.registered.clear();
    registerLanguageModelTools({ subscriptions: [] } as any);
    // The licence decision is cached; the module that owns the cache exposes its reset.
    const gate = await import('../../src/security/licenseGate').catch(() => undefined);
    gate?.resetLicenseCache();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('AI tools follow the hasAi capability', () => {
    it('runs a tool when T-IA Connect grants hasAi', async () => {
        stubServer({ '/api/license/features': { body: licenseBody({ hasApi: true, hasAi: true }) }, '/api/projects/devices': { body: { success: true, data: ['PLC_1'] } } });
        expect(await invoke('tia_list_devices')).toEqual({ success: true, data: ['PLC_1'] });
    });

    it.each([
        ['hasAi is disabled', licenseBody({ hasApi: true, hasAi: false })],
        ['hasAi is absent', licenseBody({ hasApi: true })],
        ['the licence is not valid', licenseBody({ hasApi: true, hasAi: true }, false, 'License required.')],
    ])('refuses all 31 tools when %s, without calling the feature', async (_label, body) => {
        const { featureCalls } = stubServer({ '/api/license/features': { body } });
        expect(lm.registered.size).toBe(31);
        for (const name of lm.registered.keys()) {
            expect((await invoke(name, { device: 'PLC_1', block: 'B', tagName: 't' })).success, name).toBe(false);
        }
        expect(featureCalls().filter(call => call.path !== '/api/license/features')).toEqual([]);
    });

    // The Copilot panel and the tools share this answer: each refusal must say why, never blame the wrong cause.
    it.each([
        ['no AI in the licence', { body: licenseBody({ hasApi: true, hasAi: false }) }, undefined],
        ['an invalid licence', { body: licenseBody({ hasAi: true }, false, 'License required.') }, 'License required.'],
        ['a refused key', { status: 401, body: { success: false, message: 'API key does not match this installation.' } }, 'API key does not match this installation.'],
        ['an unreadable answer', { status: 500, body: { success: false, message: 'Licence service unavailable.' } }, 'Licence service unavailable.'],
    ])('gives the reason of the refusal: %s', async (_label, reply, reason) => {
        stubServer({ '/api/license/features': reply });
        expect(await checkAiAccess()).toEqual({ allowed: false, reason });
    });

    it('refuses when the licence cannot be read', async () => {
        stubServer({ '/api/license/features': { status: 500, body: { success: false, message: 'boom' } } });
        expect((await invoke('tia_list_devices')).success).toBe(false);
    });
});

describe('Every address exists in T-IA Connect 3.0.0', () => {
    const allowed = { '/api/license/features': { body: licenseBody({ hasAi: true }) } };
    it.each([
        ['tia_create_block', { device: 'PLC_1', blockType: 'FC', name: 'F', language: 'LAD' }, 'POST', '/api/blockgeneration/generate-and-import', { DeviceName: 'PLC_1', BlockType: 'FC', Name: 'F', Language: 'LAD' }],
        ['tia_export_block', { device: 'PLC 1', block: 'F' }, 'GET', '/api/devices/PLC%201/blocks/F/export-xml', undefined],
        ['tia_create_tag', { device: 'PLC_1', tagTable: 'T', name: 'a', dataType: 'Bool', address: '%M0.0' }, 'POST', '/api/devices/PLC_1/tags', { TableName: 'T', Tag: { Name: 'a', DataType: 'Bool', LogicalAddress: '%M0.0' } }],
        ['tia_plcsim_read_tag', { tagName: 'a b' }, 'GET', '/api/simulation/tags/a%20b', undefined],
        ['tia_plcsim_write_tag', { tagName: 'a', value: '1' }, 'PUT', '/api/simulation/tags/a', { Value: '1' }],
        ['tia_run_tests', {}, 'POST', '/api/testharness/run?testName=*', undefined],
        ['tia_search_catalog', { query: '1511' }, 'POST', '/api/catalog/actions/search-sync', { query: '1511' }],
        ['tia_add_device', { orderNumber: '6ES7', name: 'PLC_2' }, 'POST', '/api/projects/devices/actions/add-sync', { OrderNumber: '6ES7', DeviceName: 'PLC_2' }],
        ['tia_go_online', { device: 'PLC_1' }, 'POST', '/api/devices/PLC_1/online', {}],
        ['tia_go_offline', { device: 'PLC_1' }, 'DELETE', '/api/devices/PLC_1/online', undefined],
        ['tia_vcs_diff', { from: 'HEAD~1' }, 'GET', '/api/source-control/diff?from=HEAD~1&to=HEAD', undefined],
    ])('%s calls the address published by the product', async (tool, input, method, address, body) => {
        const { featureCalls } = stubServer({ ...allowed, [`${method} ${address.split('?')[0]}`]: { body: { success: true, data: 'done' } } });
        expect((await invoke(tool, input)).success).toBe(true);
        const call = featureCalls().find(item => item.path !== '/api/license/features')!;
        expect([call.method, call.path]).toEqual([method, address]);
        expect(call.body).toEqual(body);
    });

    it('creates a block from the editor command', async () => {
        const { featureCalls } = stubServer({ 'POST /api/blockgeneration/generate-and-import': {} });
        await generateAndImportBlock('PLC_1', 'FB', 'B', 'LAD');
        expect(featureCalls()[0].body).toEqual({ DeviceName: 'PLC_1', BlockType: 'FB', Name: 'B', Language: 'LAD' });
    });

    it('writes the exported hardware AML itself', async () => {
        stubServer({ 'POST /api/devices/PLC_1/actions/export-hardware': { body: { success: true, data: '<CAEXFile/>' } } });
        const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tia-aml-')), 'hw.aml');
        await exportHardwareConfig('PLC_1', target);
        expect(fs.readFileSync(target, 'utf8')).toBe('<CAEXFile/>');
        fs.rmSync(path.dirname(target), { recursive: true });
    });

    it('imports hardware only with the explicit project-wide confirmation', async () => {
        const { featureCalls } = stubServer({ 'POST /api/projects/devices/actions/import-hardware-sync': {} });
        await importHardwareConfig('PLC_1', 'C:\\hw.aml');
        expect(featureCalls()[0].body).toEqual({ FilePath: 'C:\\hw.aml', TargetDeviceName: 'PLC_1', ConfirmProjectWideReplacement: true });
    });

    it('retrieves an archive on its current address', async () => {
        const { featureCalls } = stubServer({
            'POST /api/projects/actions/create-from-archive': { status: 202, body: { success: true, data: { jobId: 'j1' } } },
        });
        expect(await retrieveProject('C:\\a.zap21', 'C:\\out')).toBe('j1');
        expect(featureCalls()[0].body).toEqual({ ArchivePath: 'C:\\a.zap21', TargetDirectory: 'C:\\out' });
    });
});

describe('Confirmation before writing', () => {
    it('asks before creating a tag', () => {
        const tool = lm.registered.get('tia_create_tag');
        expect(tool.prepareInvocation?.({ input: { device: 'PLC_1', tagTable: 'T', name: 'a', dataType: 'Bool', address: '%M0.0' } })?.confirmationMessages).toBeTruthy();
    });
});

describe('AI tools return real outcomes, not acknowledgements', () => {
    const granted = { '/api/license/features': { body: licenseBody({ hasApi: true, hasAi: true }) } };
    const compiled = { State: 'Error', ErrorCount: 1, WarningCount: 0, Messages: [{ Path: 'PLC_1/FC', Description: 'Tag not defined', State: 'Error' }] };

    it('gives the TIA messages when the device does not compile', async () => {
        stubServer({ ...granted, '/api/devices/PLC_1/actions/compile-sync': { status: 400, body: { success: false, message: 'Synchronous compilation finished.', data: { Result: compiled } } } });
        const answer = await invoke('tia_compile_device', { device: 'PLC_1' });
        expect(answer.data.Success).toBe(false);
        expect(answer.data.Messages[0].Description).toBe('Tag not defined');
    });

    it.each([
        ['tia_save_project', '/api/projects/actions/save', {}],
        ['tia_run_tests', '/api/testharness/run', {}],
        ['tia_pipeline_run', '/api/pipelines/P1/run', { pipeline: 'P1' }],
        ['tia_download_to_plc', '/api/devices/PLC_1/actions/download', { device: 'PLC_1' }],
    ])('%s waits for its job and reports a failure', async (tool, path, input) => {
        stubServer({
            ...granted,
            [path]: { body: { success: true, message: 'submitted', data: { JobId: 'j1' } } },
            '/api/jobs/j1': { body: { success: true, data: { JobId: 'j1', Status: 'Failed', Error: 'Refused by TIA Portal' } } },
        });
        const answer = await invoke(tool, input);
        expect(answer.success).toBe(false);
        expect(answer.error).toContain('Refused by TIA Portal');
    });

    it('gives the model the download messages, the only place where the cause is named', async () => {
        // Shape read on T-IA Connect 3.0.0: the error text itself only says to read the messages in the job result.
        stubServer({
            ...granted,
            '/api/devices/PLC_1/actions/download': { body: { success: true, data: { jobId: 'j1' } } },
            '/api/jobs/j1': { body: { success: true, data: { id: 'j1', status: 'Failed', errorMessage: '[download_preflight_failed] Read the download messages in the job result.',
                error: { code: 'download_preflight_failed' }, result: { nothingWritten: true, messages: [{ state: 'Error', message: 'Tag "VSC_KO_Tag" not defined.' }] } } } },
        });
        const answer = await invoke('tia_download_to_plc', { device: 'PLC_1' });
        expect(answer.success).toBe(false);
        expect(JSON.stringify(answer.details)).toContain('VSC_KO_Tag');
    });

    it('keeps the details that come with a refusal', async () => {
        stubServer({ ...granted, '/api/projects/devices': { status: 409, body: { success: false, message: 'Refused', data: { Reason: 'locked' } } } });
        expect(await invoke('tia_list_devices')).toEqual({ success: false, error: 'Refused', details: { Reason: 'locked' } });
    });

    it('reads the block compilation answer, warnings included', () => {
        const result = normalizeCompilationResult({ CompileState: 'Warning', CompileSuccess: true, Errors: [], Warnings: ['Unused tag'] });
        expect(result).toEqual({ Success: true, ErrorCount: 0, WarningCount: 1, Messages: [{ Path: '', Description: 'Unused tag', ErrorLevel: 'Warning' }] });
    });
});
