import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn(), showOutput: vi.fn(), debug: vi.fn() }));

import { BlockEditor } from '../../src/editors/blockEditor';
import { createDiagnostics } from '../../src/views/diagnostics';
import { stubServer } from '../connection/helpers';

/** FB_Conveyor as saved on 29/12/2026, semicolon of line 28 removed. */
const CONVEYOR = [
    'FUNCTION_BLOCK "FB_Conveyor"', "{ S7_Optimized_Access := 'TRUE' }", 'VERSION : 0.1', '   VAR_INPUT ', '      Start : Bool;',
    '      Stop : Bool;', '   END_VAR', '', '   VAR_OUTPUT ', '      Motor : Bool;', '   END_VAR', '', '   VAR ', '      Running : Bool;',
    '   END_VAR', '', '', 'BEGIN', '\t', '\t // Latching logic, Stop has priority', '\t IF #Stop THEN', '\t     #Running := FALSE;',
    '\t ELSIF #Start THEN', '\t     #Running := TRUE;', '\t END_IF;', '\t ', '\t // Motor output follows the latched state',
    '\t #Motor := #Running', '\t', 'END_FUNCTION_BLOCK', '',
].join('\r\n');

/** Refusal of T-IA Connect 3.0.314 for that text, copied from the journal of the VM test. */
const REFUSAL = "The source generation or compilation failed, so every object it replaced was restored and every object it created was removed. Original failure: Block 'FB_Conveyor' failed compilation/validation.\n--- Compilation Result: Error ---\r\nERRORS (2):\r\n  \u2717 10: Incomplete instruction.\r\n  \u2717 Compiling finished (errors: 1; warnings: 0)\r\n";

describe('errors of a saved block', () => {
    const marks = new Map<string, any[]>();
    let editor: any;
    let errors: string[];

    beforeEach(() => {
        vi.restoreAllMocks();
        marks.clear();
        errors = [];
        (vscode.workspace as any).isTrusted = true;
        vi.spyOn(vscode.languages as any, 'createDiagnosticCollection').mockReturnValue({
            set: (uri: any, list: any[]) => { marks.set(uri.fsPath, list); }, delete: (uri: any) => { marks.delete(uri.fsPath); }, clear: () => marks.clear(), dispose: () => {},
        });
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (m: any) => { errors.push(m); });
        createDiagnostics();
        editor = new BlockEditor();
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    /** Saves `text` as FB_Conveyor of PLC_1 while T-IA Connect answers `reply`, and returns the marks left on the file. */
    async function save(text: string, reply: { status?: number; body?: unknown }): Promise<any[]> {
        stubServer({ '/api/instances': { body: { success: true, message: 'ok', data: [{ isActive: true, projectPath: 'C:\\P.ap21' }] } }, 'POST /api/devices/PLC_1/external-sources/import-and-generate': reply });
        const uri = vscode.Uri.file('C:/tmp/PLC_1_FB_Conveyor.scl');
        const doc = { uri, getText: () => text };
        (vscode.workspace as any).textDocuments = [doc];
        await editor.doReimport(doc, { deviceName: 'PLC_1', blockName: 'FB_Conveyor', language: 'SCL', project: 'C:\\P.ap21' }, uri.fsPath);
        return marks.get(uri.fsPath) ?? [];
    }
    const refused = (message: string) => ({ status: 400, body: { success: false, message } });

    it('marks the faulty line with the text of TIA', async () => {
        const list = await save(CONVEYOR, refused(REFUSAL));
        expect(list).toHaveLength(1);
        expect(list[0].range.start.line).toBe(27);
        expect(list[0].range.end.character).toBeGreaterThan(list[0].range.start.character);
        expect(list[0].message).toBe('Incomplete instruction.');
        expect(list[0].severity).toBe(vscode.DiagnosticSeverity.Error);
        expect(errors.join()).toContain('Incomplete instruction.');
    });

    it('removes the marks of an earlier attempt when the refusal gives no compiler message', async () => {
        await save(CONVEYOR, refused(REFUSAL));
        expect(await save(CONVEYOR, refused('TIA Portal is busy.'))).toEqual([]);
    });

    it('removes the marks once the block is accepted', async () => {
        await save(CONVEYOR, refused(REFUSAL));
        expect(await save(CONVEYOR.replace('#Running\r', '#Running;\r'), { body: { success: true, message: 'ok' } })).toEqual([]);
    });

    it('says that an STL block cannot be saved, and sends nothing', async () => {
        stubServer({});
        const sent = vi.spyOn(editor, 'doReimport');
        const warned = vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValue(undefined);
        const doc = { uri: vscode.Uri.file('C:/tmp/PLC_1_FC_Stl.stl'), getText: () => 'FUNCTION "FC_Stl" : Void' };
        vi.spyOn(editor.fileManager, 'isManagedFile').mockReturnValue(true);
        vi.spyOn(editor.fileManager, 'readMetadata').mockReturnValue({ deviceName: 'PLC_1', blockName: 'FC_Stl', language: 'STL', project: 'C:\\P.ap21' });
        await editor.onDocumentSaved(doc);
        expect(warned).not.toHaveBeenCalled(); // an automatic save stays silent
        editor.manualSavePaths.add(doc.uri.fsPath);
        await editor.onDocumentSaved(doc);
        expect(warned.mock.calls.join()).toContain('cannot save STL blocks yet');
        expect(sent).not.toHaveBeenCalled();
    });
});
