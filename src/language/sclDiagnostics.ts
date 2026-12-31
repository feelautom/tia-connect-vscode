import * as vscode from 'vscode';

// Pairs of opening/closing keywords
const BLOCK_PAIRS: [RegExp, RegExp, string][] = [
    [/^\s*IF\b/i, /\bEND_IF\s*;/i, 'END_IF'],
    [/^\s*CASE\b/i, /\bEND_CASE\s*;/i, 'END_CASE'],
    [/^\s*FOR\b/i, /\bEND_FOR\s*;/i, 'END_FOR'],
    [/^\s*WHILE\b/i, /\bEND_WHILE\s*;/i, 'END_WHILE'],
    [/^\s*REPEAT\b/i, /\bEND_REPEAT\s*;/i, 'END_REPEAT'],
];

const SECTION_START_RE = /^\s*(VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_TEMP|VAR_STATIC|VAR_CONSTANT|VAR)\b/i;
const SECTION_END_RE = /^\s*END_VAR\b/i;
const BLOCK_HEADER_RE = /^\s*(FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|ORGANIZATION_BLOCK|TYPE)\b/i;
const BLOCK_END_RE = /^\s*(END_FUNCTION_BLOCK|END_FUNCTION|END_DATA_BLOCK|END_ORGANIZATION_BLOCK|END_TYPE)\b/i;

export function createSclDiagnostics(context: vscode.ExtensionContext): vscode.DiagnosticCollection {
    const collection = vscode.languages.createDiagnosticCollection('scl-syntax');

    const updateDiagnostics = (document: vscode.TextDocument) => {
        if (document.languageId !== 'scl') {
            collection.delete(document.uri);
            return;
        }
        collection.set(document.uri, analyzeSclDocument(document));
    };

    // Run on open and change
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(updateDiagnostics),
        vscode.workspace.onDidChangeTextDocument(e => updateDiagnostics(e.document)),
        vscode.workspace.onDidCloseTextDocument(doc => collection.delete(doc.uri)),
        collection,
    );

    // Analyze already open documents
    for (const doc of vscode.workspace.textDocuments) {
        updateDiagnostics(doc);
    }

    return collection;
}

/**
 * Runs every syntax check on an SCL text and returns the problems to underline.
 * These checks are local hints: TIA Portal alone decides whether the block compiles, so a doubtful text must stay silent.
 * Exported for the tests.
 */
export function analyzeSclDocument(document: vscode.TextDocument): vscode.Diagnostic[] {
    const diagnostics: vscode.Diagnostic[] = [];
    const text = document.getText();
    const lines = text.split(/\r?\n/);

    checkUnmatchedSections(lines, diagnostics);
    checkUnmatchedBlockEnds(lines, diagnostics);
    checkUnmatchedParentheses(lines, diagnostics);
    checkControlFlowBlocks(lines, diagnostics);

    return diagnostics;
}

function checkUnmatchedSections(lines: string[], diagnostics: vscode.Diagnostic[]): void {
    const openSections: { name: string; line: number }[] = [];

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        // Skip comments
        if (trimmed.startsWith('//')) { continue; }

        const startMatch = trimmed.match(SECTION_START_RE);
        if (startMatch) {
            openSections.push({ name: startMatch[1], line: i });
            continue;
        }

        if (SECTION_END_RE.test(trimmed)) {
            if (openSections.length > 0) {
                openSections.pop();
            } else {
                diagnostics.push(new vscode.Diagnostic(
                    new vscode.Range(i, 0, i, trimmed.length),
                    'END_VAR without matching VAR section',
                    vscode.DiagnosticSeverity.Error,
                ));
            }
        }
    }

    for (const open of openSections) {
        diagnostics.push(new vscode.Diagnostic(
            new vscode.Range(open.line, 0, open.line, lines[open.line].length),
            `${open.name} section is not closed (missing END_VAR)`,
            vscode.DiagnosticSeverity.Error,
        ));
    }
}

function checkUnmatchedBlockEnds(lines: string[], diagnostics: vscode.Diagnostic[]): void {
    let blockHeader: { kind: string; line: number } | null = null;
    let foundEnd = false;

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('//')) { continue; }

        const headerMatch = trimmed.match(BLOCK_HEADER_RE);
        if (headerMatch) {
            blockHeader = { kind: headerMatch[1].toUpperCase(), line: i };
            continue;
        }

        if (BLOCK_END_RE.test(trimmed)) {
            foundEnd = true;
        }
    }

    if (blockHeader && !foundEnd) {
        const expectedEnd = `END_${blockHeader.kind}`;
        diagnostics.push(new vscode.Diagnostic(
            new vscode.Range(blockHeader.line, 0, blockHeader.line, lines[blockHeader.line].length),
            `Block is not closed (missing ${expectedEnd})`,
            vscode.DiagnosticSeverity.Error,
        ));
    }
}

/** Lines whose text is free up to the end of the line: a region name or a title may hold a lone apostrophe or parenthesis. */
const FREE_TEXT_RE = /^\s*(?:(?:END_)?REGION\b|TITLE\s*=)/i;

/** What the scanner is inside of: plain code, or a comment that may continue on the next lines, with the mark that closes it. */
type ScanState = 'code' | '*)' | '*/)';

/**
 * Underlines the parentheses that have no partner.
 *
 * A statement may span several lines, so the count runs over the whole statement and not over one line.
 * Strings ('...', where $ escapes the next character), quoted names ("...") and comments (line, block and multilingual) are skipped,
 * and so are the free texts (region names, titles).
 * A `;` ends the statement: whatever is still open there is reported on the line that opened it, then the count starts
 * again from zero, so that one mistake never spreads to the rest of the block.
 * A line gets at most one "unmatched closing" error.
 */
function checkUnmatchedParentheses(lines: string[], diagnostics: vscode.Diagnostic[]): void {
    let state: ScanState = 'code';
    // How many (* *) comments are open: TIA Portal accepts a comment inside a comment, and only the outer mark ends it.
    let depth = 0;
    // Line number of each parenthesis still open in the current statement.
    let open: number[] = [];

    const reportOpen = () => {
        for (const line of new Set(open)) {
            const count = open.filter(l => l === line).length;
            diagnostics.push(new vscode.Diagnostic(
                new vscode.Range(line, 0, line, lines[line].length),
                `${count} unclosed parenthesis(es) on this line`,
                vscode.DiagnosticSeverity.Warning,
            ));
        }
        open = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (state === 'code' && FREE_TEXT_RE.test(line)) { continue; }
        let extraClosingReported = false;
        let c = 0;
        while (c < line.length) {
            if (state !== 'code') {
                const end = line.indexOf(state, c);
                const nested = state === '*)' ? line.indexOf('(*', c) : -1;
                if (nested >= 0 && (end < 0 || nested < end)) { depth++; c = nested + 2; continue; }
                if (end < 0) { break; }
                c = end + state.length;
                if (--depth === 0) { state = 'code'; }
                continue;
            }
            if (line.startsWith('//', c)) { break; }
            // The longer mark is tested first; both comments start with a parenthesis that must not be counted.
            if (line.startsWith('(/*', c)) { state = '*/)'; depth = 1; c += 3; continue; }
            if (line.startsWith('(*', c)) { state = '*)'; depth = 1; c += 2; continue; }

            const ch = line[c];
            if (ch === '\'' || ch === '"') {
                c = skipQuoted(line, c);
                continue;
            }
            if (ch === '(') {
                open.push(i);
            } else if (ch === ')') {
                if (open.length > 0) {
                    open.pop();
                } else if (!extraClosingReported) {
                    extraClosingReported = true;
                    diagnostics.push(new vscode.Diagnostic(
                        new vscode.Range(i, 0, i, line.length),
                        'Unmatched closing parenthesis',
                        vscode.DiagnosticSeverity.Error,
                    ));
                }
            } else if (ch === ';') {
                reportOpen();
            }
            c++;
        }
    }
    reportOpen();
}

/**
 * Returns the index just after the string or quoted name that starts at `start`.
 * Neither can span two lines in SCL: without a closing quote the rest of the line is skipped, and the next line is read as code.
 */
function skipQuoted(line: string, start: number): number {
    const quote = line[start];
    for (let c = start + 1; c < line.length; c++) {
        // $ is the SCL escape character in strings ($' and $$); it has no special meaning in a quoted name.
        if (quote === '\'' && line[c] === '$') { c++; continue; }
        if (line[c] === quote) { return c + 1; }
    }
    return line.length;
}

function checkControlFlowBlocks(lines: string[], diagnostics: vscode.Diagnostic[]): void {
    // Only check inside BEGIN..END_* block
    let inCode = false;

    for (const pair of BLOCK_PAIRS) {
        const [openRe, closeRe, closeName] = pair;
        const openStack: number[] = [];

        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (trimmed.startsWith('//')) { continue; }

            if (/^\s*BEGIN\b/i.test(trimmed)) { inCode = true; continue; }
            if (BLOCK_END_RE.test(trimmed)) { inCode = false; continue; }

            if (!inCode) { continue; }

            // Check for opening keyword (only at start of statement, not inside expressions)
            if (openRe.test(trimmed)) {
                openStack.push(i);
            }
            if (closeRe.test(trimmed)) {
                if (openStack.length > 0) {
                    openStack.pop();
                }
            }
        }

        for (const openLine of openStack) {
            diagnostics.push(new vscode.Diagnostic(
                new vscode.Range(openLine, 0, openLine, lines[openLine].length),
                `Missing ${closeName}`,
                vscode.DiagnosticSeverity.Warning,
            ));
        }
    }
}
