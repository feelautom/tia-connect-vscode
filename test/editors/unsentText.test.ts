import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn(), showOutput: vi.fn(), debug: vi.fn() }));

import { BlockEditor } from '../../src/editors/blockEditor';
import { stubServer } from '../connection/helpers';

const CELL = 'C:\\Users\\tia\\Conveyor_Cell\\Conveyor_Cell.ap21';
const IMPORT = 'POST /api/devices/PLC_1/external-sources/import-and-generate';
const source = (body: string) => `FUNCTION_BLOCK "FB_Conveyor"\r\nBEGIN\r\n${body}\r\nEND_FUNCTION_BLOCK\r\n`;
const item = { type: 'block', label: 'FB_Conveyor', deviceName: 'PLC_1', blockName: 'FB_Conveyor', language: 'SCL' } as any;

/** A text that is not in TIA Portal exists only in its file: nothing may delete or replace it unasked. */
describe('text of a block that never reached TIA Portal', () => {
    let editor: any;
    let folder: string;
    let blockText: string;
    let importAnswer: any;
    let shown: string[];
    let questions: string[];
    let answer: string | undefined;
    let onRead: () => void;
    let server: ReturnType<typeof stubServer>;

    beforeEach(() => {
        vi.restoreAllMocks();
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tia-unsent-'));
        (vscode.workspace as any).isTrusted = true;
        (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file(folder) }];
        shown = [];
        questions = [];
        answer = undefined;
        onRead = () => {};
        blockText = source('// tia');
        importAnswer = { status: 400, body: { success: false, message: 'refused by TIA Portal' } };
        vi.spyOn(vscode.workspace as any, 'openTextDocument').mockImplementation(async (file: any) => { shown.push(String(file)); return { getText: () => fs.readFileSync(String(file), 'utf-8') }; });
        vi.spyOn(vscode.window as any, 'showTextDocument').mockResolvedValue({});
        vi.spyOn(vscode.window as any, 'withProgress').mockImplementation(async (_o: any, task: any) => task({ report() {} }, {}));
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockResolvedValue(undefined);
        vi.spyOn(vscode.window as any, 'showWarningMessage').mockImplementation(async (m: any) => { questions.push(m); return answer; });
        server = stubServer({
            '/api/instances': { body: { success: true, message: 'ok', data: [{ isActive: true, projectPath: CELL, projectTransition: 'none' }] } },
            '/api/devices/PLC_1/blocks/FB_Conveyor/content': () => { onRead(); return { body: { success: true, message: 'ok', data: { sourceText: blockText } } }; },
            [IMPORT]: () => importAnswer,
        });
        start();
    });
    afterEach(() => {
        editor.dispose();
        (vscode.workspace as any).workspaceFolders = undefined;
        (vscode.workspace as any).textDocuments = [];
        vi.unstubAllGlobals();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    /** Starts the editor as VS Code does when its window opens. */
    function start(): void {
        editor = new BlockEditor();
        editor.setProject(CELL);
    }
    /** Closes then opens the window, as a reload or an update of the extension does. */
    function reload(): void {
        editor.dispose();
        start();
    }
    /** Opens the block, writes `text` in its file as VS Code does on a save, and returns the file. */
    async function edit(text: string): Promise<string> {
        await editor.openBlock(item);
        fs.writeFileSync(shown[0], text, 'utf-8');
        return shown[0];
    }
    /** Sends the file as Ctrl+S does and waits for the end of the import. */
    const send = (file: string) => editor.doReimport({ uri: vscode.Uri.file(file), getText: () => fs.readFileSync(file, 'utf-8') }, editor.fileManager.readMetadata(file), file);
    /** Makes the last reading of the block too old to be shown again. */
    function age(file: string): void {
        const meta = editor.fileManager.readMetadata(file);
        fs.writeFileSync(editor.fileManager.getMetaFilePath(file), JSON.stringify({ ...meta, exportedAt: '2026-01-01T00:00:00Z' }), 'utf-8');
    }

    it('survives a reload after TIA Portal refused it', async () => {
        const file = await edit(source('// mine'));
        await send(file);
        reload();
        expect(fs.readFileSync(file, 'utf-8')).toBe(source('// mine'));
        expect(editor.fileManager.readMetadata(file)?.project).toBe(CELL);
    });

    it('survives a reload when it was only saved, as an auto-save or an STL block does', async () => {
        const file = await edit(source('// mine'));
        reload();
        expect(fs.existsSync(file)).toBe(true);
    });

    it('leaves nothing behind once TIA Portal has it', async () => {
        const file = await edit(source('// mine'));
        importAnswer = { body: { success: true, message: 'ok' } };
        await send(file);
        reload();
        expect(fs.existsSync(path.join(folder, '.tia-temp', path.basename(path.dirname(path.dirname(file)))))).toBe(false);
    });

    it('is kept when it was typed after the text that was sent', async () => {
        const file = await edit(source('// sent'));
        importAnswer = { body: { success: true, message: 'ok' } };
        await send(file);
        fs.writeFileSync(file, source('// later'), 'utf-8');
        reload();
        expect(fs.readFileSync(file, 'utf-8')).toContain('// later');
    });

    it('does not count a byte order mark or another line ending as a change', async () => {
        const file = await edit('\uFEFF' + source('// tia').replace(/\r\n/g, '\n'));
        reload();
        expect(fs.existsSync(file)).toBe(false);
    });

    it('is not replaced when the open blocks are read again', async () => {
        const file = await edit(source('// mine'));
        (vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(file), isDirty: false, getText: () => source('// mine') }];
        blockText = source('// changed by the Copilot');
        await editor.refreshOpenBlocks();
        expect(fs.readFileSync(file, 'utf-8')).toContain('// mine');
    });

    it('follows TIA Portal again once it was sent', async () => {
        const file = await edit(source('// mine'));
        importAnswer = { body: { success: true, message: 'ok' } };
        await send(file);
        (vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(file), isDirty: false, getText: () => source('// mine') }];
        blockText = source('// changed by the Copilot');
        await editor.refreshOpenBlocks();
        expect(fs.readFileSync(file, 'utf-8')).toContain('// changed by the Copilot');
    });

    it('is not replaced by the background reading of the project', async () => {
        const file = await edit(source('// mine'));
        age(file);
        await editor.preloadBlocks({ Name: 'P', Path: CELL, Devices: [{ Name: 'PLC_1', Blocks: [{ Name: 'FB_Conveyor', Language: 'SCL' }] }] });
        expect(fs.readFileSync(file, 'utf-8')).toContain('// mine');
    });

    it('is shown when the block is opened again, and the user is told', async () => {
        const file = await edit(source('// mine'));
        age(file);
        await editor.openBlock(item);
        expect(shown).toEqual([file, file]);
        expect(fs.readFileSync(file, 'utf-8')).toContain('// mine');
        expect(questions.join()).toContain('not in TIA Portal');
    });

    it('is replaced only when the user asks for the version of TIA Portal', async () => {
        const file = await edit(source('// mine'));
        answer = 'Use the TIA Portal version';
        await editor.openBlock(item);
        await vi.waitFor(() => expect(fs.readFileSync(file, 'utf-8')).toBe(source('// tia')));
        reload();
        expect(fs.existsSync(file)).toBe(false);
    });

    it('is not replaced when the user goes on typing while the version of TIA Portal is read', async () => {
        const file = await edit(source('// mine'));
        answer = 'Use the TIA Portal version';
        onRead = () => { answer = undefined; fs.writeFileSync(file, source('// typed since'), 'utf-8'); };
        await editor.openBlock(item);
        await vi.waitFor(() => expect(questions).toHaveLength(2));
        expect(fs.readFileSync(file, 'utf-8')).toContain('// typed since');
    });

    /** Texts received by T-IA Connect, in order. */
    const sent = () => server.calls.filter(call => call.path.endsWith('/import-and-generate')).map(call => JSON.stringify(call.body));
    /** Saves `text` with Ctrl+S, as VS Code tells it to the extension. */
    async function ctrlS(file: string, text: string): Promise<void> {
        fs.writeFileSync(file, text, 'utf-8');
        editor.manualSavePaths.add(file);
        await editor.onDocumentSaved({ uri: vscode.Uri.file(file), getText: () => text });
    }

    it('is sent after the import in progress when it is saved meanwhile', async () => {
        const file = await edit(source('// first'));
        importAnswer = { body: { success: true, message: 'ok' } };
        await ctrlS(file, source('// first'));
        await ctrlS(file, source('// second'));
        await ctrlS(file, source('// third'));
        await vi.waitFor(() => expect(editor.reimportInProgress.size === 0 && sent().length).toBe(2));
        expect(sent()[1]).toContain('// third');
        expect(editor.fileManager.hasUnsentText(file)).toBe(false);
    });

    it('is not sent twice when the same text is saved again during the import', async () => {
        const file = await edit(source('// first'));
        importAnswer = { body: { success: true, message: 'ok' } };
        await ctrlS(file, source('// first'));
        await ctrlS(file, source('// first'));
        await vi.waitFor(() => expect(editor.reimportInProgress.size).toBe(0));
        expect(sent()).toHaveLength(1);
    });

    it('can still be sent when the tab was not saved before the reload', async () => {
        await editor.openBlock(item);
        const file = shown[0];
        (vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(file), isDirty: true, getText: () => source('// not saved') }];
        reload();
        importAnswer = { body: { success: true, message: 'ok' } };
        await ctrlS(file, source('// not saved'));
        await vi.waitFor(() => expect(sent()).toHaveLength(1));
    });

    it('is kept and announced when the file comes from a version that recorded no fingerprint', async () => {
        await editor.openBlock(item);
        const file = shown[0];
        const { tiaTextHash, ...old } = editor.fileManager.readMetadata(file);
        expect(tiaTextHash).toBeTruthy();
        fs.writeFileSync(editor.fileManager.getMetaFilePath(file), JSON.stringify(old), 'utf-8');
        reload();
        expect(fs.readFileSync(file, 'utf-8')).toBe(source('// tia'));
        await editor.openBlock(item);
        expect(questions.join()).toContain('not in TIA Portal');
    });

    it('is announced as not sent when nothing tells where the file comes from', async () => {
        const file = await edit(source('// mine'));
        fs.rmSync(editor.fileManager.getMetaFilePath(file));
        await ctrlS(file, source('// mine'));
        expect(sent()).toEqual([]);
        expect((vscode.window as any).showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('project of this file is not known'));
    });

    it('is written to its file by the safety save, and sent only by a real Ctrl+S', async () => {
        await editor.openBlock(item);
        const file = shown[0];
        let willSave: any;
        vi.spyOn(vscode.workspace as any, 'onWillSaveTextDocument').mockImplementation((listener: any) => { willSave = listener; return { dispose() {} }; });
        editor.activate({ subscriptions: [] });
        importAnswer = { body: { success: true, message: 'ok' } };
        // VS Code gives the reason Manual both to Ctrl+S and to a save asked by an extension.
        const doc = {
            uri: vscode.Uri.file(file), fileName: file, isDirty: true, getText: () => source('// not finished'),
            save: async () => {
                willSave({ document: doc, reason: (vscode as any).TextDocumentSaveReason.Manual });
                fs.writeFileSync(file, doc.getText(), 'utf-8');
                await editor.onDocumentSaved(doc);
                return true;
            },
        };
        (vscode.workspace as any).textDocuments = [doc];
        editor.autoSaveAllDirtyBlocks();
        await vi.waitFor(() => expect(fs.readFileSync(file, 'utf-8')).toContain('// not finished'));
        await vi.waitFor(() => expect(editor.reimportInProgress.size).toBe(0));
        expect(sent()).toHaveLength(0);
        await doc.save();
        await vi.waitFor(() => expect(sent()).toHaveLength(1));
    });

    it('is not sent by a safety save or an automatic save because of an older Ctrl+S that sent nothing', async () => {
        await editor.openBlock(item);
        const file = shown[0];
        let willSave: any;
        vi.spyOn(vscode.workspace as any, 'onWillSaveTextDocument').mockImplementation((listener: any) => { willSave = listener; return { dispose() {} }; });
        editor.activate({ subscriptions: [] });
        importAnswer = { body: { success: true, message: 'ok' } };
        const reasons = (vscode as any).TextDocumentSaveReason;
        const doc = { uri: vscode.Uri.file(file), fileName: file, isDirty: true, getText: () => source('// not finished') };
        const settings = vi.spyOn(vscode.workspace as any, 'getConfiguration');
        settings.mockReturnValue({ get: (key: string, other: any) => key === 'autoReimportOnSave' ? false : other });
        willSave({ document: doc, reason: reasons.Manual });
        await editor.onDocumentSaved(doc);
        settings.mockReturnValue({ get: (_key: string, other: any) => other });
        editor.safetySavePaths.add(file);
        willSave({ document: doc, reason: reasons.Manual });
        await editor.onDocumentSaved(doc);
        // A Ctrl+S that VS Code could not write, then the automatic save of VS Code.
        willSave({ document: doc, reason: reasons.Manual });
        willSave({ document: doc, reason: reasons.AfterDelay });
        await editor.onDocumentSaved(doc);
        await vi.waitFor(() => expect(editor.reimportInProgress.size).toBe(0));
        expect(sent()).toHaveLength(0);
    });

    it('is not sent when the automatic save of VS Code falls together with the safety save', async () => {
        await editor.openBlock(item);
        const file = shown[0];
        let willSave: any;
        vi.spyOn(vscode.workspace as any, 'onWillSaveTextDocument').mockImplementation((listener: any) => { willSave = listener; return { dispose() {} }; });
        editor.activate({ subscriptions: [] });
        importAnswer = { body: { success: true, message: 'ok' } };
        const reasons = (vscode as any).TextDocumentSaveReason;
        let ended: Promise<boolean> | undefined;
        const doc = {
            uri: vscode.Uri.file(file), fileName: file, isDirty: true, getText: () => source('// not finished'),
            // The automatic save is announced after the safety save was asked for, and before it is announced.
            save: () => ended = (async () => {
                for (const reason of [reasons.AfterDelay, reasons.FocusOut, reasons.Manual]) {
                    willSave({ document: doc, reason });
                    await editor.onDocumentSaved(doc);
                }
                return true;
            })(),
        };
        (vscode.workspace as any).textDocuments = [doc];
        editor.autoSaveAllDirtyBlocks();
        await ended;
        await vi.waitFor(() => expect(editor.reimportInProgress.size).toBe(0));
        expect(sent()).toHaveLength(0);
    });

    it.each([['refused', async () => false], ['failed', async () => { throw new Error('disk full'); }]])('is sent by the next Ctrl+S after a safety save that VS Code %s', async (_case, save) => {
        await editor.openBlock(item);
        const file = shown[0];
        let willSave: any;
        vi.spyOn(vscode.workspace as any, 'onWillSaveTextDocument').mockImplementation((listener: any) => { willSave = listener; return { dispose() {} }; });
        editor.activate({ subscriptions: [] });
        importAnswer = { body: { success: true, message: 'ok' } };
        const doc = { uri: vscode.Uri.file(file), fileName: file, isDirty: true, getText: () => source('// mine'), save };
        (vscode.workspace as any).textDocuments = [doc];
        editor.autoSaveAllDirtyBlocks();
        await vi.waitFor(() => expect(editor.safetySavePaths.size).toBe(0));
        willSave({ document: doc, reason: (vscode as any).TextDocumentSaveReason.Manual });
        await editor.onDocumentSaved(doc);
        await vi.waitFor(() => expect(sent()).toHaveLength(1));
    });
});
