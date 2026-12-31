import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { toPascalCaseKeys } from '../../src/api/client';
import { renderBlockToHtml } from '../../src/editors/ladRenderer';

interface Box { x1: number; y1: number; x2: number; y2: number }
interface Text extends Box { text: string }

/** Answer of T-IA Connect 3.0.314 for the block Main of the project Conveyor_Cell, read on a test VM with TIA Portal V21. */
const main = () => (toPascalCaseKeys(JSON.parse(readFileSync(
    join(__dirname, '../fixtures/main-lad-block-content.json'), 'utf8')), 'Parameters') as any).Data;

/** Draws one network made of these parts. */
const draw = (...Parts: any[]) => renderBlockToHtml({ Name: 'B', BlockType: 'FC', ProgrammingLanguage: 'LAD', Networks: [{ Number: 1, Parts }] });

const attributes = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]));

/** Texts of a drawing with the room they take in Consolas, whose characters are 0.55 em wide. */
function texts(html: string): Text[] {
    return [...html.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)].map(([, tag, text]) => {
        const a = attributes(tag);
        const size = Number(a['font-size']);
        const width = text.length * size * 0.55;
        const x1 = Number(a.x) - (a['text-anchor'] === 'middle' ? width / 2 : a['text-anchor'] === 'end' ? width : 0);
        return { text, x1, x2: x1 + width, y1: Number(a.y) - size * 0.7, y2: Number(a.y) };
    });
}

/** Strokes that stay visible: lines cut where a box drawn later covers them, and the borders of the boxes. */
function strokes(html: string): Box[] {
    const found: Box[] = [];
    for (const [, kind, tag] of html.matchAll(/<(line|rect) ([^>]*)\/>/g)) {
        const a = attributes(tag);
        if (kind === 'line') {
            const [x1, x2] = [Number(a.x1), Number(a.x2)].sort((p, q) => p - q);
            const [y1, y2] = [Number(a.y1), Number(a.y2)].sort((p, q) => p - q);
            found.push({ x1, x2, y1, y2 });
            continue;
        }
        if (a['fill-opacity']) { continue; }
        const r = { x1: Number(a.x), y1: Number(a.y), x2: Number(a.x) + Number(a.width), y2: Number(a.y) + Number(a.height) };
        for (const line of found.splice(0)) {
            const crossed = line.y1 === line.y2 && line.y1 > r.y1 && line.y1 < r.y2 && line.x1 < r.x2 && line.x2 > r.x1;
            if (!crossed) { found.push(line); continue; }
            if (line.x1 < r.x1) { found.push({ ...line, x2: r.x1 }); }
            if (line.x2 > r.x2) { found.push({ ...line, x1: r.x2 }); }
        }
        if (a.stroke) {
            found.push({ ...r, y2: r.y1 }, { ...r, y1: r.y2 }, { ...r, x2: r.x1 }, { ...r, x1: r.x2 });
        }
    }
    return found;
}

const touch = (a: Box, b: Box) => a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1;

/** Every text that touches a stroke, another text or the edge of the drawing. */
function collisions(html: string): string[] {
    const all = texts(html);
    const size = attributes(/<svg ([^>]*)>/.exec(html)![1]);
    const lines = strokes(html);
    return all.flatMap((t, i) => [
        ...lines.filter(line => touch(t, line)).map(() => `${t.text} on a stroke`),
        ...all.slice(i + 1).filter(other => touch(t, other)).map(other => `${t.text} on ${other.text}`),
        ...(t.x1 < 0 || t.y1 < 0 || t.x2 > Number(size.width) || t.y2 > Number(size.height) ? [`${t.text} cut by the edge`] : []),
    ]);
}

const find = (html: string, text: string) => texts(html).find(t => t.text === text);
const timer = { UId: '2', Type: 'TON', Signal: 'Delay_DB', Instance: 'Delay_DB', Parameters: { PT: 'T#5S', ET: 'Elapsed' } };

describe('LAD drawing of a block call', () => {
    it('writes every name of the real block in full, on no stroke', () => {
        const html = renderBlockToHtml(main());
        for (const name of ['FB_Conveyor', 'Start', 'Conveyor_Start', 'Stop', 'Conveyor_Stop', 'Motor', 'Conveyor_Motor']) {
            expect(find(html, name), name).toBeDefined();
        }
        expect(collisions(html)).toEqual([]);
    });

    it('shows the instance above the box', () => {
        const html = renderBlockToHtml(main());
        expect(find(html, 'DB_Conveyor')!.y2).toBeLessThan(find(html, 'FB_Conveyor')!.y1);
    });

    it('puts the inputs on the left of the box and the outputs on its right', () => {
        const html = renderBlockToHtml(main());
        const centre = (find(html, 'FB_Conveyor')!.x1 + find(html, 'FB_Conveyor')!.x2) / 2;
        for (const name of ['Start', 'Conveyor_Start', 'Stop', 'Conveyor_Stop']) { expect(find(html, name)!.x2, name).toBeLessThan(centre); }
        for (const name of ['Motor', 'Conveyor_Motor']) { expect(find(html, name)!.x1, name).toBeGreaterThan(centre); }
    });

    it('keeps all the parameters of a T-IA Connect that does not tell the inputs', () => {
        const Parameters = { A: 'Tag_A', B: 'Tag_B', C: 'Tag_C', D: 'Tag_D' };
        const html = draw({ UId: '1', Type: 'Call', BlockName: 'FC_Four', Parameters });
        for (const tag of Object.values(Parameters)) { expect(find(html, tag), tag).toBeDefined(); }
        expect(collisions(html)).toEqual([]);
    });

    it('does not take a called block for the instruction of the same name', () => {
        const html = draw({ UId: '1', Type: 'Call', BlockName: 'Add', Parameters: { Speed: 'Tag_Speed' }, Inputs: [{ Pin: 'Speed', Operand: 'Tag_Speed' }] });
        expect(find(html, 'Tag_Speed')).toBeDefined();
        expect(find(html, 'IN1')).toBeUndefined();
    });

    it('draws a wired input that has no variable, without a value', () => {
        const html = draw({ UId: '1', Type: 'Call', BlockName: 'FC_Two', Parameters: { B: 'Tag_B' }, Inputs: [{ Pin: 'en', Powerrail: true }, { Pin: 'A', FromUId: '9', FromPin: 'out' }, { Pin: 'B', Operand: 'Tag_B' }] });
        expect(texts(html).map(t => t.text)).toEqual(expect.arrayContaining(['A', 'B', 'Tag_B']));
        expect(texts(html).filter(t => t.text.toLowerCase() === 'en')).toHaveLength(1);
    });
});

describe('LAD drawing of the other instructions', () => {
    it('keeps very long names in full, next to each other', () => {
        const long = 'Station_12_Conveyor_Emergency_Stop_Acknowledged';
        const html = draw({ UId: '1', Type: 'Contact', Signal: long }, { UId: '2', Type: 'Contact', Signal: `${long}_2` },
            { ...timer, Parameters: { PT: `${long}.Preset`, ET: `${long}.Elapsed` } }, { UId: '4', Type: 'Coil', Signal: `${long}_3` });
        for (const name of [long, `${long}_2`, `${long}.Preset`, `${long}.Elapsed`, `${long}_3`]) { expect(find(html, name), name).toBeDefined(); }
        expect(collisions(html)).toEqual([]);
    });

    it('gives a box with many pins the height it needs above the next row', () => {
        const counter = { UId: '1', Type: 'CTUD', Signal: 'Count_DB', Parameters: { CD: 'Down', R: 'Reset', LD: 'Load', PV: '10', QD: 'Empty', CV: 'Value' } };
        const html = draw(counter, { UId: '2', Type: 'Coil', Signal: 'First' }, { UId: '3', Type: 'Coil', Signal: 'Second' });
        expect(collisions(html)).toEqual([]);
        expect(find(html, 'Second')!.y1).toBeGreaterThan(find(html, '10')!.y2);
    });

    it('names the two values of a comparison IN1 and IN2', () => {
        const html = draw({ UId: '1', Type: 'Gt', Signal: 'Gt', Parameters: { in1: 'Level', in2: '80' } });
        for (const text of ['>', 'IN1', 'Level', 'IN2', '80']) { expect(find(html, text.replace('>', '&gt;')), text).toBeDefined(); }
        expect(find(html, 'Gt')).toBeUndefined();
    });

    it('does not cross the parallel branches of an OR', () => {
        const html = draw({ UId: '1', Type: 'Contact', Signal: 'Start_Button_Of_The_Line' }, { UId: '2', Type: 'Contact', Signal: 'Motor_Running' },
            { UId: '3', Type: 'O', Signal: 'OR' }, timer, { UId: '4', Type: 'Coil', Signal: 'Motor' });
        expect(collisions(html)).toEqual([]);
    });

    it('writes an operand as text, never as markup', () => {
        const html = draw({ UId: '1', Type: 'Call', BlockName: 'FC_X', Parameters: { A: '<img src=x>' } });
        expect(html).not.toContain('<img');
        expect(html).toContain('&lt;img src=x&gt;');
    });

    /** Names written on the wire of the network, which starts at the left rail; a text is drawn 3 px below its line. */
    const onWire = (html: string, contact: string) => {
        const wire = strokes(html).filter(s => s.y1 === s.y2).sort((a, b) => a.x1 - b.x1)[0].y1;
        return texts(html).filter(t => t.text !== contact && Math.abs(t.y2 - 3 - wire) < 1).map(t => t.text);
    };

    // T-IA Connect 3.0.314 for FB_Start_Sequence on 30/12/2026: the contact feeds IN and the coil is fed by Q.
    it.each([
        ['TON', ['IN', 'PT'], ['IN', 'Q']], ['CTU', ['CU', 'R', 'PV'], ['CU', 'Q']], ['CTUD', ['CU', 'CD'], ['CU', 'QU']],
        ['TONR', ['IN', 'R', 'PT'], ['IN', 'Q']],
        ['SR', ['S', 'R1'], ['S', 'Q']], ['RS', ['R', 'S1'], ['R', 'Q']], ['Move', ['in'], ['EN', 'ENO']], ['CmpGt', ['in1', 'in2'], []],
    ])('writes on the wire of the network the pins of %s that TIA Portal wires', (Type, inputs, expected) => {
        const html = draw({ UId: '1', Type: 'Contact', Signal: '#Request' },
            { UId: '2', Type, Inputs: inputs.map((Pin, i) => (i ? { Pin, Operand: 'x' } : { Pin, FromUId: '1' })) }, { UId: '3', Type: 'Coil', Signal: '#Done' });
        expect(onWire(html, '#Request').filter(Boolean)).toEqual(expected);
        expect(html.match(/>(EN|ENO)</g)?.length ?? 0).toBe(expected.includes('EN') ? 2 : 0);
    });

    // TIA Portal enables an edge box by EN and reads the watched signal on CLK.
    it.each(['R_TRIG', 'F_TRIG'])('keeps EN and ENO on %s, with the watched signal on CLK', Type => {
        const html = draw({ UId: '1', Type: 'Contact', Signal: '#Request' },
            { UId: '2', Type, Inputs: [{ Pin: 'en', FromUId: '1' }, { Pin: 'CLK', Operand: '#Button' }], Parameters: { CLK: '#Button', Q: '#Pulse' } });
        expect(onWire(html, '#Request').filter(Boolean)).toEqual(['EN', 'ENO']);
        const names = texts(html).map(t => t.text);
        for (const name of ['CLK', '#Button', 'Q', '#Pulse']) { expect(names.filter(n => n === name)).toHaveLength(1); }
    });

    // T-IA Connect 3.0.314 for FB_Essai_007027 on 30/12/2026: TIA Portal names a flip-flop "Sr" and gives its variable on "operand".
    it('draws a flip-flop under the name TIA Portal gives it', () => {
        const html = draw({ UId: '25', Type: 'Contact', Signal: '#Pulse' },
            { UId: '26', Type: 'Sr', Parameters: { r1: '#Reset' }, Signal: '#Memory', Inputs: [{ Pin: 's', FromUId: '25' }, { Pin: 'r1', Operand: '#Reset' }, { Pin: 'operand', Operand: '#Memory' }] },
            { UId: '27', Type: 'Coil', Signal: '#Lamp', Inputs: [{ Pin: 'in', FromUId: '26' }] });
        expect(onWire(html, '#Pulse').filter(Boolean)).toEqual(['S', 'Q']);
        expect(texts(html).map(t => t.text).sort()).toEqual(['#Lamp', '#Memory', '#Pulse', '#Reset', 'Q', 'R1', 'S', 'SR']);
        expect(collisions(html)).toEqual([]);
    });

    it.each([
        ['with EN', [{ Pin: 'en', FromUId: '1' }, { Pin: 'MN', Operand: '0' }], ['EN', 'ENO']],
        ['without EN', [{ Pin: 'in', FromUId: '1' }, { Pin: 'MN', Operand: '0' }], ['in']],
    ])('draws an instruction it does not know as a box, %s', (_, Inputs, expected) => {
        const html = draw({ UId: '1', Type: 'Contact', Signal: '#Request' }, { UId: '2', Type: 'NewOne', Inputs, Parameters: { MN: '0', OUT: '#Value' } });
        expect(onWire(html, '#Request').filter(Boolean)).toEqual(expected);
        expect(texts(html).map(t => t.text)).toEqual(expect.arrayContaining(['NewOne', 'MN', '0', 'OUT', '#Value']));
    });

    it.each([['PContact', 'P'], ['NContact', 'N'], ['PCoil', 'P'], ['NCoil', 'N'], ['SCoil', 'S'], ['RCoil', 'R'], ['NotCoil', '/'], ['TrCoil', 'Tr']])('keeps %s a contact or a coil, with its mark', (Type, mark) => {
        expect(texts(draw({ UId: '1', Type, Signal: '#Button' })).map(t => t.text)).toEqual(['#Button', mark]);
    });

    // T-IA Connect gives the memory bit of an edge in Inputs, never in Parameters.
    it('shows the memory bit of an edge, in a box and under a contact', () => {
        const html = draw({ UId: '1', Type: 'PContact', Signal: '#Enable', Inputs: [{ Pin: 'pre', Powerrail: true }, { Pin: 'operand', Operand: '#Enable' }, { Pin: 'bit', Operand: '#A_Very_Long_Memory_Bit_Name' }] },
            { UId: '2', Type: 'PBox', Inputs: [{ Pin: 'in', FromUId: '1' }, { Pin: 'bit', Operand: '#Bit2' }] }, { UId: '3', Type: 'Coil', Signal: '#Lamp' });
        expect(texts(html).map(t => t.text)).toEqual(expect.arrayContaining(['#A_Very_Long_Memory_Bit_Name', 'PBox', 'bit', '#Bit2']));
        expect(collisions(html)).toEqual([]);
    });

    it('puts the pin fed by the rail on the wire', () => {
        const html = draw({ UId: '1', Type: 'PBox', Inputs: [{ Pin: 'in', Powerrail: true }, { Pin: 'bit', Operand: '#Bit' }] });
        const [input, bit] = ['in', 'bit'].map(name => texts(html).find(t => t.text === name)!);
        expect(bit.y2 - input.y2).toBeGreaterThan(0);
        expect(onWire(html, '').filter(Boolean)).toEqual(['in']);
    });

    // Pin names of LadderInstructionTable in T-IA Connect 3.0.314: a name we do not know would add a second, empty pin.
    it.each([
        ['Move', ['in'], ['out1']], ['Gt', ['in1', 'in2'], []], ['Add', ['in1', 'in2'], ['out']],
        ['TON', ['IN', 'PT'], ['Q', 'ET']], ['CTU', ['CU', 'R', 'PV'], ['Q', 'CV']], ['CTD', ['CD', 'LD', 'PV'], ['Q', 'CV']],
        ['CTUD', ['CU', 'CD', 'R', 'LD', 'PV'], ['QU', 'QD', 'CV']],
        ['SR', ['S', 'R1'], ['Q']], ['RS', ['R', 'S1'], ['Q']], ['TONR', ['IN', 'R', 'PT'], ['Q', 'ET']],
    ])('draws the pins of %s once, under the names T-IA Connect sends', (Type, inputs, outputs) => {
        const pins = [...inputs, ...outputs];
        const html = renderBlockToHtml({
            Name: 'B', BlockType: 'FC', ProgrammingLanguage: 'LAD',
            Networks: [{ Number: 1, Parts: [{ UId: '1', Type, Signal: Type, Inputs: inputs.map(Pin => ({ Pin })), Parameters: Object.fromEntries(pins.map(pin => [pin, `v_${pin}`])) }] }],
        } as never);
        const names = [...html.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(match => match[1]);
        const drawn = names.filter(name => /^(IN|OUT|PT|ET|Q|CU|CD|S|R|LD|PV|CV|QU|QD)\d?$/i.test(name)).map(name => name.toUpperCase());
        expect(drawn.sort()).toEqual(pins.map(pin => pin.toUpperCase()).sort());
        expect(names.filter(name => name.startsWith('v_')).sort()).toEqual(pins.map(pin => `v_${pin}`).sort());
    });
});
