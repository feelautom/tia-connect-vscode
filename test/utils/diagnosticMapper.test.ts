import { describe, it, expect } from 'vitest';
import {
    extractLineInfo,
    findSymbolLine,
    mapDiagnostics,
    parseCompilerRefusal,
} from '../../src/utils/diagnosticMapper';

describe('extractLineInfo', () => {
    it('extracts "Line 42, Column 5"', () => {
        const result = extractLineInfo('Line 42, Column 5: Unexpected token');
        expect(result).toEqual({ line: 42, column: 5 });
    });

    it('extracts "line 10, col 3"', () => {
        const result = extractLineInfo('Error at line 10, col 3');
        expect(result).toEqual({ line: 10, column: 3 });
    });

    it('extracts "(Line: 12; Col: 3)"', () => {
        const result = extractLineInfo('Something (Line: 12; Col: 3) failed');
        expect(result).toEqual({ line: 12, column: 3 });
    });

    it('extracts "Line 7:" without column', () => {
        const result = extractLineInfo('Line 7: syntax error');
        expect(result).toEqual({ line: 7, column: 0 });
    });

    it('returns null when no line info', () => {
        expect(extractLineInfo('General compilation error')).toBeNull();
    });

    it('returns null for empty string', () => {
        expect(extractLineInfo('')).toBeNull();
    });
});

describe('findSymbolLine', () => {
    const sourceCode = [
        'FUNCTION_BLOCK FB_Motor',
        'VAR_INPUT',
        '    Start : Bool;',
        '    Stop : Bool;',
        'END_VAR',
        'VAR_OUTPUT',
        '    Running : Bool;',
        'END_VAR',
        'IF Start AND NOT Stop THEN',
        '    Running := TRUE;',
        'END_IF;',
    ].join('\n');

    it('finds line with quoted symbol', () => {
        const line = findSymbolLine(sourceCode, "Variable 'Running' is not defined");
        expect(line).toBe(6); // 0-based, line with "Running : Bool"
    });

    it('finds line with double-quoted symbol', () => {
        const line = findSymbolLine(sourceCode, 'Unknown identifier "Stop"');
        expect(line).toBe(3); // 0-based, line with "Stop : Bool"
    });

    it('returns 0 when no match found', () => {
        const line = findSymbolLine(sourceCode, 'Unknown error occurred');
        expect(line).toBe(0);
    });

    it('returns 0 for empty source', () => {
        const line = findSymbolLine('', "Variable 'X' not found");
        expect(line).toBe(0);
    });

    it('ignores very short symbols', () => {
        const line = findSymbolLine(sourceCode, "Error in 'X'");
        expect(line).toBe(0); // 'X' is too short (< 2 chars)
    });
});

describe('mapDiagnostics', () => {
    it('maps messages with line info', () => {
        const messages = [
            { Description: 'Error at Line 5, Column 10: bad token', ErrorLevel: 'Error' as const, Path: 'PLC_1/FB1' },
        ];

        const result = mapDiagnostics(messages);
        expect(result).toHaveLength(1);
        expect(result[0].line).toBe(4); // 0-based
        expect(result[0].column).toBe(10);
        expect(result[0].severity).toBe('Error');
    });

    it('maps messages using symbol search', () => {
        const sourceCode = 'VAR\n    myVar : Int;\nEND_VAR\nmyVar := 42;';
        const messages = [
            { Description: "Variable 'myVar' type mismatch", ErrorLevel: 'Warning' as const, Path: '' },
        ];

        const result = mapDiagnostics(messages, sourceCode);
        expect(result).toHaveLength(1);
        expect(result[0].line).toBe(1); // 0-based, first occurrence of myVar
    });

    it('falls back to line 0 when no info available', () => {
        const messages = [
            { Description: 'General error', ErrorLevel: 'Error' as const, Path: '' },
        ];

        const result = mapDiagnostics(messages);
        expect(result).toHaveLength(1);
        expect(result[0].line).toBe(0);
    });

    it('handles empty messages', () => {
        const result = mapDiagnostics([]);
        expect(result).toHaveLength(0);
    });

    it('prefers explicit line info over symbol search', () => {
        const sourceCode = 'Line1\nLine2\nLine3';
        const messages = [
            { Description: "Line 3: 'Line1' is bad", ErrorLevel: 'Error' as const, Path: '' },
        ];

        const result = mapDiagnostics(messages, sourceCode);
        expect(result[0].line).toBe(2); // Line 3 → 0-based index 2
    });
});

/**
 * TIA numbers the lines of a block body. Measured on TIA Portal V21 on 31/12/2026 with one fault sent in several forms:
 * line 1 is the line after BEGIN for a CRLF text and BEGIN itself for an LF text, blank lines or not.
 */
describe('lines of the block body', () => {
    const at = (source: string, description: string, block?: string) =>
        mapDiagnostics([{ Path: '', Description: description, ErrorLevel: 'Error' }], source, block)[0];

    it('counts from the line after BEGIN in a CRLF text', () => {
        expect(at('FUNCTION_BLOCK "A"\r\nBEGIN\r\n\t\r\n\t #a := 1\r\nEND_FUNCTION_BLOCK', '2: Incomplete instruction.'))
            .toMatchObject({ line: 3, message: 'Incomplete instruction.' });
        expect(at('FUNCTION "A" : Void\r\nBEGIN\r\n#a := 1\r\nEND_FUNCTION', '1: Incomplete instruction.').line).toBe(2);
    });

    it('counts from BEGIN itself in an LF text', () => {
        expect(at('FUNCTION_BLOCK "A"\nBEGIN\nNETWORK\nTITLE =\nEND_FUNCTION_BLOCK', '2: Tag NETWORK not defined.')).toMatchObject({ line: 2 });
        expect(at('FUNCTION "A" : Void\nBEGIN\n\n#a := 1\nEND_FUNCTION', '3: Incomplete instruction.').line).toBe(3);
    });

    it('counts in the block that failed when the source holds several', () => {
        const source = 'FUNCTION "A" : Void\nBEGIN\n\n;\nEND_FUNCTION\nFUNCTION "B" : Void\nBEGIN\n\n#x := 1\nEND_FUNCTION'.replace(/\n/g, '\r\n');
        expect(at(source, '2: Incomplete instruction.', 'B').line).toBe(8);
        expect(at(source, '2: Incomplete instruction.').line).toBe(3);
    });

    it('never points outside the text', () => {
        expect(at('FUNCTION "A" : Void\nBEGIN\n\n;\nEND_FUNCTION', '400: Incomplete instruction.').line).toBe(4);
        expect(at('no body here', '3: Incomplete instruction.').line).toBe(0);
    });
});

describe('parseCompilerRefusal', () => {
    it('reads errors and warnings, the failed block, and drops the closing count', () => {
        const refusal = "Original failure: Block 'FB_1' failed compilation/validation.\n--- Compilation Result: Error ---\r\nERRORS (2):\r\n  \u2717 1: Tag #a not defined.\r\n  \u2717 Compiling finished (errors: 1; warnings: 1)\r\nWARNINGS (1):\r\n  \u26a0 3: Unused.\r\n";
        expect(parseCompilerRefusal(refusal)).toEqual([
            { Path: 'FB_1', Description: '1: Tag #a not defined.', ErrorLevel: 'Error' },
            { Path: 'FB_1', Description: '3: Unused.', ErrorLevel: 'Warning' },
        ]);
    });

    it('keeps an error that ends with its position, in the refusal and in the Problems panel', () => {
        const refusal = "Block 'A' failed compilation/validation.\n--- Compilation Result: Error ---\n  \u2717 Syntax error (Line: 2; Col: 3)\n";
        const messages = parseCompilerRefusal(refusal);
        expect(messages.map(m => m.Description)).toEqual(['Syntax error (Line: 2; Col: 3)']);
        expect(mapDiagnostics(messages)).toHaveLength(1);
    });

    it('marks each message in its own block when several are refused together', () => {
        const refusal = ['A', 'B'].map(name => `Block '${name}' failed compilation/validation.\n--- Compilation Result: Error ---\nERRORS (1):\n  \u2717 2: Incomplete instruction.\n`).join('\n');
        const body = (name: string) => `FUNCTION "${name}" : Void\nBEGIN\n\n  #x := 1\nEND_FUNCTION\n`.replace(/\n/g, '\r\n');
        expect(mapDiagnostics(parseCompilerRefusal(refusal), body('A') + body('B')).map(d => d.line)).toEqual([3, 8]);
    });

    it('finds nothing in another refusal', () => {
        expect(parseCompilerRefusal('TIA Portal is busy.')).toEqual([]);
    });
});
