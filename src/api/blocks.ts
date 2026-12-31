import { client } from './client';
import { TiaApiError } from './errors';
import { BlockTreeNode, BlockContentDto, CompilationResult, CompilationMessage, CrossReferenceResult } from './types';
import { ApiResponse } from './types';
import { isClosingCount } from '../utils/diagnosticMapper';

export async function getBlockTree(deviceName: string): Promise<BlockTreeNode[]> {
    const res = await client.get<any>(
        `/api/devices/${enc(deviceName)}/blocks/tree`
    );
    const data = res.Data;
    // API returns a single root node (e.g. "Program blocks") with Children
    // We return the children directly as the tree roots
    if (data && !Array.isArray(data) && data.Children) {
        return data.Children as BlockTreeNode[];
    }
    // If it's already an array, use as-is
    if (Array.isArray(data)) {
        return data;
    }
    return [];
}

/** Get full block content (interface, networks, RawXml, SourceText) */
export async function getBlockContent(deviceName: string, blockName: string): Promise<BlockContentDto> {
    const res = await client.get<BlockContentDto>(
        `/api/devices/${enc(deviceName)}/blocks/${enc(blockName)}/content`
    );
    return res.Data;
}

/** Generate source text (SCL/STL) via ExternalSourceGroup.GenerateSource */
export async function exportBlockSource(deviceName: string, blockName: string): Promise<string> {
    const res = await client.get<any>(
        `/api/devices/${enc(deviceName)}/blocks/${enc(blockName)}/source`
    );
    return res.Data?.SourceText || '';
}

/** Reimport SCL/STL source into TIA Portal */
export async function importAndGenerate(deviceName: string, sclContent: string, sourceName?: string): Promise<ApiResponse> {
    const res = await client.post<unknown>(
        `/api/devices/${enc(deviceName)}/external-sources/import-and-generate`,
        { SclContent: sclContent, SourceName: sourceName }
    );
    return res;
}

/**
 * Creates an empty block of any language, STL and graphical ones included. T-IA Connect keeps it only if it compiles;
 * otherwise it throws with the reason of TIA Portal and the project is unchanged.
 */
export async function generateAndImportBlock(
    deviceName: string,
    blockType: string,
    blockName: string,
    language: string,
): Promise<ApiResponse> {
    const res = await client.post<unknown>(
        '/api/blockgeneration/generate-and-import',
        { DeviceName: deviceName, BlockType: blockType, Name: blockName, Language: language }
    );
    return res;
}

/** Compile entire device (synchronous) */
export async function compileDevice(deviceName: string): Promise<CompilationResult> {
    return readCompilation(client.post<any>(`/api/devices/${enc(deviceName)}/actions/compile-sync`));
}

/**
 * Reads a compilation answer. T-IA Connect answers HTTP 400 when the PLC code has errors and puts the TIA messages in
 * that answer: they are the result the user asked for, not a fault. Any other refusal is rethrown.
 */
async function readCompilation(request: Promise<{ Data: any }>): Promise<CompilationResult> {
    try {
        return normalizeCompilationResult((await request).Data);
    } catch (error) {
        if (error instanceof TiaApiError && error.failure === 'rejected' && hasCompilationResult(error.data)) {
            return normalizeCompilationResult(error.data);
        }
        throw error;
    }
}

/** True when the payload really is a compilation report, so an unrelated refusal is never shown as one. */
function hasCompilationResult(data: any): boolean {
    const result = data?.Result ?? data;
    return typeof (result?.ErrorCount ?? result?.errorCount) === 'number';
}

/** Compile a single block */
export async function compileBlock(deviceName: string, blockName: string): Promise<CompilationResult> {
    return readCompilation(client.post<any>(
        `/api/devices/${enc(deviceName)}/blocks/${enc(blockName)}/actions/compile`,
        {}
    ));
}

/** Export block as raw XML */
export async function exportBlockXml(deviceName: string, blockName: string): Promise<string> {
    // Use /content endpoint which reliably returns RawXml
    const details = await getBlockDetails(deviceName, blockName);
    if (details?.RawXml) {
        return details.RawXml;
    }
    throw new Error(`No XML available for block ${blockName}.`);
}

/**
 * Reads the answer of a compilation, of one block or of a whole device, into one shape. The closing lines of TIA Portal
 * ("Compiling finished (errors: 0; warnings: 3)") are neither listed nor counted, with
 * two exceptions: they stay when their level holds nothing else, being then its only trace, and a device keeps those of
 * level Info, which count nothing. No answer at all is a failure.
 * @internal Exported for testing
 */
export function normalizeCompilationResult(data: any): CompilationResult {
    if (!data) {
        return { Success: false, ErrorCount: 0, WarningCount: 0, Messages: [] };
    }
    // The compile response may nest results under "Result"
    const r = data.Result || data;
    // A single block answers with other names: CompileSuccess, and plain texts in Errors and Warnings.
    if (typeof r.CompileSuccess === 'boolean') {
        // TIA Portal ends the list with its own count, which is not one more fault. Alone, it is kept: it is the only trace.
        const texts = (list: unknown, ErrorLevel: CompilationMessage['ErrorLevel']): CompilationMessage[] => {
            const all = (Array.isArray(list) ? list : []).map(String);
            const faults = all.filter(text => !isClosingCount(text));
            return (faults.length ? faults : all).map(Description => ({ Path: '', Description, ErrorLevel }));
        };
        const errors = texts(r.Errors, 'Error');
        const warnings = texts(r.Warnings, 'Warning');
        return { Success: r.CompileSuccess, ErrorCount: errors.length, WarningCount: warnings.length, Messages: [...errors, ...warnings] };
    }
    const all = flattenMessages(r.Messages || r.messages || []);
    const isClosing = (m: CompilationMessage) => m.ErrorLevel !== 'Info' && isClosingCount(m.Description);
    // A device ends with one closing line per part, hardware and program, and TIA Portal counts each as one more fault.
    // As for a block, the lines of a level stay when that level holds nothing else: they are then the only trace.
    const dropped = all.filter(m => isClosing(m) && all.some(other => other.ErrorLevel === m.ErrorLevel && !isClosing(other)));
    const count = (total: number, level: CompilationMessage['ErrorLevel']) =>
        Math.max(0, total - dropped.filter(m => m.ErrorLevel === level).length);
    const errorCount = r.ErrorCount ?? r.errorCount ?? 0;
    return {
        Success: (r.State === 'Success' || r.State === 'success') && errorCount === 0,
        ErrorCount: count(errorCount, 'Error'),
        WarningCount: count(r.WarningCount ?? r.warningCount ?? 0, 'Warning'),
        Messages: all.filter(m => !dropped.includes(m)),
    };
}

/** @internal Exported for testing */
export function flattenMessages(messages: any[]): CompilationMessage[] {
    const result: CompilationMessage[] = [];
    for (const msg of messages) {
        // TIA groups messages under parents whose text is only a space.
        if ((msg.Description || msg.description || '').trim()) {
            result.push({
                Path: msg.Path || msg.path || '',
                Description: msg.Description || msg.description || '',
                ErrorLevel: mapState(msg.State || msg.state) as CompilationMessage['ErrorLevel'],
            });
        }
        // Recurse into nested messages
        const nested = msg.Messages || msg.messages;
        if (Array.isArray(nested)) {
            result.push(...flattenMessages(nested));
        }
    }
    return result;
}

/** @internal Exported for testing */
export function mapState(state: string): 'Error' | 'Warning' | 'Info' {
    if (!state) { return 'Info'; }
    const s = state.toLowerCase();
    if (s === 'error') { return 'Error'; }
    if (s === 'warning') { return 'Warning'; }
    return 'Info';
}

/** Get block details (interface, networks with parts) for LAD/FBD viewing; pin names keep the letter case of TIA Portal */
export async function getBlockDetails(deviceName: string, blockName: string): Promise<any> {
    const res = await client.get<any>(
        `/api/devices/${enc(deviceName)}/blocks/${enc(blockName)}/content`,
        { namesUnder: 'Parameters' },
    );
    return res.Data;
}

/** Get cross-references for a block */
export async function getCrossReferences(deviceName: string, blockName: string): Promise<CrossReferenceResult> {
    const res = await client.get<CrossReferenceResult>(
        `/api/devices/${enc(deviceName)}/blocks/${enc(blockName)}/cross-references`
    );
    return res.Data;
}

function enc(s: string): string {
    return encodeURIComponent(s);
}
