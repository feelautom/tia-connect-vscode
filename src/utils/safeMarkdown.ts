/** Names following the usual block prefixes, accents included; the lookbehind keeps MYFB_1 whole. */
const BLOCK_NAME_PATTERN = /(?<![\p{L}\p{N}_])(?:FB|FC|OB|DB|UDT)_[\p{L}\p{N}_]+/gu;
/** Bullet or number, then the text of the item. */
const LIST_ITEM_PATTERN = /^\s*([-*]|\d+\.)\s+(.*)$/;
const TABLE_SEPARATOR_PATTERN = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const LINK_PATTERN = /\[([^\]]+)]\(([^)]+)\)/g;

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function isAllowedHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

function renderTextFormatting(value: string): string {
    return escapeHtml(value)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

/**
 * Same as renderTextFormatting, plus a link on every block name; a click asks the extension to open that block.
 * The name holds only letters, digits and underscores, so it cannot leave its attribute. Names are
 * set aside while the formatting is applied: underscores are left alone and a code span around a name survives.
 */
function renderTextWithBlockLinks(value: string): string {
    let result = '';
    let cursor = 0;
    const names: string[] = [];
    const marked = value.replace(/\uE000/g, '').replace(BLOCK_NAME_PATTERN, name => `\uE000${names.push(name) - 1}\uE000`);
    const html = renderTextFormatting(marked);
    for (const match of html.matchAll(/\uE000(\d+)\uE000/g)) {
        const name = names[Number(match[1])];
        result += html.slice(cursor, match.index) + `<a class="block-link" href="#" data-block="${name}">${name}</a>`;
        cursor = (match.index ?? 0) + match[0].length;
    }
    return result + html.slice(cursor);
}

/** Renders one line of text: web links, block names, bold, italic and code. A link label holds no other link. */
function renderInline(value: string): string {
    let result = '';
    let cursor = 0;
    LINK_PATTERN.lastIndex = 0;
    for (const match of value.matchAll(LINK_PATTERN)) {
        const index = match.index ?? 0;
        result += renderTextWithBlockLinks(value.slice(cursor, index));
        const label = renderTextFormatting(match[1]);
        const url = match[2];
        result += isAllowedHttpUrl(url)
            ? `<a href="${escapeHtml(url)}">${label}</a>`
            : label;
        cursor = index + match[0].length;
    }
    return result + renderTextWithBlockLinks(value.slice(cursor));
}

/** Splits one table line into rendered cells; the outer bars are optional. */
function renderCells(line: string, tag: 'th' | 'td'): string {
    return line.trim().replace(/^\||\|$/g, '').split('|').map(cell => `<${tag}>${renderInline(cell.trim())}</${tag}>`).join('');
}

/**
 * Minimal Markdown renderer whose output contains only a fixed HTML allowlist: headings, paragraphs, lists, tables,
 * rules, code, emphasis, web links and block links. Everything else is escaped.
 */
export function renderSafeMarkdown(value: string): string {
    const lines = value.split(/\r?\n/);
    const output: string[] = [];
    let inCode = false;
    let codeLines: string[] = [];

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (line.trimStart().startsWith('```')) {
            if (inCode) {
                output.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
                codeLines = [];
            }
            inCode = !inCode;
            continue;
        }
        if (inCode) {
            codeLines.push(line);
            continue;
        }

        const heading = /^(#{1,4})\s+(.+)$/.exec(line);
        if (heading) {
            const level = heading[1].length;
            output.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
        } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
            output.push('<hr>');
        } else if (LIST_ITEM_PATTERN.test(line)) {
            const first = /^\s*(\d+)\./.exec(line);
            const items: string[] = [];
            // One list per kind: a bullet after a numbered item starts another list.
            for (; index < lines.length; index++) {
                const item = LIST_ITEM_PATTERN.exec(lines[index]);
                if (!item || /\d/.test(item[1]) !== Boolean(first)) { break; }
                items.push(`<li>${renderInline(item[2])}</li>`);
            }
            index--;
            output.push(first ? `<ol start="${Number(first[1])}">${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
        } else if (line.includes('|') && lines[index + 1]?.includes('|') && TABLE_SEPARATOR_PATTERN.test(lines[index + 1])) {
            const rows: string[] = [];
            const header = renderCells(line, 'th');
            for (index += 2; index < lines.length && lines[index].includes('|'); index++) {
                rows.push(`<tr>${renderCells(lines[index], 'td')}</tr>`);
            }
            index--;
            output.push(`<table><thead><tr>${header}</tr></thead><tbody>${rows.join('')}</tbody></table>`);
        } else if (line === '') {
            output.push('<br>');
        } else {
            output.push(`<p>${renderInline(line)}</p>`);
        }
    }

    if (inCode) {
        output.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
    }
    return output.join('');
}
