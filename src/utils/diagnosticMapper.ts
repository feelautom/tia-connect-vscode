/**
 * Diagnostic Mapper — map TIA Portal compilation errors to source file lines.
 * TIA compilation messages give a line inside the block body, a network, a path or only a symbol.
 * This module tries to map them to the actual lines in the open SCL/STL editor.
 */

import { CompilationMessage } from '../api/types';

export interface MappedDiagnostic {
    line: number;
    column: number;
    message: string;
    severity: 'Error' | 'Warning' | 'Info';
    path: string;
}

/**
 * Try to extract a line number from a compilation message.
 * TIA Portal sometimes includes patterns like:
 * - "Line 42, Column 5: ..."
 * - "Network 3: ..."
 * - "(Line: 12; Col: 3)"
 */
export function extractLineInfo(description: string): { line: number; column: number } | null {
    // Pattern: "Line 42, Column 5" or "line 42, col 5"
    const lineColMatch = description.match(/[Ll]ine[:\s]+(\d+)[,;]\s*[Cc]ol(?:umn)?[:\s]+(\d+)/);
    if (lineColMatch) {
        return { line: parseInt(lineColMatch[1], 10), column: parseInt(lineColMatch[2], 10) };
    }

    // Pattern: "(Line: 12; Col: 3)"
    const parenMatch = description.match(/\([Ll]ine:\s*(\d+);\s*[Cc]ol:\s*(\d+)\)/);
    if (parenMatch) {
        return { line: parseInt(parenMatch[1], 10), column: parseInt(parenMatch[2], 10) };
    }

    // Pattern: "Line 42:" or "line 42"
    const lineOnlyMatch = description.match(/[Ll]ine[:\s]+(\d+)/);
    if (lineOnlyMatch) {
        return { line: parseInt(lineOnlyMatch[1], 10), column: 0 };
    }

    return null;
}

/**
 * Try to find the line in source code that matches a symbol referenced in the error.
 * Searches for variable names, block names, etc. mentioned in the error message.
 */
export function findSymbolLine(sourceCode: string, description: string): number {
    // Extract quoted identifiers from the error message
    const quoted = description.match(/'([^']+)'/g) || description.match(/"([^"]+)"/g);
    if (!quoted) return 0;

    const lines = sourceCode.split('\n');
    for (const q of quoted) {
        const symbol = q.replace(/['"]/g, '');
        if (symbol.length < 2) continue;

        for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes(symbol)) {
                return i; // 0-based
            }
        }
    }

    return 0;
}

/** Shape of the closing line: two named numbers in the last parentheses. Used through {@link isClosingCount} only. */
const CLOSING_COUNT = /[(（][^()（）\d:：;；]+[:：]\s*\d+\s*[;；][^()（）\d:：;；]+[:：]\s*\d+\s*[)）][\s.]*$/;

/**
 * Tells the closing line of a TIA compilation, "Compiling finished (errors: 0; warnings: 1)": a count, not a fault in
 * the code. TIA Portal writes it in its own language, so only the shape is read, two named numbers in the last parentheses, as
 * T-IA Connect does. The full-width signs are those of Chinese. A fault ending with its position, "(Line: 12; Col: 3)",
 * has the same shape and is never a closing line: hiding an error is worse than one line too many. Limit: a real message ending the same way, such as
 * "Value out of range (min: 0; max: 10)", would be taken for a closing line.
 */
export function isClosingCount(text: string): boolean {
    return CLOSING_COUNT.test(text) && !extractLineInfo(text);
}

/**
 * Reads the compiler messages inside the text of a refused import. T-IA Connect sends them only there, one per line
 * after "--- Compilation Result", errors with a cross and warnings with a warning sign. The path of each message is the
 * name of its block, since one refusal may report several. Any other refusal gives an empty list.
 */
export function parseCompilerRefusal(refusal: string): CompilationMessage[] {
    const messages: CompilationMessage[] = [];
    if (!refusal.includes('--- Compilation Result')) { return messages; }
    let block = '';
    for (const [, sign, text, failed] of refusal.matchAll(/^[ \t]*([\u2717\u26a0])[ \t]*(.+?)[ \t\r]*$|Block '(.+?)' failed compilation/gm)) {
        if (failed) {
            block = failed;
        } else if (!isClosingCount(text)) {
            messages.push({ Path: block, Description: text, ErrorLevel: sign === '\u2717' ? 'Error' : 'Warning' });
        }
    }
    return messages;
}

/**
 * Converts a line number of TIA Portal, which counts inside the block body, into a 0-based line of the source. Measured
 * on V21: line 1 is the line after BEGIN when the text sent has Windows line endings (CRLF), and the BEGIN
 * line itself when it has LF only. Blank lines around BEGIN change nothing. The result stays inside the text.
 * @param blockName block that failed, for a source with several; the first body is used when it is not found.
 * @returns undefined when the source has no body.
 */
function bodyLine(sourceCode: string, tiaLine: number, blockName?: string): number | undefined {
    const lines = sourceCode.split(/\r?\n/);
    const isBegin = (line: string) => /^\s*BEGIN\b/i.test(line);
    const header = blockName === undefined ? -1 : lines.findIndex(line =>
        /^\s*(FUNCTION_BLOCK|FUNCTION|ORGANIZATION_BLOCK|DATA_BLOCK)\b/i.test(line) && line.includes(`"${blockName}"`));
    const begin = lines.findIndex((line, index) => index > header && isBegin(line));
    if (begin < 0) { return undefined; }
    const first = sourceCode.includes('\r\n') ? begin + 1 : begin;
    return Math.min(first + Math.max(tiaLine, 1) - 1, lines.length - 1);
}

/**
 * Map compilation messages to source file line numbers. The closing count of the compilation is left out.
 * Uses multiple strategies:
 * 1. Line of the block body given by TIA Portal ("10: Incomplete instruction."); the number is then left out of the text
 * 2. Extract explicit line/column from message text
 * 3. Search source code for referenced symbols
 * 4. Fall back to line 0
 * @param blockName block all the messages are about; without it, the path of each message names its block.
 */
export function mapDiagnostics(
    messages: CompilationMessage[],
    sourceCode?: string,
    blockName?: string,
): MappedDiagnostic[] {
    return messages.filter(msg => !isClosingCount(msg.Description)).map(msg => {
        const numbered = /^\s*(\d+):\s*(\S.*)$/s.exec(msg.Description);
        const line = numbered && sourceCode ? bodyLine(sourceCode, Number(numbered[1]), blockName ?? msg.Path) : undefined;
        if (numbered && line !== undefined) {
            return { line, column: 0, message: numbered[2], severity: msg.ErrorLevel, path: msg.Path };
        }

        // Strategy 2: explicit line info in the message
        const lineInfo = extractLineInfo(msg.Description);
        if (lineInfo) {
            return {
                line: lineInfo.line - 1, // Convert to 0-based
                column: lineInfo.column,
                message: msg.Description,
                severity: msg.ErrorLevel,
                path: msg.Path,
            };
        }

        // Strategy 3: symbol search in source code
        if (sourceCode) {
            const symbolLine = findSymbolLine(sourceCode, msg.Description);
            if (symbolLine > 0) {
                return {
                    line: symbolLine,
                    column: 0,
                    message: msg.Description,
                    severity: msg.ErrorLevel,
                    path: msg.Path,
                };
            }
        }

        // Strategy 4: fallback to line 0
        return {
            line: 0,
            column: 0,
            message: msg.Description,
            severity: msg.ErrorLevel,
            path: msg.Path,
        };
    });
}
