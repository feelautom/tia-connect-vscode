import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn(), showOutput: vi.fn(), debug: vi.fn() }));

import { registerBlockCommands } from '../../src/commands/blockCommands';
import { stubServer } from '../connection/helpers';

const commands = (vscode as any).commands;

/**
 * The text import of T-IA Connect 3.0.314 always reads its source as SCL, so an STL block sent that way was
 * refused by TIA ("Tag NETWORK not defined"). Only a real TIA Portal proves that the block is created (VM test).
 */
describe('creating a block', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        commands.reset();
        (vscode.workspace as any).isTrusted = true;
        registerBlockCommands({ subscriptions: [] } as never, {} as never);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    /** Creates block `Block_1` of this type and language on PLC_1 and returns the calls that write in the project. */
    async function create(type: string, language: string) {
        vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) =>
            items.find((i: any) => i.value === type || i.label === language));
        vi.spyOn(vscode.window as any, 'showInputBox').mockResolvedValue('Block_1');
        const { calls } = stubServer({
            'POST /api/devices/PLC_1/external-sources/import-and-generate': {},
            'POST /api/blockgeneration/generate-and-import': {},
        });
        await commands.executeCommand('tiaConnect.createBlock', { deviceName: 'PLC_1' });
        return calls.filter(call => call.method === 'POST' && !call.path.startsWith('/api/telemetry'));
    }

    it.each(['FB', 'FC', 'OB'])('never sends an STL %s through the SCL import', async type => {
        const writes = await create(type, 'STL');
        expect(writes.map(call => call.path)).toEqual(['/api/blockgeneration/generate-and-import']);
        expect(writes[0].body).toEqual({ DeviceName: 'PLC_1', BlockType: type, Name: 'Block_1', Language: 'STL' });
    });

    it('keeps the SCL import for an SCL block', async () => {
        const writes = await create('FB', 'SCL');
        expect(writes.map(call => call.path)).toEqual(['/api/devices/PLC_1/external-sources/import-and-generate']);
        expect(writes[0].body.SclContent).toContain('FUNCTION_BLOCK "Block_1"');
    });
});
