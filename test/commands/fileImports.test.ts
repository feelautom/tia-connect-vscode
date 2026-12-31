import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), importAndGenerate: vi.fn() }));

vi.mock('../../src/api/client', () => ({ client: { post: mocks.post, get: mocks.get } }));
vi.mock('../../src/api/blocks', () => ({
    compileDevice: vi.fn(), compileBlock: vi.fn(), getBlockContent: vi.fn(), exportBlockSource: vi.fn(),
    importAndGenerate: mocks.importAndGenerate, generateAndImportBlock: vi.fn(),
}));
vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn(), showOutput: vi.fn(), debug: vi.fn() }));

import { TiaApiError } from '../../src/api/errors';
import { registerBlockCommands } from '../../src/commands/blockCommands';
import { registerExportImportCommands } from '../../src/commands/exportImportCommands';

/** Refusal sent by T-IA Connect 3.0.0 for a file holding a tag already in the table (27/12/2026). */
const EXISTING = "1 tag name(s) already exist in the table: 'VSC_Neuve'. Rename these rows in the file, or re-run the import with overwrite enabled where the caller offers it.";

describe('file imports', () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
    let folder: string;

    beforeEach(() => {
        vi.restoreAllMocks();
        mocks.post.mockReset().mockResolvedValue({ Data: null });
        mocks.importAndGenerate.mockReset().mockResolvedValue(undefined);
        handlers.clear();
        vi.spyOn(vscode.commands, 'registerCommand').mockImplementation(((id: string, run: never) => {
            handlers.set(id, run);
            return { dispose: () => {} };
        }) as never);
        const context = { subscriptions: [] } as never;
        registerBlockCommands(context, {} as never);
        registerExportImportCommands(context);
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tia-import-'));
    });
    afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

    /** Imports one source file holding the given bytes and returns the text sent to T-IA Connect. */
    async function importSource(bytes: Buffer): Promise<string> {
        const file = path.join(folder, 'source.scl');
        fs.writeFileSync(file, bytes);
        vi.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([vscode.Uri.file(file)] as never);
        await handlers.get('tiaConnect.importSourceFile')!({ deviceName: 'PLC_1' });
        return mocks.importAndGenerate.mock.calls[0][1];
    }

    const scl = 'FUNCTION "Température" : Void // été';
    it.each([
        ['UTF-8', Buffer.from(scl, 'utf8')],
        ['UTF-8 with a byte order mark', Buffer.from('\uFEFF' + scl, 'utf8')],
        ['UTF-16 little endian', Buffer.from('\uFEFF' + scl, 'utf16le')],
        ['UTF-16 big endian', Buffer.from('\uFEFF' + scl, 'utf16le').swap16()],
        ['Windows-1252', Buffer.from(scl, 'latin1')],
    ])('sends the exact text of a source file written in %s', async (_name, bytes) => {
        expect(await importSource(bytes)).toBe(scl);
    });

    it('shows the new block: the project is read again after an import, and only then', async () => {
        const run = vi.spyOn(vscode.commands, 'executeCommand');
        mocks.importAndGenerate.mockRejectedValueOnce(new Error('refused'));
        await importSource(Buffer.from(scl, 'utf8'));
        expect(run).not.toHaveBeenCalledWith('tiaConnect.refreshProject');
        await importSource(Buffer.from(scl, 'utf8'));
        expect(run).toHaveBeenCalledWith('tiaConnect.refreshProject');
    });

    it.each(['source.stl', 'SOURCE.AWL'])('refuses %s with a message and sends nothing', async name => {
        const file = path.join(folder, name);
        fs.writeFileSync(file, 'FUNCTION "FC_Stl" : Void');
        vi.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([vscode.Uri.file(file)] as never);
        const shown = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined as never);
        await handlers.get('tiaConnect.importSourceFile')!({ deviceName: 'PLC_1' });
        expect(shown.mock.calls.join()).toContain('cannot import STL files yet');
        expect(mocks.importAndGenerate).not.toHaveBeenCalled();
    });

    it('still imports the SCL file chosen together with a refused STL one', async () => {
        const files = ['first.stl', 'second.scl'].map(name => path.join(folder, name));
        files.forEach(file => fs.writeFileSync(file, scl));
        vi.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue(files.map(file => vscode.Uri.file(file)) as never);
        await handlers.get('tiaConnect.importSourceFile')!({ deviceName: 'PLC_1' });
        expect(mocks.importAndGenerate).toHaveBeenCalledTimes(1);
    });

    /** Runs the CSV import of one table, answering the replacement question with `answer`. */
    async function importCsv(answer: 'Replace' | undefined): Promise<void> {
        vi.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([vscode.Uri.file(path.join(folder, 'tags.csv'))] as never);
        vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(answer as never);
        await handlers.get('tiaConnect.importTagsCsv')!({ deviceName: 'PLC_1', tagTableName: 'T' });
    }

    it('asks before replacing tags that already exist, then imports again with overwrite', async () => {
        mocks.post.mockRejectedValueOnce(new TiaApiError(EXISTING, 'rejected', 400));
        const error = vi.spyOn(vscode.window, 'showErrorMessage');
        await importCsv('Replace');

        expect(vi.mocked(vscode.window.showWarningMessage).mock.calls[0]).toEqual([
            expect.any(String), { modal: true, detail: expect.stringContaining('VSC_Neuve') }, 'Replace']);
        expect(mocks.post.mock.calls.map(call => call[1].overwrite)).toEqual([false, true]);
        expect(error).not.toHaveBeenCalled();
    });

    it('changes nothing when the user refuses the replacement', async () => {
        mocks.post.mockRejectedValueOnce(new TiaApiError(EXISTING, 'rejected', 400));
        const info = vi.spyOn(vscode.window, 'showInformationMessage');
        await importCsv(undefined);

        expect(mocks.post).toHaveBeenCalledOnce();
        expect(info).not.toHaveBeenCalled();
    });

    it('never offers to replace tags for another refusal', async () => {
        mocks.post.mockRejectedValueOnce(new TiaApiError('Row 2: unknown data type', 'rejected', 400));
        const error = vi.spyOn(vscode.window, 'showErrorMessage');
        await importCsv('Replace');

        expect(mocks.post).toHaveBeenCalledOnce();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(expect.stringContaining('Row 2: unknown data type'));
    });

    // T-IA Connect 3.0.0 replaces the tags of the same name from an Excel file without refusing nor warning.
    it.each([['Replace', 1], [undefined, 0]] as const)('asks before any Excel import (%s: %i call)', async (answer, calls) => {
        vi.spyOn(vscode.window, 'showOpenDialog').mockResolvedValue([vscode.Uri.file(path.join(folder, 'tags.xlsx'))] as never);
        const question = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue((answer && 'Import') as never);
        await handlers.get('tiaConnect.importTagsXlsx')!({ deviceName: 'PLC_1', tagTableName: 'T' });

        expect(question).toHaveBeenCalledOnce();
        expect(mocks.post).toHaveBeenCalledTimes(calls);
        // The user has just agreed to replace: T-IA Connect versions after 3.0.0 refuse the file without this flag.
        if (calls) { expect(mocks.post.mock.calls[0][1]).toMatchObject({ overwrite: true }); }
    });
});
