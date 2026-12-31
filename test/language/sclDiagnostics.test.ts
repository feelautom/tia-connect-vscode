import { describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { analyzeSclDocument } from '../../src/language/sclDiagnostics';

/** Runs the real analysis on a body placed between BEGIN and END_FUNCTION, and returns "line: message" with 1-based body lines. */
function analyzeBody(...body: string[]): string[] {
    const text = ['FUNCTION "FC_Test" : Void', 'BEGIN', ...body, 'END_FUNCTION'].join('\r\n');
    const document = { getText: () => text } as vscode.TextDocument;
    return analyzeSclDocument(document).map(d => `${d.range.start.line - 1}: ${d.message}`);
}

describe('SCL parentheses', () => {
    it('accepts a call written on several lines', () => {
        expect(analyzeBody('#FillTimer(IN := #BottleReady,', '           PT := #FillTime);')).toEqual([]);
    });

    it('accepts a condition written on several lines', () => {
        expect(analyzeBody('IF (#A AND', '    (#B OR #C)) THEN', '    #D := TRUE;', 'END_IF;')).toEqual([]);
    });

    it.each([
        ['a line comment', '#A := 1; // see (1'],
        ['a string', "#Text := 'open ( only';"],
        ['a string with an escaped quote', "#Text := 'it$'s ( open';"],
        ['a string ending with an escaped dollar', "#Text := CONCAT(IN1 := 'cost $$', IN2 := #B);"],
        ['a quoted name', '"Valve (left" := TRUE;'],
        ['a block comment', '(* a ) and ( *) #A := 1;'],
        ['a comment inside a comment', '(* a (* b *) c ) *) #A := 1;'],
        ['a comment left open by an inner one', '(* a (* b *) #A := (1;'],
        ['a multilingual comment, which does not nest', '(/* a (/* b */) #A := 1;'],
        ['a multilingual comment', '(/* en-US: a ) and ( */) #A := 1;'],
    ])('ignores parentheses inside %s', (_name, line) => {
        expect(analyzeBody(line)).toEqual([]);
    });

    it.each([
        ['a region name with an apostrophe', "REGION Pompe (demande d'arrêt)"],
        ['a region name with an open parenthesis', 'region Pump (start'],
        ['the text after END_REGION', "END_REGION Pompe (demande d'arrêt)"],
        ['a title', "TITLE = Moteur (sens de l'axe)"],
    ])('leaves the free text of %s alone and still checks the next line', (_name, line) => {
        expect(analyzeBody(line, '#A := (1;')).toEqual(['2: 1 unclosed parenthesis(es) on this line']);
    });

    it('still checks a variable whose name starts like a free text keyword', () => {
        expect(analyzeBody('Region_1 := (1;')).toEqual(['1: 1 unclosed parenthesis(es) on this line']);
    });

    it('ignores parentheses inside a comment written on several lines', () => {
        expect(analyzeBody('(* first (', '   second ) )', '*)', '#A := (1);')).toEqual([]);
    });

    it('reports a missing closing parenthesis on the line that opened it, and only there', () => {
        expect(analyzeBody('#A := (1 +', '      2;', '#B := (3);')).toEqual(['1: 1 unclosed parenthesis(es) on this line']);
    });

    it('counts the parentheses left open by the same line once', () => {
        expect(analyzeBody('#A := ((1 + 2;')).toEqual(['1: 2 unclosed parenthesis(es) on this line']);
    });

    it('reports a parenthesis left open at the end of the text', () => {
        const document = { getText: () => '#A := (1' } as vscode.TextDocument;
        expect(analyzeSclDocument(document).map(d => d.message)).toEqual(['1 unclosed parenthesis(es) on this line']);
    });

    it('reports an extra closing parenthesis once per line and keeps checking', () => {
        expect(analyzeBody('#A := 1));', '#B := (2;')).toEqual([
            '1: Unmatched closing parenthesis',
            '2: 1 unclosed parenthesis(es) on this line',
        ]);
    });

    it('does not let an unfinished string hide the next lines', () => {
        expect(analyzeBody("#Text := 'unfinished", '#A := 1);')).toEqual(['2: Unmatched closing parenthesis']);
    });
});
