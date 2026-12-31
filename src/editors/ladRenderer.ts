/**
 * LAD (Ladder Diagram) SVG renderer.
 * Translates block details (networks with parts) into an SVG visualization.
 * Port of the WPF LadderNetworkControl rendering engine to SVG.
 */

// ─── Constants ──────────────────────────────────────────────────────
/** Smallest column width and row height; a column or a row grows with the names and the pins it holds. */
const CELL_W = 180;
const ROW_H = 165;
/** Distance between the left edge of a column and the centre of its symbols, when no name needs more. */
const SYMBOL_X = 75;
/** Free space kept around names, so that none touches a wire or its neighbour. */
const GAP = 8;
/** Room for one character, in em. Consolas needs 0.55; the monospace fonts used where it is missing need up to 0.62. */
const CHAR_EM = 0.62;
const WIRE_Y = 60;
const WIRE_THICKNESS = 1.5;
const RAIL_WIDTH = 2;
const RAIL_PADDING = 15;
const JUNCTION_R = 2.5;

// Colors (dark theme, matching WPF)
const C_WIRE = '#C8C8C8';
const C_SYMBOL = '#D4D4D4';
const C_ADDRESS = '#808080';
const C_SIGNAL = '#9CDCFE';
const C_ERROR = '#EF4444';
const C_COIL = '#EAB308';
const C_SET = '#22C55E';
const C_RESET = '#EF4444';
const C_BOX_BLUE = '#569CD6';
const C_BOX_PURPLE = '#A855F7';
const C_BOX_GREEN = '#22C55E';
const C_BOX_TEAL = '#4EC9B0';
const C_BG = '#1E1E1E';
const C_BORDER = '#3E3E42';
const C_HEADER_BG = '#252526';
const C_TITLE = '#CCCCCC';
const C_NETWORK_NUM = '#808080';

const IMPLICIT_GATES = new Set(['O', 'A']);
/** Names TIA Portal gives to instructions that this module draws under another one. */
const TIA_NAMES: Record<string, string> = { Sr: 'SR', Rs: 'RS' };

/**
 * Reads the type of a contact or of a coil, null for any other instruction. TIA Portal builds these names from the symbol
 * and a mark, "PContact" or "SCoil"; T-IA Connect also writes "ContactNC". A mark this module does not know is still
 * given back, so that it can be written in the symbol.
 */
function symbolOf(type: string): { kind: 'Contact' | 'Coil'; mark: string } | null {
    const match = /^([A-Za-z]*?)(Contact|Coil)(NC|P|N)?$/.exec(type);
    return match && { kind: match[2] as 'Contact' | 'Coil', mark: match[1] || match[3] || '' };
}

/** Tells whether this type is a coil, which ends its row. */
function isCoil(type: string): boolean {
    return symbolOf(type)?.kind === 'Coil';
}

/**
 * Instructions that TIA Portal draws without EN nor ENO: the wire of the network ends on their first input and leaves by
 * their first output. R_TRIG and F_TRIG are not among them: the network enables the box by EN, and CLK carries the signal
 * to watch. A first pin that bears an operand is not fed by the wire: it keeps its own row, see {@link layoutBox}.
 */
const WITHOUT_EN = new Set(['TON', 'TOF', 'TP', 'TONR', 'CTU', 'CTD', 'CTUD', 'SR', 'RS']);

/**
 * Tells whether this type is drawn as a box, not as a contact, a coil or an implicit gate. An instruction this module does
 * not know is a box too: an instruction missing from the drawing would show a wrong program.
 */
function isBoxType(type: string): boolean {
    return type !== '' && !symbolOf(type) && !IMPLICIT_GATES.has(type);
}

// ─── Pin Configuration ───────────────────────────────────────────────
interface PinConfig {
    in: string[];
    out: string[];
    label?: string;
    color?: string;
}

const PIN_CONFIG: Record<string, PinConfig> = {
    // Timers IEC
    'TON':  { in: ['IN', 'PT'],                     out: ['Q', 'ET'],           color: C_BOX_GREEN },
    'TOF':  { in: ['IN', 'PT'],                     out: ['Q', 'ET'],           color: C_BOX_GREEN },
    'TP':   { in: ['IN', 'PT'],                     out: ['Q', 'ET'],           color: C_BOX_GREEN },
    'TONR': { in: ['IN', 'R', 'PT'],                out: ['Q', 'ET'],           color: C_BOX_GREEN },
    // Counters IEC
    'CTU':  { in: ['CU', 'R', 'PV'],               out: ['Q', 'CV'],           color: C_BOX_GREEN },
    'CTD':  { in: ['CD', 'LD', 'PV'],              out: ['Q', 'CV'],           color: C_BOX_GREEN },
    'CTUD': { in: ['CU', 'CD', 'R', 'LD', 'PV'],  out: ['QU', 'QD', 'CV'],   color: C_BOX_GREEN },
    // Edge detection
    'R_TRIG': { in: ['CLK'],  out: ['Q'], color: C_BOX_GREEN },
    'F_TRIG': { in: ['CLK'],  out: ['Q'], color: C_BOX_GREEN },
    // Flip-flops
    'SR': { in: ['S', 'R1'],  out: ['Q'], color: C_BOX_GREEN },
    'RS': { in: ['R', 'S1'],  out: ['Q'], color: C_BOX_GREEN },
    // Move / conversion
    'Move':     { in: ['IN'],           out: ['OUT1'],  color: C_BOX_BLUE },
    'Convert':  { in: ['IN'],           out: ['OUT'],   color: C_BOX_BLUE },
    'RoundInt': { in: ['IN'],           out: ['OUT'],   color: C_BOX_BLUE },
    'Trunc':    { in: ['IN'],           out: ['OUT'],   color: C_BOX_BLUE },
    'Scale':    { in: ['VALUE'],        out: ['OUT'],   color: C_BOX_BLUE },
    'Norm':     { in: ['VALUE'],        out: ['OUT'],   color: C_BOX_BLUE },
    // Arithmetic
    'Add':  { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Sub':  { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Mul':  { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Div':  { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Mod':  { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    // Comparison (no data output: the wire itself goes on when it is true)
    'CmpEq': { in: ['IN1', 'IN2'], out: [], label: '==', color: C_BOX_PURPLE },
    'CmpNe': { in: ['IN1', 'IN2'], out: [], label: '<>', color: C_BOX_PURPLE },
    'CmpGt': { in: ['IN1', 'IN2'], out: [], label: '>',  color: C_BOX_PURPLE },
    'CmpGe': { in: ['IN1', 'IN2'], out: [], label: '>=', color: C_BOX_PURPLE },
    'CmpLt': { in: ['IN1', 'IN2'], out: [], label: '<',  color: C_BOX_PURPLE },
    'CmpLe': { in: ['IN1', 'IN2'], out: [], label: '<=', color: C_BOX_PURPLE },
    'Eq': { in: ['IN1', 'IN2'], out: [], label: '==', color: C_BOX_PURPLE },
    'Ne': { in: ['IN1', 'IN2'], out: [], label: '<>', color: C_BOX_PURPLE },
    'Gt': { in: ['IN1', 'IN2'], out: [], label: '>',  color: C_BOX_PURPLE },
    'Ge': { in: ['IN1', 'IN2'], out: [], label: '>=', color: C_BOX_PURPLE },
    'Lt': { in: ['IN1', 'IN2'], out: [], label: '<',  color: C_BOX_PURPLE },
    'Le': { in: ['IN1', 'IN2'], out: [], label: '<=', color: C_BOX_PURPLE },
    // Bitwise
    'And': { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Or':  { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Xor': { in: ['IN1', 'IN2'], out: ['OUT'], color: C_BOX_BLUE },
    'Not': { in: ['IN'],         out: ['OUT'], color: C_BOX_BLUE },
    // Shift/rotate
    'Shl': { in: ['IN', 'N'], out: ['OUT'], color: C_BOX_BLUE },
    'Shr': { in: ['IN', 'N'], out: ['OUT'], color: C_BOX_BLUE },
    'Rol': { in: ['IN', 'N'], out: ['OUT'], color: C_BOX_BLUE },
    'Ror': { in: ['IN', 'N'], out: ['OUT'], color: C_BOX_BLUE },
    // Math functions
    'Sqrt': { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Abs':  { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Ln':   { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Log':  { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Exp':  { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Sin':  { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Cos':  { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    'Tan':  { in: ['IN'], out: ['OUT'], color: C_BOX_BLUE },
    // String
    'Concat': { in: ['IN1', 'IN2'],    out: ['OUT'], color: C_BOX_TEAL },
    'Left':   { in: ['IN', 'L'],       out: ['OUT'], color: C_BOX_TEAL },
    'Right':  { in: ['IN', 'L'],       out: ['OUT'], color: C_BOX_TEAL },
    'Mid':    { in: ['IN', 'L', 'P'],  out: ['OUT'], color: C_BOX_TEAL },
    'Len':    { in: ['IN'],            out: ['OUT'], color: C_BOX_TEAL },
};

/** Smallest width of an instruction box. */
const FB_BLOCK_W = 112;
const FB_PIN_H = 22;
const FB_HEADER_H = 20;
/** Length of the wire between a data pin and its operand. */
const FB_STUB = 14;
/** Font sizes of an instruction box. */
const FB_LABEL_PX = 11;
const FB_TEXT_PX = 10;

interface LadPart {
    UId: string;
    Type: string;
    Signal?: string;
    Negated?: boolean;
    IsGlobal?: boolean;
    BlockName?: string;
    /** Instance DB, or static member, of a block call, a timer or a counter. */
    Instance?: string;
    Address?: string;
    Parameters?: Record<string, string>;
    /** Wired inputs, "en" included; absent from an older T-IA Connect. */
    Inputs?: { Pin?: string; Operand?: string; FromUId?: string; Powerrail?: boolean }[];
    Row: number;
    Col: number;
}

interface LadNetwork {
    Number: number;
    Title?: string;
    Comment?: string;
    Language?: string;
    Parts?: any[];
}

// ─── Public API ─────────────────────────────────────────────────────

export function renderBlockToHtml(blockDetails: any): string {
    const name = blockDetails.Name || 'Block';
    const blockType = blockDetails.BlockType || '';
    const language = blockDetails.ProgrammingLanguage || '';
    const networks: LadNetwork[] = blockDetails.Networks || [];
    const iface = blockDetails.Interface || [];

    let svgContent = '';
    for (const net of networks) {
        svgContent += renderNetwork(net);
    }

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
    body {
        background: ${C_BG};
        color: ${C_SYMBOL};
        font-family: 'Segoe UI', Consolas, monospace;
        margin: 0;
        padding: 16px;
    }
    .block-header {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 16px;
        padding: 10px 14px;
        background: ${C_HEADER_BG};
        border: 1px solid ${C_BORDER};
        border-radius: 4px;
    }
    .block-name {
        font-size: 16px;
        font-weight: bold;
        color: ${C_SIGNAL};
    }
    .block-badge {
        padding: 2px 8px;
        border-radius: 3px;
        font-size: 11px;
        font-weight: bold;
        color: white;
    }
    .badge-ob { background: #D97706; }
    .badge-fb { background: #2563EB; }
    .badge-fc { background: #7C3AED; }
    .badge-db { background: #059669; }
    .badge-lang { background: #4B5563; }
    .interface-section {
        margin-bottom: 16px;
        padding: 10px 14px;
        background: ${C_HEADER_BG};
        border: 1px solid ${C_BORDER};
        border-radius: 4px;
    }
    .interface-title {
        font-size: 12px;
        font-weight: bold;
        color: ${C_ADDRESS};
        margin-bottom: 6px;
        text-transform: uppercase;
    }
    .interface-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12px;
    }
    .interface-table th {
        text-align: left;
        color: ${C_ADDRESS};
        padding: 3px 8px;
        border-bottom: 1px solid ${C_BORDER};
    }
    .interface-table td {
        padding: 3px 8px;
        border-bottom: 1px solid #2A2A2E;
    }
    .interface-table .var-name { color: ${C_SIGNAL}; }
    .interface-table .var-type { color: ${C_BOX_TEAL}; }
    .interface-table .var-section { color: ${C_ADDRESS}; }
    .network-container {
        margin-bottom: 12px;
        border: 1px solid ${C_BORDER};
        border-radius: 4px;
        overflow: hidden;
    }
    .network-header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 12px;
        background: ${C_HEADER_BG};
        border-bottom: 1px solid ${C_BORDER};
        cursor: default;
    }
    .network-number {
        color: ${C_NETWORK_NUM};
        font-size: 12px;
        font-weight: bold;
    }
    .network-title {
        color: ${C_TITLE};
        font-size: 12px;
    }
    .network-body {
        padding: 8px;
        overflow-x: auto;
    }
    .network-empty {
        color: ${C_ADDRESS};
        font-style: italic;
        padding: 12px;
        font-size: 12px;
    }
</style>
</head>
<body>
    <div class="block-header">
        <span class="block-badge badge-${blockType.toLowerCase()}">${blockType}</span>
        <span class="block-name">${escHtml(name)}</span>
        <span class="block-badge badge-lang">${language}</span>
    </div>
    ${renderInterface(iface)}
    ${svgContent}
</body>
</html>`;
}

// ─── Interface Table ────────────────────────────────────────────────

function renderInterface(iface: any[]): string {
    if (!iface || iface.length === 0) return '';

    const sections = ['Input', 'Output', 'InOut', 'Static', 'Temp'];
    const grouped: Record<string, any[]> = {};
    for (const m of iface) {
        const s = m.Section || 'Unknown';
        if (!grouped[s]) grouped[s] = [];
        grouped[s].push(m);
    }

    let rows = '';
    for (const section of sections) {
        const members = grouped[section];
        if (!members || members.length === 0) continue;
        for (const m of members) {
            rows += `<tr>
                <td class="var-section">${section}</td>
                <td class="var-name">${escHtml(m.Name)}</td>
                <td class="var-type">${escHtml(m.DataType)}</td>
            </tr>`;
        }
    }

    if (!rows) return '';

    return `<div class="interface-section">
        <div class="interface-title">Interface</div>
        <table class="interface-table">
            <tr><th>Section</th><th>Name</th><th>Type</th></tr>
            ${rows}
        </table>
    </div>`;
}

// ─── Network Rendering ──────────────────────────────────────────────

/**
 * Draws one network. Columns and rows are first sized from the names and pins they hold, so that no name is cut and
 * none crosses a wire; a wide network scrolls. A network without anything to draw says that it is empty.
 */
function renderNetwork(net: LadNetwork): string {
    const rawParts = (net.Parts || []).map(p => ({ ...p, Type: TIA_NAMES[p.Type] ?? p.Type }));
    if (rawParts.length === 0) {
        return `<div class="network-container">
            <div class="network-header">
                <span class="network-number">Network ${net.Number}:</span>
                <span class="network-title">${escHtml(net.Title || '')}</span>
            </div>
            <div class="network-empty">Empty network</div>
        </div>`;
    }

    // Prepare parts with Row/Col
    const parts: LadPart[] = rawParts.map(p => ({
        ...p,
        Row: 0,
        Col: 0,
    }));

    // Assign topology
    assignTopology(parts);

    // Filter out implicit gates (O, A) for rendering
    const visible = parts.filter(p => !IMPLICIT_GATES.has(p.Type || ''));
    if (visible.length === 0) {
        return `<div class="network-container">
            <div class="network-header">
                <span class="network-number">Network ${net.Number}:</span>
                <span class="network-title">${escHtml(net.Title || '')}</span>
            </div>
            <div class="network-empty">Empty network</div>
        </div>`;
    }

    const maxRow = Math.max(...visible.map(p => p.Row));
    const maxCol = Math.max(...visible.map(p => p.Col));

    // Left edge of each column and top of each row. Implicit gates have a column too, where branches rejoin.
    const colX = [0];
    const centreX: number[] = [];
    for (let col = 0; col <= Math.max(...parts.map(p => p.Col)); col++) {
        const extents = visible.filter(p => p.Col === col).map(partExtent);
        const left = Math.max(SYMBOL_X, ...extents.map(e => e.left + GAP));
        centreX.push(colX[col] + left);
        colX.push(colX[col] + left + Math.max(CELL_W - SYMBOL_X, ...extents.map(e => e.right + GAP)));
    }
    const rowY = [0];
    for (let row = 0; row <= maxRow; row++) {
        const bottoms = visible.filter(p => p.Row === row).map(p => partExtent(p).bottom);
        rowY.push(rowY[row] + Math.max(ROW_H, ...bottoms.map(b => WIRE_Y + b + 2 * GAP)));
    }

    const rightRailX = colX[maxCol + 1] + CELL_W;
    const totalW = rightRailX + RAIL_WIDTH + 10;
    const totalH = rowY[maxRow + 1];

    let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`;

    // Left rail
    const railTop = WIRE_Y - RAIL_PADDING;
    const railBot = rowY[maxRow] + WIRE_Y + RAIL_PADDING;
    svg += vLine(0, railTop, railBot, C_WIRE, RAIL_WIDTH);

    // Right rail (only where there are outputs)
    const outputRows = [...new Set(visible.filter(p => isCoil(p.Type || '')).map(p => p.Row))].sort();
    if (outputRows.length > 0) {
        const rTop = rowY[outputRows[0]] + WIRE_Y - RAIL_PADDING;
        const rBot = rowY[outputRows[outputRows.length - 1]] + WIRE_Y + RAIL_PADDING;
        svg += vLine(rightRailX, rTop, rBot, C_WIRE, RAIL_WIDTH);
    }

    // Find OR/AND merge columns: implicit gates define where branches converge
    const mergeGates = parts.filter(p => IMPLICIT_GATES.has(p.Type || ''));
    // Branch rows = rows that are NOT row 0 (row 0 is the main trunk)
    const branchRows = [...new Set(visible.map(p => p.Row))].filter(r => r > 0).sort((a, b) => a - b);
    // Merge column = column of the first implicit gate (where branches rejoin)
    const mergeCol = mergeGates.length > 0 ? mergeGates[0].Col : -1;

    // Horizontal wires per row
    const rowGroups = groupBy(visible, p => p.Row);
    for (const [row, rowParts] of rowGroups) {
        const minC = Math.min(...rowParts.map(p => p.Col));
        const hasOutput = rowParts.some(p => isCoil(p.Type || ''));
        let wireEnd: number;
        if (hasOutput) {
            wireEnd = rightRailX;
        } else if (row > 0 && mergeCol > 0) {
            // Branch rows extend to the merge column
            wireEnd = colX[mergeCol];
        } else {
            wireEnd = colX[Math.max(...rowParts.map(p => p.Col)) + 1];
        }
        const y = rowY[row] + WIRE_Y;
        svg += hLine(colX[minC], wireEnd, y, C_WIRE, WIRE_THICKNESS);
    }

    // Vertical connectors at branch points (visible parts)
    const colGroups = groupBy(visible, p => p.Col);
    for (const [col, colParts] of colGroups) {
        const rows = [...new Set(colParts.map(p => p.Row))].sort((a, b) => a - b);
        if (rows.length <= 1) continue;
        const x = colX[col];
        const y1 = rowY[rows[0]] + WIRE_Y;
        const y2 = rowY[rows[rows.length - 1]] + WIRE_Y;
        svg += vLine(x, y1, y2, C_WIRE, WIRE_THICKNESS);
        for (const r of rows) {
            svg += junctionDot(x, rowY[r] + WIRE_Y);
        }
    }

    // Merge vertical connector where branches rejoin (at OR/AND gate column)
    if (mergeCol > 0 && branchRows.length > 0) {
        const mergeX = colX[mergeCol];
        const y1 = WIRE_Y;
        const y2 = rowY[branchRows[branchRows.length - 1]] + WIRE_Y;
        svg += vLine(mergeX, y1, y2, C_WIRE, WIRE_THICKNESS);
        svg += junctionDot(mergeX, y1);
        for (const r of branchRows) {
            svg += junctionDot(mergeX, rowY[r] + WIRE_Y);
        }
    }

    // Parts
    for (const part of visible) {
        svg += renderPart(part, centreX[part.Col], rowY[part.Row]);
    }

    svg += '</svg>';

    return `<div class="network-container">
        <div class="network-header">
            <span class="network-number">Network ${net.Number}:</span>
            <span class="network-title">${escHtml(net.Title || '')}</span>
        </div>
        <div class="network-body">${svg}</div>
    </div>`;
}

// ─── Topology Assignment ────────────────────────────────────────────

function assignTopology(parts: LadPart[]): void {
    // Try to detect parallel structures
    const orIdx = parts.findIndex(p => p.Type === 'O');
    if (orIdx > 1) {
        // OR gate: inputs go to separate rows, rest on row 0
        for (let i = 0; i < orIdx; i++) {
            parts[i].Row = i;
            parts[i].Col = 0;
        }
        let col = 1;
        for (let i = orIdx; i < parts.length; i++) {
            parts[i].Row = 0;
            parts[i].Col = col++;
        }
        return;
    }

    // Check for multiple outputs
    const outputs = parts.filter(p => isCoil(p.Type || ''));
    if (outputs.length > 1) {
        const firstCoilIdx = parts.indexOf(outputs[0]);
        const allCoilsAtEnd = parts.slice(firstCoilIdx).every(p => isCoil(p.Type || ''));

        if (allCoilsAtEnd) {
            // Parallel outputs
            for (let i = 0; i < firstCoilIdx; i++) {
                parts[i].Row = 0;
                parts[i].Col = i;
            }
            for (let i = 0; i < outputs.length; i++) {
                outputs[i].Row = i;
                outputs[i].Col = firstCoilIdx;
            }
            return;
        }
    }

    // Simple flat layout
    let col = 0;
    for (const p of parts) {
        p.Row = 0;
        p.Col = col++;
    }
}

// ─── Part Rendering ─────────────────────────────────────────────────

/** Width given to a text, never less than what it takes. */
function textWidth(text: string, px: number): number {
    return text.length * px * CHAR_EM;
}

/** One data pin of a box, with the operand it is wired to; empty when another instruction feeds it or nothing does. */
interface BoxPin {
    name: string;
    operand: string;
}

/** Everything written in and around an instruction box, with the width of the box itself. */
interface BoxLayout {
    label: string;
    instance: string;
    color: string;
    inputs: BoxPin[];
    outputs: BoxPin[];
    /** Names written where the wire of the network enters and leaves the box; empty for a comparison, which has none. */
    wireIn: string;
    wireOut: string;
    width: number;
}

/** Operand wired to an input pin, by its name without letter case; empty when the pin is absent or fed by something else. */
function wiredOperand(part: LadPart, name: string): string {
    return part.Inputs?.find(i => i.Pin?.toUpperCase() === name.toUpperCase())?.Operand ?? '';
}

/**
 * Lists the pins of an instruction box and sizes it. The pins of a known instruction come first and always show, even
 * open. T-IA Connect gives every operand in `Parameters` and names the wired inputs in `Inputs`: any other parameter is
 * an output. The memory bit of an edge is in `Inputs` only. Without `Inputs`, from an older version, the side is unknown and they all go to the left. Pin names are
 * compared without letter case, because TIA Portal writes "in1" where the instruction shows IN1. EN and ENO take the
 * wire of the network, except on the instructions that have none, whose own first pins take it. A first pin
 * that bears an operand keeps its own row instead, and nothing is written on the wire at that side. An unknown instruction
 * shows the pins it was sent with: without EN among them, the one another instruction or the rail feeds takes the wire.
 */
function layoutBox(part: LadPart): BoxLayout {
    const isCall = part.Type === 'Call';
    // A called block may bear the name of an instruction, so only the type is looked up.
    const cfg = isCall ? undefined : PIN_CONFIG[part.Type];
    const label = isCall ? part.BlockName || 'CALL' : cfg?.label ?? part.Type;
    const operands = new Map(Object.entries(part.Parameters ?? {}).map(([pin, operand]) => [pin.toUpperCase(), String(operand)]));
    const pin = (name: string): BoxPin => ({ name, operand: operands.get(name.toUpperCase()) ?? wiredOperand(part, name) });

    const inputs = (cfg?.in ?? []).map(pin);
    const outputs = (cfg?.out ?? []).map(pin);
    // EN and ENO have their own row. "operand" is the variable of a flip-flop, already written above the box from Signal.
    const placed = new Set(['EN', 'ENO', 'OPERAND', ...[...inputs, ...outputs].map(p => p.name.toUpperCase())]);
    const add = (side: BoxPin[], names: string[]) => {
        for (const name of names) {
            if (placed.has(name.toUpperCase())) { continue; }
            placed.add(name.toUpperCase());
            side.push(pin(name));
        }
    };
    add(inputs, (part.Inputs ?? []).map(i => i.Pin ?? '').filter(name => name !== ''));
    add(part.Inputs ? outputs : inputs, Object.keys(part.Parameters ?? {}));

    let [wireIn, wireOut] = !isCall && cfg?.out.length === 0 ? ['', ''] : ['EN', 'ENO'];
    if (!isCall && WITHOUT_EN.has(part.Type)) {
        // A first pin that bears an operand is not fed by the wire: it keeps its own row, or its operand would be lost.
        wireIn = inputs[0].operand ? '' : inputs.shift()!.name;
        wireOut = outputs[0].operand ? '' : outputs.shift()!.name;
    } else if (!isCall && !cfg && !part.Inputs?.some(i => i.Pin?.toUpperCase() === 'EN')) {
        const fed = inputs.findIndex(p => part.Inputs?.some(i => i.Pin === p.name && (i.FromUId || i.Powerrail)));
        wireIn = fed < 0 ? '' : inputs.splice(fed, 1)[0].name;
        wireOut = '';
    }

    // T-IA Connect repeats the type in Signal for an instruction that has no instance.
    const named = part.Instance || part.Signal || '';
    const instance = [label, part.Type].some(name => name.toLowerCase() === named.toLowerCase()) ? '' : named;
    const widest = (pins: BoxPin[]) => Math.max(0, ...pins.map(p => textWidth(p.name, FB_TEXT_PX)));
    return {
        label, instance, inputs, outputs, wireIn, wireOut,
        color: isCall ? C_BOX_TEAL : cfg?.color ?? C_ADDRESS,
        width: Math.max(FB_BLOCK_W, textWidth(label, FB_LABEL_PX) + 2 * GAP, widest(inputs) + widest(outputs) + 4 * GAP),
    };
}

/** Room a part takes on each side of its centre, and below its wire, names included. */
function partExtent(part: LadPart): { left: number; right: number; bottom: number } {
    if (!isBoxType(part.Type || '')) {
        const half = Math.max(textWidth(part.Signal || '', 11), textWidth(part.Address || '', 9), textWidth(wiredOperand(part, 'bit'), 11)) / 2;
        return { left: half, right: half, bottom: 0 };
    }
    const box = layoutBox(part);
    const side = (pins: BoxPin[]) => box.width / 2 + FB_STUB + Math.max(0, ...pins.map(p => p.operand ? GAP / 2 + textWidth(p.operand, FB_TEXT_PX) : 0));
    const half = textWidth(box.instance, FB_TEXT_PX) / 2;
    return {
        left: Math.max(side(box.inputs), half),
        right: Math.max(side(box.outputs), half),
        bottom: FB_PIN_H / 2 + Math.max(box.inputs.length, box.outputs.length) * FB_PIN_H + GAP / 2,
    };
}

/**
 * Draws one instruction: a contact, a coil, or a box for everything else. An implicit gate draws nothing, its branches do.
 * @param cx centre of its column
 * @param y top of its row
 */
function renderPart(part: LadPart, cx: number, y: number): string {
    const type = part.Type || '';
    const signal = part.Signal || '';
    const isBox = isBoxType(type);
    const symY = y + WIRE_Y;

    let svg = '';

    if (!isBox) {
        // Signal name above contacts/coils
        const signalY = y + 14;
        if (signal && signal !== 'OR' && signal !== 'AND') {
            svg += `<text x="${cx}" y="${signalY}" text-anchor="middle" fill="${C_SIGNAL}" font-size="11" font-family="Consolas, monospace">${escHtml(signal)}</text>`;
        } else if (!signal) {
            svg += `<text x="${cx}" y="${signalY}" text-anchor="middle" fill="${C_ERROR}" font-size="11" font-family="Consolas, monospace">???</text>`;
        }
        if (part.Address) {
            svg += `<text x="${cx}" y="${signalY + 13}" text-anchor="middle" fill="${C_ADDRESS}" font-size="9" font-family="Consolas, monospace">${escHtml(part.Address)}</text>`;
        }
    }

    const symbol = symbolOf(type);
    const bit = symbol ? wiredOperand(part, 'bit') : '';
    if (bit) {
        // TIA Portal writes the memory bit of an edge under its contact or its coil.
        svg += `<text x="${cx}" y="${symY + 25}" text-anchor="middle" fill="${C_SIGNAL}" font-size="11" font-family="Consolas, monospace">${escHtml(bit)}</text>`;
    }
    if (symbol?.kind === 'Contact') {
        const closed = part.Negated || symbol.mark === 'NC' || symbol.mark === 'Not';
        svg += closed ? drawContactNC(cx, symY, C_SYMBOL) : symbol.mark ? drawContactLabel(cx, symY, symbol.mark, C_SYMBOL) : drawContactNO(cx, symY, C_SYMBOL);
    } else if (symbol) {
        const color = symbol.mark === 'S' ? C_SET : symbol.mark === 'R' ? C_RESET : C_COIL;
        // TIA Portal writes a slash in a coil that stores the inverse of its input.
        svg += drawCoil(cx, symY, color, part.Negated || symbol.mark === 'Not' ? '/' : symbol.mark || null);
    } else if (isBox) {
        svg += drawFunctionBlock(cx, symY, part);
    }

    return svg;
}

// ─── Symbol Primitives ──────────────────────────────────────────────

function drawContactNO(cx: number, cy: number, color: string): string {
    const bh = 18, hw = 11;
    const y0 = cy - bh / 2;
    let s = '';
    // Background rect to hide wire
    s += `<rect x="${cx - hw}" y="${y0}" width="${hw * 2}" height="${bh}" fill="${C_BG}"/>`;
    // Two vertical bars
    s += `<line x1="${cx - hw}" y1="${y0}" x2="${cx - hw}" y2="${y0 + bh}" stroke="${color}" stroke-width="2" stroke-linecap="round"/>`;
    s += `<line x1="${cx + hw}" y1="${y0}" x2="${cx + hw}" y2="${y0 + bh}" stroke="${color}" stroke-width="2" stroke-linecap="round"/>`;
    return s;
}

function drawContactNC(cx: number, cy: number, color: string): string {
    const bh = 18;
    const y0 = cy - bh / 2;
    let s = drawContactNO(cx, cy, color);
    // Diagonal slash
    s += `<line x1="${cx + 6}" y1="${y0 + 1}" x2="${cx - 6}" y2="${y0 + bh - 1}" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`;
    return s;
}

function drawContactLabel(cx: number, cy: number, label: string, color: string): string {
    let s = drawContactNO(cx, cy, color);
    s += `<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="${color}" font-size="10" font-weight="bold" font-family="Consolas, monospace">${label}</text>`;
    return s;
}

function drawCoil(cx: number, cy: number, color: string, label: string | null): string {
    const r = 9;
    let s = '';
    // Background rect
    s += `<rect x="${cx - 14}" y="${cy - r}" width="28" height="${r * 2}" fill="${C_BG}"/>`;
    // Left arc (
    s += `<path d="M ${cx - 4},${cy - r} A 6,${r} 0 0 0 ${cx - 4},${cy + r}" fill="none" stroke="${color}" stroke-width="1.8"/>`;
    // Right arc )
    s += `<path d="M ${cx + 4},${cy - r} A 6,${r} 0 0 1 ${cx + 4},${cy + r}" fill="none" stroke="${color}" stroke-width="1.8"/>`;
    if (label) {
        s += `<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="${color}" font-size="10" font-weight="bold" font-family="Consolas, monospace">${label}</text>`;
    }
    return s;
}

/**
 * Draws an instruction or a called block as TIA Portal does: instance above the box, pin names inside it, operands
 * outside at the end of their wire. The pin fed by the network, EN or the one that stands for it, sits on its wire.
 * @param cx centre of the box
 * @param wireY height of the wire of the network
 */
function drawFunctionBlock(cx: number, wireY: number, part: LadPart): string {
    const { label, instance, color, inputs, outputs, wireIn, wireOut, width } = layoutBox(part);
    const left = cx - width / 2;
    const right = cx + width / 2;
    const top = wireY - FB_HEADER_H - FB_PIN_H / 2;
    const headerBottom = top + FB_HEADER_H;
    const height = wireY + partExtent(part).bottom - top;
    const text = (x: number, y: number, anchor: string, fill: string, content: string, extra = `font-size="${FB_TEXT_PX}"`) =>
        `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${fill}" ${extra} font-family="Consolas, monospace">${escHtml(content)}</text>`;

    let s = `<rect x="${left}" y="${top}" width="${width}" height="${height}" fill="${C_BG}" stroke="${color}" stroke-width="1.5" rx="3"/>`;
    s += `<rect x="${left}" y="${top}" width="${width}" height="${FB_HEADER_H}" fill="${color}" fill-opacity="0.12" rx="3"/>`;
    s += `<line x1="${left}" y1="${headerBottom}" x2="${right}" y2="${headerBottom}" stroke="${color}" stroke-width="0.7" opacity="0.4"/>`;
    if (instance) { s += text(cx, top - GAP + 2, 'middle', C_SIGNAL, instance); }
    s += text(cx, top + 14, 'middle', color, label, `font-size="${FB_LABEL_PX}" font-weight="bold"`);
    s += text(left + GAP, wireY + 3, 'start', C_ADDRESS, wireIn);
    s += text(right - GAP, wireY + 3, 'end', C_ADDRESS, wireOut);

    // Each pin has its name inside, then a wire, then its operand; an output mirrors an input.
    const drawPins = (pins: BoxPin[], edge: number, outward: 1 | -1) => pins.forEach((pin, i) => {
        const y = wireY + (i + 1) * FB_PIN_H;
        const end = edge + outward * FB_STUB;
        s += hLine(Math.min(edge, end), Math.max(edge, end), y, C_WIRE, 1);
        s += text(edge - outward * GAP, y + 3, outward < 0 ? 'start' : 'end', C_ADDRESS, pin.name);
        if (pin.operand) { s += text(end + outward * GAP / 2, y + 3, outward < 0 ? 'end' : 'start', C_SIGNAL, pin.operand); }
    });
    drawPins(inputs, left, -1);
    drawPins(outputs, right, 1);
    return s;
}

// ─── Drawing Helpers ────────────────────────────────────────────────

function hLine(x1: number, x2: number, y: number, color: string, width: number): string {
    return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="${width}"/>`;
}

function vLine(x: number, y1: number, y2: number, color: string, width: number): string {
    return `<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" stroke="${color}" stroke-width="${width}"/>`;
}

function junctionDot(x: number, y: number): string {
    return `<circle cx="${x}" cy="${y}" r="${JUNCTION_R}" fill="${C_WIRE}"/>`;
}

// ─── Utilities ──────────────────────────────────────────────────────

function escHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function groupBy<T>(arr: T[], keyFn: (item: T) => number): Map<number, T[]> {
    const map = new Map<number, T[]>();
    for (const item of arr) {
        const key = keyFn(item);
        if (!map.has(key)) map.set(key, []);
        map.get(key)!.push(item);
    }
    return map;
}
