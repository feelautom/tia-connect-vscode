import * as vscode from 'vscode';
import { env, l10n } from 'vscode';
import { projectKey } from '../api/project';
import { DeviceInfo, ProjectBlockInfo, ProjectOverview } from '../api/types';
import type { TiaTreeItem } from '../providers/projectTreeProvider';
import { feelAutomLink, tiaConnectLogo } from './brand';
import { log } from './outputChannel';

/**
 * The only commands a click in the page can start. Each one exists elsewhere in the extension and keeps its own checks:
 * the page has no script, and VS Code refuses any other command.
 */
const PAGE_COMMANDS = [
    'tiaCopilotChat.focus',
    'tiaConnect.createBlock',
    'tiaConnect.switchProject',
    'tiaConnect.refreshProject',
    'tiaConnect.compileDevice',
    'tiaConnect.exportAll',
    'tiaConnect.openTagTable',
    'tiaConnect.openUdt',
] as const;

let currentPanel: vscode.WebviewPanel | undefined;

/** Project last shown in the overview, kept when the user closes the tab, forgotten when the project is closed. */
let shownProject: string | undefined;

/**
 * Follows a project load. A project just opened brings its overview to the front. The same project loaded again, which
 * happens after every saved block, only refreshes the page: the tab being edited stays in front, and an overview closed
 * by the user stays closed.
 */
export function updateProjectDashboard(overview: ProjectOverview): void {
    if (shownProject !== projectKey(overview)) {
        showProjectDashboard(overview);
    } else if (currentPanel) {
        currentPanel.webview.html = buildHtml(overview);
    }
}

/** Opens the overview of the connected project, or shows this project in the tab already open and brings it to the front. */
export function showProjectDashboard(overview: ProjectOverview): void {
    shownProject = projectKey(overview);
    const title = l10n.t('{0}: Overview', overview.Name || overview.ProjectName || '');
    if (currentPanel) {
        currentPanel.title = title;
        currentPanel.reveal(vscode.ViewColumn.One);
        currentPanel.webview.html = buildHtml(overview);
        return;
    }

    currentPanel = vscode.window.createWebviewPanel(
        'tiaProjectDashboard',
        title,
        vscode.ViewColumn.One,
        { enableScripts: false, enableCommandUris: PAGE_COMMANDS },
    );

    currentPanel.webview.html = buildHtml(overview);

    currentPanel.onDidDispose(() => {
        currentPanel = undefined;
    });

    log('Project dashboard opened.');
}

/** Closes the overview with its project, so that the next project loaded, even the same one, shows it again. */
export function disposeProjectDashboard(): void {
    currentPanel?.dispose();
    currentPanel = undefined;
    shownProject = undefined;
}

/** Families of blocks in the order of the distribution bar. The three kinds of data block count as one. */
const BLOCK_FAMILIES = [
    { name: 'OB', matches: (type: string) => type === 'OB' },
    { name: 'FB', matches: (type: string) => type === 'FB' },
    { name: 'FC', matches: (type: string) => type === 'FC' },
    { name: 'DB', matches: (type: string) => type.endsWith('DB') },
];

/**
 * Address that starts a command of {@link PAGE_COMMANDS}, on an element shaped like those of the project tree. VS Code
 * decodes the arguments of a command link twice, so they are encoded twice: a table named "Rate%20max" stays itself.
 */
function commandUri(command: typeof PAGE_COMMANDS[number], item?: Partial<TiaTreeItem>): string {
    return esc(`command:${command}${item ? `?${encodeURIComponent(encodeURIComponent(JSON.stringify([item])))}` : ''}`);
}

/** Link drawn as a button; `label` is already translated. */
function button(label: string, href: string, primary = false): string {
    return `<a class="button${primary ? ' primary' : ''}" role="button" href="${href}">${esc(label)}</a>`;
}

/** Segments and legend of the blocks of one device. Types unknown to the extension are counted under their own name. */
function buildBlocks(blocks: ProjectBlockInfo[]): string {
    const counts = new Map<string, number>(BLOCK_FAMILIES.map(family => [family.name, 0]));
    for (const { Type } of blocks) {
        const type = Type || '?';
        const name = BLOCK_FAMILIES.find(family => family.matches(type))?.name ?? type;
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const shown = [...counts].filter(([, count]) => count > 0);
    const css = (name: string) => BLOCK_FAMILIES.some(family => family.name === name) ? name.toLowerCase() : 'other';
    const total = blocks.length === 1 ? l10n.t('1 block') : l10n.t('{0} blocks', blocks.length);
    return `
        ${shown.length ? `<div class="bar" aria-hidden="true">${shown.map(([name, count]) => `<i class="${css(name)}" style="flex-grow:${count}"></i>`).join('')}</div>` : ''}
        <div class="legend"><strong>${esc(total)}</strong>${shown.map(([name, count]) => `<span class="key ${css(name)}">${count} ${esc(name)}</span>`).join('')}</div>`;
}

/** Card of one device. The program part and its actions are left out for a device without PLC program, such as an HMI. */
function buildDevice(device: DeviceInfo): string {
    const { Blocks: blocks = [], TagTables: tagTables = [], Udts: udts = [], MainModule: main } = device;
    const deviceName = device.Name;
    const identity = [main?.TypeName, device.ArticleNumber || main?.ArticleNumber, device.Version || main?.Version].filter(Boolean).join(', ');
    const hasProgram = main?.Classification === 'CPU' || blocks.length + tagTables.length + udts.length > 0;
    const target: Partial<TiaTreeItem> = { type: 'device', label: deviceName, deviceName };
    const tags = (count: number) => count === 1 ? l10n.t('1 tag') : l10n.t('{0} tags', count);
    const list = (title: string, lines: string[]) => lines.length ? `<div><h3>${esc(title)}</h3><div class="list">${lines.join('')}</div></div>` : '';

    return `
    <section class="card">
        <div class="head">
            <div class="who"><h2>${esc(deviceName)}</h2><span class="muted">${esc(identity)}</span></div>
            ${hasProgram ? `<div class="actions">${button(l10n.t('Compile'), commandUri('tiaConnect.compileDevice', target))}${button(l10n.t('Export'), commandUri('tiaConnect.exportAll', target))}</div>` : ''}
        </div>
        ${hasProgram ? buildBlocks(blocks) : ''}
        <div class="columns">
            ${list(l10n.t('Tag Tables'), tagTables.map(table => `<a class="line" href="${commandUri('tiaConnect.openTagTable', { type: 'tagTable', label: table.Name, deviceName, tagTableName: table.Name })}"><span>${esc(table.Name)}</span><span class="muted">${esc(tags(table.TagCount || 0))}</span></a>`))}
            ${list(l10n.t('Data types'), udts.map(udt => `<a class="line" href="${commandUri('tiaConnect.openUdt', { type: 'udt', label: udt.Name, deviceName })}"><span>${esc(udt.Name)}</span></a>`))}
        </div>
    </section>`;
}

/**
 * Page of the project overview, in the language of VS Code: the project and its actions, then one card per device.
 * It has no script and never scrolls sideways. Every value coming from the project is escaped.
 */
function buildHtml(overview: ProjectOverview): string {
    const devices = overview.Devices || [];

    return `<!DOCTYPE html>
<html lang="${esc(env.language)}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
    :root { --edge: var(--vscode-contrastBorder, var(--vscode-widget-border, rgba(128,128,128,0.35))); }
    * { box-sizing: border-box; }
    body {
        max-width: 1100px; margin: 0 auto; padding: 26px 30px;
        font-family: var(--vscode-font-family, sans-serif); line-height: 1.5;
        color: var(--vscode-foreground); background: var(--vscode-editor-background);
        overflow-wrap: anywhere;
    }
    h1, h2, h3 { margin: 0; font-weight: 600; }
    h1 { font-size: 1.75em; line-height: 1.25; }
    h2 { font-size: 1.2em; }
    h3 { font-size: 1em; margin-bottom: 6px; color: var(--vscode-descriptionForeground); }
    svg { flex: none; display: block; }
    a { color: inherit; text-decoration: none; }
    a:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .muted, .path { color: var(--vscode-descriptionForeground); }
    .path { font-size: 0.9em; }
    .head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px 16px; }
    .project { display: flex; align-items: center; gap: 14px; flex: 1 1 260px; min-width: 0; }
    .who { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .button {
        padding: 5px 12px; border-radius: 4px; border: 1px solid var(--edge);
        color: var(--vscode-foreground); overflow-wrap: normal;
    }
    .button:hover { background: var(--vscode-list-hoverBackground); }
    .button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: var(--vscode-contrastBorder, transparent); }
    .button.primary:hover { background: var(--vscode-button-hoverBackground); }
    .card { margin-top: 22px; padding: 18px; border: 1px solid var(--edge); border-radius: 8px; background: var(--vscode-editorWidget-background); }
    .bar { display: flex; gap: 2px; height: 10px; margin-top: 14px; border-radius: 5px; overflow: hidden; }
    .bar i { flex: 1 1 0; min-width: 4px; background: var(--c); }
    .legend { display: flex; flex-wrap: wrap; gap: 4px 18px; margin-top: 8px; }
    .key::before { content: ""; display: inline-block; width: 9px; height: 9px; margin-right: 6px; border-radius: 2px; background: var(--c); }
    .ob { --c: #b06fe0; } .fb { --c: #4a90e8; } .fc { --c: #3fae5f; } .db { --c: #5b78b8; } .other { --c: #8a8a8a; }
    .columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 14px 24px; }
    .columns > div { margin-top: 20px; min-width: 0; }
    .list { max-height: 260px; overflow-y: auto; }
    .line { display: flex; justify-content: space-between; gap: 10px; padding: 5px 8px; border-radius: 4px; }
    .line:hover { background: var(--vscode-list-hoverBackground); }
    .line .muted { flex: none; }
    footer { margin-top: 28px; }
    .feelautom { display: inline-flex; align-items: center; gap: 6px; font-size: 0.85em; color: var(--vscode-descriptionForeground); }
    .feelautom:hover { color: var(--vscode-foreground); }
</style>
</head>
<body>
    <header class="head">
        <div class="project">
            ${tiaConnectLogo(48)}
            <div><h1>${esc(overview.Name || overview.ProjectName || '')}</h1><div class="path">${esc(overview.Path || overview.ProjectPath || '')}</div></div>
        </div>
        <div class="actions">
            ${button(l10n.t('Ask the Copilot'), commandUri('tiaCopilotChat.focus'), true)}
            ${devices.length ? button(l10n.t('Create a block'), commandUri('tiaConnect.createBlock')) : ''}
            ${button(l10n.t('Change project'), commandUri('tiaConnect.switchProject'))}
        </div>
    </header>
    ${devices.map(buildDevice).join('') || `
    <section class="card">
        <div class="head"><div class="who"><h2>${esc(l10n.t('No devices found.'))}</h2><span class="muted">${esc(l10n.t('Add a device in TIA Portal or ask the Copilot, then refresh.'))}</span></div>
        <div class="actions">${button(l10n.t('Refresh'), commandUri('tiaConnect.refreshProject'))}</div></div>
    </section>`}
    <footer>${feelAutomLink()}</footer>
</body>
</html>`;
}

/** Makes a text safe in HTML content and in a double-quoted attribute. */
function esc(str: string): string {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
