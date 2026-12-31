import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn(), showOutput: vi.fn(), debug: vi.fn() }));

import { BlockEditor } from '../../src/editors/blockEditor';
import { stubServer } from '../connection/helpers';

const CELL = 'C:\\Users\\tia\\Conveyor_Cell\\Conveyor_Cell.ap21';
const TEST = 'C:\\Users\\tia\\Conveyor_Test\\Conveyor_Test.ap21';
const IMPORT = 'POST /api/devices/PLC_1/external-sources/import-and-generate';
const source = (body: string) => `FUNCTION_BLOCK "FB_Conveyor"\r\nBEGIN\r\n${body}\r\nEND_FUNCTION_BLOCK\r\n`;
const overview = (Path: string) => ({ Name: path.basename(Path), Path, Devices: [{ Name: 'PLC_1', Blocks: [{ Name: 'FB_Conveyor', Language: 'SCL' }] }] }) as any;
const item = { type: 'block', label: 'FB_Conveyor', deviceName: 'PLC_1', blockName: 'FB_Conveyor', language: 'SCL' } as any;

/** Two projects can hold the same device and block names: the text of one must never reach the other. */
describe('blocks of two projects with the same names', () => {
    let editor: any;
    let folder: string;
    let open: string;
    let blockText: string;
    let shown: string[];
    let errors: string[];
    let server: ReturnType<typeof stubServer>;

    beforeEach(() => {
        vi.restoreAllMocks();
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tia-two-projects-'));
        (vscode.workspace as any).isTrusted = true;
        (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file(folder) }];
        shown = [];
        errors = [];
        vi.spyOn(vscode.workspace as any, 'openTextDocument').mockImplementation(async (file: any) => { shown.push(String(file)); return {}; });
        vi.spyOn(vscode.window as any, 'showTextDocument').mockResolvedValue({});
        vi.spyOn(vscode.window as any, 'withProgress').mockImplementation(async (_o: any, task: any) => task({ report() {} }, {}));
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (m: any) => { errors.push(m); });
        server = stubServer({
            '/api/instances': () => ({ body: { success: true, message: 'ok', data: [{ isActive: true, projectPath: open, projectTransition: 'none' }] } }),
            '/api/projects/overview': () => ({ body: { success: true, message: 'ok', data: { projectName: 'P', projectPath: open } } }),
            '/api/devices/PLC_1/blocks/FB_Conveyor/content': () => ({ body: { success: true, message: 'ok', data: { sourceText: blockText } } }),
            [IMPORT]: { body: { success: true, message: 'ok' } },
        });
        editor = new BlockEditor();
    });
    afterEach(() => {
        editor.dispose();
        (vscode.workspace as any).workspaceFolders = undefined;
        vi.unstubAllGlobals();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    /** Shows `project` in the extension, as the explorer does, and lets it load the blocks in the background. */
    async function load(project: string, text: string): Promise<void> {
        open = project;
        blockText = text;
        editor.setProject(project);
        await editor.preloadBlocks(overview(project));
    }
    const imports = () => server.calls.filter(call => call.path.endsWith('/import-and-generate'));
    /** Saves the file with Ctrl+S and waits for the end of the import. */
    async function save(file: string): Promise<void> {
        await editor.doReimport({ uri: vscode.Uri.file(file), getText: () => fs.readFileSync(file, 'utf-8') }, editor.fileManager.readMetadata(file), file);
    }

    it('opens the block of the open project, not the one kept from the previous project', async () => {
        await load(CELL, source('// cell'));
        await load(TEST, source('// test'));
        await editor.openBlock(item);
        expect(fs.readFileSync(shown[0], 'utf-8')).toContain('// test');
    });

    it('keeps the file of the previous project unchanged, since its tab may hold unsaved text', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        await load(TEST, source('// test'));
        expect(fs.readFileSync(shown[0], 'utf-8')).toContain('// cell');
    });

    it('refuses to send a block of the previous project and says why', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        await load(TEST, source('// test'));
        await save(shown[0]);
        expect(imports()).toHaveLength(0);
        expect(errors.join()).toContain('belongs to another project');
    });

    it('refuses when the project was switched in T-IA Connect and the explorer does not know yet', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        open = TEST;
        await save(shown[0]);
        expect(imports()).toHaveLength(0);
        expect(errors.join()).toContain('belongs to another project');
    });

    it('refuses when T-IA Connect tells that another project is open only through the overview', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        open = '';
        await save(shown[0]);
        expect(imports()).toHaveLength(0);
        expect(errors).toHaveLength(1);
    });

    it('sends nothing when T-IA Connect answers neither for the project path nor for the overview', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        const file = shown[0];
        server = stubServer({ [IMPORT]: { body: { success: true, message: 'ok' } } });
        await save(file);
        expect(imports()).toHaveLength(0);
        expect(errors.join()).toContain('Reimport failed');
    });

    it('sends the block to its own project, whatever the case of the path', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        open = CELL.toUpperCase();
        await save(shown[0]);
        expect(imports()).toHaveLength(1);
        expect(errors).toEqual([]);
    });

    it('opens neither a kept block nor a new one while the explorer still shows the previous project', async () => {
        await load(CELL, source('// cell'));
        open = TEST;
        await editor.openBlock(item);
        await editor.openBlock({ ...item, label: 'FB_New', blockName: 'FB_New' });
        expect(shown).toEqual([]);
        expect(errors[0]).toContain('not the one open in T-IA Connect');
        expect(errors).toHaveLength(2);
    });

    it('drops a block read while the project was being switched', async () => {
        open = TEST;
        blockText = source('// test');
        editor.setProject(CELL);
        const loading = editor.preloadBlocks(overview(CELL));
        editor.setProject(TEST);
        await loading;
        open = CELL;
        blockText = source('// cell');
        editor.setProject(CELL);
        await editor.openBlock(item);
        expect(fs.readFileSync(shown[0], 'utf-8')).toContain('// cell');
    });

    it('does not refresh the tab of another project with the text of the open one', async () => {
        await load(CELL, source('// cell'));
        await editor.openBlock(item);
        await load(TEST, source('// test'));
        (vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(shown[0]), isDirty: false, getText: () => source('// cell') }];
        await editor.refreshOpenBlocks();
        expect(fs.readFileSync(shown[0], 'utf-8')).toContain('// cell');
    });
});
