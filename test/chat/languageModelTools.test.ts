import { readFileSync } from 'fs';
import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
    AddDeviceTool,
    CreateBlockTool,
    DeleteBlockTool,
    DownloadToPlcTool,
    ImportSclTool,
    PipelineRunTool,
    PlcSimWriteTagTool,
    registerLanguageModelTools,
    VcsCommitTool,
} from '../../src/chat/languageModelTools';

describe('dangerous language-model tools', () => {
    it.each([
        [new CreateBlockTool(), { device: 'PLC_1', blockType: 'FB', name: 'FB_Motor', language: 'SCL' }],
        [new ImportSclTool(), { device: 'PLC_1', sclContent: 'FUNCTION_BLOCK FB_Test' }],
        [new DeleteBlockTool(), { device: 'PLC_1', block: 'FB_Old' }],
        [new DownloadToPlcTool(), { device: 'PLC_1', scope: 'Software' }],
        [new PlcSimWriteTagTool(), { tagName: 'Start', value: 'true' }],
        [new VcsCommitTool(), { message: 'change' }],
        [new PipelineRunTool(), { pipeline: 'release' }],
        [new AddDeviceTool(), { orderNumber: '6ES7 511-1AK02-0AB0', name: 'PLC_1' }],
    ])('requires native user confirmation', (tool, input) => {
        const prepared = tool.prepareInvocation!({ input } as never, {} as never) as any;
        expect(prepared.confirmationMessages.title).toBeTruthy();
        expect(prepared.confirmationMessages.message).toBeTruthy();
    });
});

/**
 * Tools that may run without asking: they read, or they compile, which changes neither the program written by the user
 * nor the project on disk. `tia_export_block` gives the block back as text and writes no file. Every other declared tool must ask, so a tool added later is covered without touching this.
 */
const RUNS_WITHOUT_ASKING = [
    'tia_get_project_overview', 'tia_list_devices', 'tia_list_blocks', 'tia_get_block_content', 'tia_get_block_source',
    'tia_export_block', 'tia_compile_device', 'tia_compile_block', 'tia_list_tag_tables', 'tia_list_tags', 'tia_list_udts',
    'tia_get_cross_references', 'tia_plcsim_status', 'tia_plcsim_read_tag', 'tia_vcs_status', 'tia_vcs_diff',
    'tia_pipeline_list', 'tia_search_catalog',
];

// With a stored key, the reading tools gave the project to a folder the user had not trusted.
it('gives nothing to the model in a folder that is not trusted, and says why', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        Success: true, Data: { IsValid: true, Features: [{ Key: 'hasAi', Enabled: true }], ProjectName: 'Secret' },
    })));
    vi.stubGlobal('fetch', fetchMock);
    (vscode.workspace as any).isTrusted = false;
    try {
        registerLanguageModelTools({ subscriptions: [] } as never);
        const answer = await (vscode.lm as any).registered.get('tia_get_project_overview').invoke({ input: {} }, {});
        expect(JSON.stringify(answer)).toContain('trusted workspace');
        expect(fetchMock).not.toHaveBeenCalled();
    } finally {
        (vscode.workspace as any).isTrusted = true;
        vi.unstubAllGlobals();
    }
});

describe('tools offered to GitHub Copilot', () => {
    const declared: { name: string; toolReferenceName?: string; canBeReferencedInPrompt?: boolean }[] =
        JSON.parse(readFileSync('package.json', 'utf-8')).contributes.languageModelTools;

    // The Copilot agent of VS Code finds the tool of an extension by toolReferenceName only. Without it the tool is
    // offered to the model, then every call is refused with "is not available on this client".
    it.each(declared.map(tool => [tool.name, tool] as const))('%s can be called by name', (name, tool) => {
        expect(tool.toolReferenceName).toBe(name);
        expect(tool.canBeReferencedInPrompt).toBe(true);
    });

    // Copilot saved a project nobody asked to save, because this tool declared no question.
    it.each(declared.map(tool => tool.name).filter(name => !RUNS_WITHOUT_ASKING.includes(name)))('%s asks the user first', (name) => {
        registerLanguageModelTools({ subscriptions: [] } as never);
        const prepared = (vscode.lm as any).registered.get(name).prepareInvocation?.({ input: { device: 'PLC_1' } }, {});
        expect(prepared?.confirmationMessages?.title).toBeTruthy();
        expect(prepared?.confirmationMessages?.message).toBeTruthy();
        if (/^tia_go_/.test(name)) { expect(prepared.confirmationMessages.message).toContain('PLC_1'); }
    });

    it('registers exactly the tools it declares', () => {
        const registerTool = vi.spyOn(vscode.lm, 'registerTool');
        registerLanguageModelTools({ subscriptions: [] } as never);
        expect(registerTool.mock.calls.map(([name]) => name).sort()).toEqual(declared.map(tool => tool.name).sort());
    });
});
