import { describe, it, expect, vi } from 'vitest';
import { getBlockDetails, normalizeCompilationResult, flattenMessages, mapState } from '../../src/api/blocks';
import { stubServer } from '../connection/helpers';

describe('mapState', () => {
    it('maps "error" to Error', () => {
        expect(mapState('error')).toBe('Error');
        expect(mapState('Error')).toBe('Error');
        expect(mapState('ERROR')).toBe('Error');
    });

    it('maps "warning" to Warning', () => {
        expect(mapState('warning')).toBe('Warning');
        expect(mapState('Warning')).toBe('Warning');
    });

    it('maps anything else to Info', () => {
        expect(mapState('info')).toBe('Info');
        expect(mapState('success')).toBe('Info');
        expect(mapState('')).toBe('Info');
    });
});

describe('flattenMessages', () => {
    it('extracts flat messages', () => {
        const msgs = [
            { Description: 'Error in block', State: 'Error', Path: 'PLC_1/FB1' },
            { Description: 'Minor issue', State: 'Warning', Path: 'PLC_1/FB1' },
        ];
        const result = flattenMessages(msgs);
        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({ Path: 'PLC_1/FB1', Description: 'Error in block', ErrorLevel: 'Error' });
        expect(result[1]).toEqual({ Path: 'PLC_1/FB1', Description: 'Minor issue', ErrorLevel: 'Warning' });
    });

    it('handles nested messages', () => {
        const msgs = [
            {
                Description: 'Parent',
                State: 'Error',
                Path: 'PLC_1',
                Messages: [
                    { Description: 'Child 1', State: 'Warning', Path: 'PLC_1/FB1' },
                    { Description: 'Child 2', State: 'Error', Path: 'PLC_1/FB2' },
                ],
            },
        ];
        const result = flattenMessages(msgs);
        expect(result).toHaveLength(3);
        expect(result[0].Description).toBe('Parent');
        expect(result[1].Description).toBe('Child 1');
        expect(result[2].Description).toBe('Child 2');
    });

    it('handles camelCase keys from API', () => {
        const msgs = [
            { description: 'Lower case', state: 'error', path: 'PLC_1/Main' },
        ];
        const result = flattenMessages(msgs);
        expect(result).toHaveLength(1);
        expect(result[0].Description).toBe('Lower case');
        expect(result[0].Path).toBe('PLC_1/Main');
        expect(result[0].ErrorLevel).toBe('Error');
    });

    it('skips messages without description', () => {
        const msgs = [
            { State: 'Error' }, // no Description
            { Description: 'Valid', State: 'Warning', Path: '' },
        ];
        const result = flattenMessages(msgs);
        expect(result).toHaveLength(1);
        expect(result[0].Description).toBe('Valid');
    });

    it('handles empty array', () => {
        expect(flattenMessages([])).toEqual([]);
    });

    it('handles deeply nested messages', () => {
        const msgs = [
            {
                Description: 'L1',
                State: 'Info',
                Path: '',
                Messages: [
                    {
                        Description: 'L2',
                        State: 'Warning',
                        Path: '',
                        messages: [
                            { Description: 'L3', State: 'Error', Path: 'deep' },
                        ],
                    },
                ],
            },
        ];
        const result = flattenMessages(msgs);
        expect(result).toHaveLength(3);
        expect(result[2].Description).toBe('L3');
        expect(result[2].ErrorLevel).toBe('Error');
    });
});

describe('normalizeCompilationResult', () => {
    it('normalizes successful compilation', () => {
        const data = {
            Result: {
                State: 'Success',
                ErrorCount: 0,
                WarningCount: 2,
                Messages: [
                    { Description: 'Warning 1', State: 'Warning', Path: 'PLC_1' },
                    { Description: 'Warning 2', State: 'Warning', Path: 'PLC_1' },
                ],
            },
        };
        const result = normalizeCompilationResult(data);
        expect(result.Success).toBe(true);
        expect(result.ErrorCount).toBe(0);
        expect(result.WarningCount).toBe(2);
        expect(result.Messages).toHaveLength(2);
    });

    it('normalizes failed compilation', () => {
        const data = {
            Result: {
                State: 'Error',
                ErrorCount: 1,
                WarningCount: 0,
                Messages: [
                    { Description: 'Syntax error', State: 'Error', Path: 'PLC_1/FB1' },
                ],
            },
        };
        const result = normalizeCompilationResult(data);
        expect(result.Success).toBe(false);
        expect(result.ErrorCount).toBe(1);
    });

    it('handles null/undefined data', () => {
        const result = normalizeCompilationResult(null);
        expect(result.Success).toBe(false);
        expect(result.ErrorCount).toBe(0);
        expect(result.WarningCount).toBe(0);
        expect(result.Messages).toEqual([]);
    });

    it('handles flat data (no Result wrapper)', () => {
        const data = {
            State: 'Success',
            ErrorCount: 0,
            WarningCount: 0,
            Messages: [],
        };
        const result = normalizeCompilationResult(data);
        expect(result.Success).toBe(true);
    });

    it('handles camelCase keys', () => {
        const data = {
            state: 'success',
            errorCount: 1,
            warningCount: 3,
            messages: [],
        };
        const result = normalizeCompilationResult(data);
        expect(result.ErrorCount).toBe(1);
        expect(result.WarningCount).toBe(3);
    });

    it('Success is false when ErrorCount > 0 even if State is Success', () => {
        const data = {
            State: 'Success',
            ErrorCount: 1,
            WarningCount: 0,
            Messages: [],
        };
        const result = normalizeCompilationResult(data);
        expect(result.Success).toBe(false);
    });
});

describe('compilation of a device', () => {
    // Shape of T-IA Connect 3.0.314 for PLC_1 on 30/12/2026: one closing line for the hardware, one for the program.
    const fault = { Description: 'Inputs or outputs are used that do not exist in the configured hardware.', State: 'Warning', Path: 'PLC_1' };
    const closing = (path: string, state = 'Warning', text = 'Compiling finished (errors: 0; warnings: 1)') => ({ Description: text, State: state, Path: path });
    const answer = (counts: object, messages: unknown[]) => normalizeCompilationResult({ State: 'Warning', ErrorCount: 0, WarningCount: 0, ...counts, Messages: messages });

    it('leaves the closing line of each part out of the list and of the count', () => {
        const result = answer({ WarningCount: 4 }, [fault, closing('PLC_1/Hardware'), { ...fault, Path: 'PLC_1/Hardware' }, closing('PLC_1')]);
        expect(result.WarningCount).toBe(2);
        expect(result.Messages.map(m => m.Description)).toEqual([fault.Description, fault.Description]);
    });

    it.each(['Übersetzen beendet (Fehler: 0; Warnungen: 1)', 'Compilation terminée (erreurs : 0 ; avertissements : 1).'])(
        'recognizes the closing line in the language of TIA Portal, for a device and for a block: %s', text => {
            expect(answer({ WarningCount: 2 }, [fault, closing('PLC_1', 'Warning', text)]).WarningCount).toBe(1);
            expect(normalizeCompilationResult({ CompileSuccess: true, Errors: [], Warnings: [fault.Description, text] }).WarningCount).toBe(1);
        });

    it('never hides a fault that ends with its position, for a device and for a block', () => {
        const at = 'Syntax error (Line: 12; Col: 3)';
        expect(answer({ State: 'Error', ErrorCount: 2 }, [{ ...fault, State: 'Error' }, closing('PLC_1', 'Error', at)])).toMatchObject({ ErrorCount: 2 });
        const block = normalizeCompilationResult({ CompileSuccess: false, Errors: ['Tag not defined.', at], Warnings: [] });
        expect(block.Messages.map(m => m.Description)).toContain(at);
    });

    it('keeps the closing line of level Info of a device, which counts nothing', () => {
        const result = answer({ WarningCount: 1 }, [fault, { ...fault, State: 'Information' }, closing('PLC_1', 'Information')]);
        expect(result.WarningCount).toBe(1);
        expect(result.Messages).toHaveLength(3);
    });

    it('keeps a fault that only looks like a closing line', () => {
        const faults = ['Error (1)', 'Tag "A" not defined (line: 3)', 'Wrong range (min: 0; max: 5) of iSpeed'].map(Description => ({ ...fault, Description }));
        expect(answer({ WarningCount: 3 }, [...faults, closing('PLC_1')]).Messages).toHaveLength(3);
    });

    it('keeps a closing line that is the only trace of its level, and stays a failure', () => {
        const result = answer({ State: 'Error', ErrorCount: 1, WarningCount: 1 }, [fault, closing('PLC_1', 'Error', 'Compiling finished (errors: 1; warnings: 1)')]);
        expect(result).toMatchObject({ Success: false, ErrorCount: 1, WarningCount: 1 });
        expect(result.Messages).toHaveLength(2);
    });
});

describe('content of a block', () => {
    it('asks T-IA Connect to keep the exact name of each parameter', async () => {
        const { calls } = stubServer({ '/api/devices/PLC_1/blocks/Main/content': { body: { success: true, data: { networks: [{ parameters: { EN: 'a', iSpeed: 'b' } }] } } } });
        const details = await getBlockDetails('PLC_1', 'Main');
        expect(calls).toHaveLength(1);
        expect(details.Networks[0].Parameters).toEqual({ EN: 'a', iSpeed: 'b' });
        vi.unstubAllGlobals();
    });
});

describe('compilation of one block', () => {
    // Answer of T-IA Connect 3.0.314 for FB_Motor on 30/12/2026: TIA Portal ends its list with its own count.
    const closing = 'Compiling finished (errors: 0; warnings: 1)';

    it('counts the warnings of TIA Portal, not its closing line', () => {
        const result = normalizeCompilationResult({ CompileSuccess: true, Errors: [], Warnings: ['Inputs or outputs are used that do not exist in the configured hardware.', closing] });
        expect(result).toMatchObject({ Success: true, ErrorCount: 0, WarningCount: 1 });
        expect(result.Messages.map(message => message.Description)).not.toContain(closing);
    });

    it('keeps the closing line when nothing else explains a failure', () => {
        const only = 'Compiling finished (errors: 1; warnings: 0)';
        expect(normalizeCompilationResult({ CompileSuccess: false, Errors: [only] })).toMatchObject({ Success: false, ErrorCount: 1, Messages: [{ Description: only }] });
    });
});
