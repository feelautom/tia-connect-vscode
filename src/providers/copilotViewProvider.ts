import * as vscode from 'vscode';
import { showDeduplicatedWarning } from '../utils/notifications';
import { randomBytes } from 'crypto';
import { sendCopilotMessage, getCopilotHistory, clearCopilotHistory, stopCopilot, ChatHistoryEntry, copilotNeedsNewerProduct } from '../api/copilot';
import { checkAiAccess } from '../security/licenseGate';
import { getSignalRClient } from '../api/signalr';
import { log, debug } from '../views/outputChannel';
import { ProjectTreeProvider } from './projectTreeProvider';
import { renderSafeMarkdown } from '../utils/safeMarkdown';
import { tiaConnectLogo } from '../views/brand';

type CopilotWebviewMessage =
    | { type: 'ready' | 'stop' | 'clear' }
    | { type: 'send'; text: string }
    | { type: 'openBlock'; blockName: string }
    | { type: 'openExternal'; href: string };

function isAllowedExternalUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

function containsControlCharacters(value: string): boolean {
    return Array.from(value).some(character => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
    });
}

function isCopilotWebviewMessage(value: unknown): value is CopilotWebviewMessage {
    if (!value || typeof value !== 'object') { return false; }
    const message = value as Record<string, unknown>;
    if (message.type === 'ready' || message.type === 'stop' || message.type === 'clear') { return true; }
    if (message.type === 'send') {
        return typeof message.text === 'string' && message.text.length <= 100_000;
    }
    if (message.type === 'openBlock') {
        return typeof message.blockName === 'string'
            && message.blockName.length > 0
            && message.blockName.length <= 256
            && !containsControlCharacters(message.blockName);
    }
    return message.type === 'openExternal'
        && typeof message.href === 'string'
        && message.href.length <= 2048
        && isAllowedExternalUrl(message.href);
}

export class CopilotViewProvider implements vscode.WebviewViewProvider {

    public static readonly viewType = 'tiaCopilotChat';
    private view?: vscode.WebviewView;
    private projectPath?: string;
    private signalRDispose?: () => void;
    private isBusy = false;
    private busyTimeout?: ReturnType<typeof setTimeout>;
    private lastSentText = '';
    private treeProvider?: ProjectTreeProvider;
    private chatHistory: ChatHistoryEntry[] = [];
    private link: 'offline' | 'noProject' | 'connected' = 'offline';
    private stateCheck = 0;

    setTreeProvider(provider: ProjectTreeProvider): void {
        this.treeProvider = provider;
    }

    /** Called when the connection changes; the panel opens only after T-IA Connect grants its AI capability. */
    setConnected(connected: boolean): void {
        this.link = connected ? 'connected' : 'offline';
        if (!connected && this.isBusy) { this.setBusy(false); }
        void this.refreshState();
    }

    /** Called when T-IA Connect is connected but no project is open */
    setNoProject(): void {
        this.link = 'noProject';
        void this.refreshState();
    }

    /**
     * Shows the screen matching the real state. The AI capability is read from T-IA Connect each time and anything but
     * an explicit grant keeps the panel closed. An answer that arrives after another state change is dropped.
     */
    private async refreshState(): Promise<void> {
        const check = ++this.stateCheck;
        if (this.link !== 'connected') {
            this.postMessage({ type: this.link });
            return;
        }
        if (!this.view) { return; } // The panel asks again when it opens.
        const access = await checkAiAccess();
        if (check !== this.stateCheck) { return; }
        if (!access.allowed) {
            this.postMessage({ type: 'licenseBlocked', title: vscode.l10n.t('This feature requires an AI-enabled license.'), reason: access.reason ?? '' });
            return;
        }
        // Without the real-time channel no answer can arrive: say so before the user writes a question.
        const signalr = getSignalRClient();
        await signalr.connect();
        if (check !== this.stateCheck) { return; }
        if (!signalr.connected && signalr.refused) {
            this.postMessage({ type: 'licenseBlocked', title: copilotNeedsNewerProduct(), reason: '' });
            return;
        }
        this.postMessage({ type: 'online' });
        await this.loadHistory();
    }

    constructor(private readonly extensionUri: vscode.Uri) {
        this.signalRDispose = getSignalRClient().onMessage((_hub, method, args) => {
            const m = method.toLowerCase();
            debug(`[Copilot SignalR] ${method} args=${JSON.stringify(args).substring(0, 200)}`);

            switch (m) {
                case 'onintermediateresponse': {
                    const content = String(args[0] ?? '');
                    if (content) {
                        this.chatHistory.push({ Role: 'assistant', Content: content });
                        this.postMessage({ type: 'addMessage', role: 'assistant', content });
                        this.resetBusyTimeout();
                    }
                    break;
                }
                case 'onusermessage': {
                    const content = String(args[0] ?? '');
                    // Skip echo of our own message (already shown locally and already in chatHistory)
                    if (content && content !== this.lastSentText) {
                        debug('[Copilot SignalR] External user message received.');
                        this.chatHistory.push({ Role: 'user', Content: content });
                        this.postMessage({ type: 'addMessage', role: 'user', content });
                    } else {
                        log('[Copilot SignalR] onUserMessage (echo, skipped)');
                        this.lastSentText = '';
                    }
                    break;
                }
                case 'ontoolexecution': {
                    const toolMsg = String(args[0] ?? '');
                    if (toolMsg) {
                        // Track tool executions as [System] messages in history for LLM context
                        this.chatHistory.push({ Role: 'user', Content: `[System] ${toolMsg}` });
                        this.postMessage({ type: 'toolExecution', message: toolMsg });
                        this.resetBusyTimeout();
                    }
                    break;
                }
                case 'onassistantresponse': {
                    // Final response — copilot is done
                    const data = (args[0] ?? {}) as Record<string, unknown>;
                    const content = String(data.Content ?? data.content ?? '');
                    const success = data.Success ?? data.success;
                    const error = String(data.ErrorMessage ?? data.errorMessage ?? '');

                    debug(`[Copilot SignalR] Assistant response received: success=${success}.`);

                    if (content) {
                        this.chatHistory.push({ Role: 'assistant', Content: content });
                        this.postMessage({ type: 'addMessage', role: 'assistant', content });
                    }
                    if (!success && error) {
                        this.postMessage({ type: 'error', message: error });
                    }
                    this.setBusy(false);
                    // Refresh project tree — copilot may have changed project state
                    this.refreshProject();
                    break;
                }
                case 'ontokenusage': {
                    debug('[Copilot SignalR] Token usage event received.');
                    break;
                }
            }
        });
    }

    setProjectPath(path: string): void {
        this.projectPath = path;
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ): void {
        this.view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
        };

        webviewView.webview.html = this.getHtml(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async (msg: unknown) => {
            if (!isCopilotWebviewMessage(msg)) {
                log('[Copilot] Rejected invalid webview message.');
                return;
            }
            switch (msg.type) {
                case 'ready':
                    await this.onReady();
                    break;
                case 'send':
                    await this.onSend(msg.text);
                    break;
                case 'stop':
                    await this.onStop();
                    break;
                case 'clear':
                    await this.onClear();
                    break;
                case 'openBlock':
                    await this.onOpenBlock(msg.blockName);
                    break;
                case 'openExternal':
                    await vscode.env.openExternal(vscode.Uri.parse(msg.href, true));
                    break;
            }
        });
    }

    async clearHistory(): Promise<void> {
        await this.onClear();
    }

    async stop(): Promise<void> {
        await this.onStop();
    }

    /** The page has just loaded: send it the current state. */
    private async onReady(): Promise<void> {
        await this.refreshState();
    }

    private async loadHistory(): Promise<void> {
        try {
            let history = await getCopilotHistory(this.projectPath);
            if (history.length === 0 && this.projectPath) {
                const unfiltered = await getCopilotHistory();
                if (unfiltered.length > 0) {
                    debug('[Copilot] projectKey mismatch, switching to unfiltered');
                    this.projectPath = undefined;
                    history = unfiltered;
                }
            }
            // Pre-fill chatHistory from server history so subsequent messages have context
            this.chatHistory = history.map(m => ({
                Role: m.Role,
                Content: m.Content,
            }));
            this.postMessage({ type: 'history', messages: history });
        } catch {
            // No history or API unavailable
        }
    }

    /** Sends the user's message after checking the connection and the AI capability again; a refusal sends nothing. */
    private async onSend(text: string): Promise<void> {
        if (!text?.trim()) { return; }
        if (this.link !== 'connected' || !(await checkAiAccess()).allowed) {
            await this.refreshState();
            return;
        }

        this.postMessage({ type: 'addMessage', role: 'user', content: text });
        this.chatHistory.push({ Role: 'user', Content: text });
        this.lastSentText = text;

        try {
            // Send history (max 20 most recent messages, truncated to avoid huge payloads)
            const maxHistory = 20;
            const historyToSend = this.chatHistory.length > maxHistory + 1
                ? this.chatHistory.slice(-(maxHistory + 1), -1)  // exclude current message
                : this.chatHistory.slice(0, -1);  // exclude current message

            log(`[Copilot] Sending message with ${historyToSend.length} history msgs`);
            await sendCopilotMessage(text, historyToSend, vscode.env.language);
            log('[Copilot] Message sent, waiting for SignalR events');
            this.setBusy(true);
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            log(`[Copilot] Send FAILED: ${message}`);
            this.postMessage({ type: 'error', message });
        }
    }

    private async onStop(): Promise<void> {
        try {
            await stopCopilot();
        } catch {
            // Ignore
        }
        this.setBusy(false);
    }

    private async onClear(): Promise<void> {
        this.setBusy(false);
        this.chatHistory = [];
        try {
            await clearCopilotHistory(this.projectPath);
        } catch {
            // Ignore
        }
        this.postMessage({ type: 'clearAll' });
    }

    private async onOpenBlock(blockName: string): Promise<void> {
        if (!blockName || !this.treeProvider) { return; }
        try {
            // Try program blocks first
            const block = await this.treeProvider.findBlockByName(blockName);
            if (block) {
                vscode.commands.executeCommand('tiaConnect.openBlock', block);
                this.treeProvider.revealItem(block);
                return;
            }

            // Try UDTs, tag tables, watch tables
            const item = await this.treeProvider.findItemByName(blockName);
            if (item) {
                const cmdMap: Record<string, string> = {
                    udt: 'tiaConnect.openUdt',
                    tagTable: 'tiaConnect.openTagTable',
                    watchTable: 'tiaConnect.openWatchTable',
                };
                const cmd = cmdMap[item.type];
                if (cmd) {
                    vscode.commands.executeCommand(cmd, item);
                    this.treeProvider.revealItem(item);
                    return;
                }
            }

            showDeduplicatedWarning(vscode.l10n.t('Block "{0}" not found in project.', blockName));
        } catch (err) {
            log(`[Copilot] Failed to open requested block: ${err}`);
        }
    }

    /** Refresh project tree and open editors after copilot actions */
    private refreshProject(): void {
        // Small delay to let server-side changes settle
        setTimeout(() => {
            log('[Copilot] Auto-refreshing project after assistant response');
            vscode.commands.executeCommand('tiaConnect.refreshProject');
            vscode.commands.executeCommand('tiaConnect.refreshOpenBlocks');
        }, 1500);
    }

    private setBusy(busy: boolean): void {
        this.isBusy = busy;
        this.postMessage({ type: 'updateStatus', status: busy ? 'busy' : 'idle' });
        if (this.busyTimeout) {
            clearTimeout(this.busyTimeout);
            this.busyTimeout = undefined;
        }
        if (busy) {
            // Safety timeout — 5 min max
            this.busyTimeout = setTimeout(() => {
                log('[Copilot] Timeout (5 min), stopping busy state');
                this.isBusy = false;
                this.postMessage({ type: 'error', message: vscode.l10n.t('Response timeout (5 min). Check T-IA Connect app.') });
                this.postMessage({ type: 'updateStatus', status: 'idle' });
            }, 5 * 60 * 1000);
        }
    }

    /** Reset the timeout when we receive activity (tool execution, intermediate message) */
    private resetBusyTimeout(): void {
        if (!this.isBusy) { return; }
        if (this.busyTimeout) {
            clearTimeout(this.busyTimeout);
        }
        this.busyTimeout = setTimeout(() => {
            log('[Copilot] Timeout (5 min), stopping busy state');
            this.isBusy = false;
            this.postMessage({ type: 'error', message: vscode.l10n.t('Response timeout (5 min). Check T-IA Connect app.') });
            this.postMessage({ type: 'updateStatus', status: 'idle' });
        }, 5 * 60 * 1000);
    }

    private postMessage(msg: Record<string, unknown>): void {
        let safeMessage = msg;
        if (msg.type === 'addMessage' && msg.role === 'assistant' && typeof msg.content === 'string') {
            safeMessage = { ...msg, renderedHtml: renderSafeMarkdown(msg.content) };
        } else if (msg.type === 'history' && Array.isArray(msg.messages)) {
            safeMessage = {
                ...msg,
                messages: msg.messages.map(item => {
                    if (!item || typeof item !== 'object') { return item; }
                    const message = item as Record<string, unknown>;
                    return String(message.Role).toLowerCase() === 'assistant' && typeof message.Content === 'string'
                        ? { ...message, RenderedHtml: renderSafeMarkdown(message.Content) }
                        : message;
                }),
            };
        }
        this.view?.webview.postMessage(safeMessage);
    }

    dispose(): void {
        this.setBusy(false);
        this.signalRDispose?.();
    }

    private getHtml(webview: vscode.Webview): string {
        const nonce = randomBytes(24).toString('base64');
        return /*html*/`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';">
<meta name="webview-source" content="${webview.cspSource}">
<style nonce="${nonce}">
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
}
.hidden { display: none !important; }
#messages {
    flex: 1;
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}
.msg {
    padding: 10px 14px;
    border-radius: 8px;
    word-wrap: break-word;
    overflow-wrap: break-word;
    line-height: 1.5;
}
.msg-user {
    align-self: flex-end;
    max-width: 85%;
    white-space: pre-wrap;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
}
.msg-assistant {
    align-self: flex-start;
    max-width: 100%;
    background: var(--vscode-editorWidget-background, #2a2d32);
    border: 1px solid var(--vscode-editorWidget-border, rgba(255,255,255,0.06));
}
.msg-assistant code {
    background: rgba(255,255,255,0.08);
    padding: 1px 5px;
    border-radius: 3px;
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
}
.msg-assistant pre {
    background: rgba(0,0,0,0.3);
    padding: 10px;
    border-radius: 4px;
    overflow-x: auto;
    margin: 6px 0;
    font-family: var(--vscode-editor-font-family);
    font-size: 0.88em;
    line-height: 1.4;
}
.msg-assistant table {
    border-collapse: collapse;
    margin: 8px 0;
    font-size: 0.88em;
    width: auto;
    max-width: 100%;
    display: block;
    overflow-x: auto;
}
.msg-assistant thead { display: table-header-group; }
.msg-assistant tbody { display: table-row-group; }
.msg-assistant tr { display: table-row; }
.msg-assistant th, .msg-assistant td {
    border: 1px solid rgba(255,255,255,0.12);
    padding: 5px 10px;
    text-align: left;
    white-space: nowrap;
}
.msg-assistant th {
    background: rgba(255,255,255,0.06);
    font-weight: 600;
}
.msg-assistant h1, .msg-assistant h2, .msg-assistant h3, .msg-assistant h4 {
    margin: 10px 0 4px 0;
    font-weight: 600;
    color: var(--vscode-foreground);
}
.msg-assistant h1 { font-size: 1.2em; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 4px; }
.msg-assistant h2 { font-size: 1.1em; }
.msg-assistant h3 { font-size: 1.0em; }
.msg-assistant h4 { font-size: 0.95em; }
.msg-assistant ul, .msg-assistant ol {
    margin: 4px 0;
    padding-left: 20px;
}
.msg-assistant li { margin: 2px 0; }
.msg-assistant p { margin: 4px 0; }
.msg-assistant hr { border: none; border-top: 1px solid rgba(255,255,255,0.1); margin: 8px 0; }
.msg-assistant a {
    color: var(--vscode-textLink-foreground);
    text-decoration: none;
}
.msg-assistant a:hover { text-decoration: underline; }
.block-link {
    color: var(--vscode-textLink-foreground);
    cursor: pointer;
    text-decoration: none;
    border-bottom: 1px dotted var(--vscode-textLink-foreground);
}
.block-link:hover { text-decoration: underline; }
.msg-error {
    align-self: center;
    background: var(--vscode-inputValidation-errorBackground, #5a1d1d);
    color: var(--vscode-inputValidation-errorForeground, #f88);
    border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
    font-size: 0.9em;
}
.tool-msg {
    align-self: flex-start;
    font-size: 0.78em;
    font-family: var(--vscode-editor-font-family);
    color: var(--vscode-descriptionForeground);
    padding: 2px 12px;
    opacity: 0.8;
}
#input-status {
    padding: 4px 8px;
    font-size: 0.85em;
    color: var(--vscode-descriptionForeground);
    display: none;
    align-items: center;
    gap: 6px;
}
#input-status.busy { display: flex; }
.spinner {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid var(--vscode-descriptionForeground);
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
#welcome {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 24px;
    text-align: center;
    color: var(--vscode-descriptionForeground);
}
#welcome.hidden { display: none; }
#welcome h3 { color: var(--vscode-foreground); font-weight: 600; font-size: 1.05em; }
#welcome p { font-size: 0.88em; line-height: 1.5; max-width: 260px; }
#welcome .suggestions { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; width: 100%; max-width: 260px; }
#welcome .suggestion {
    background: var(--vscode-editor-inactiveSelectionBackground, var(--vscode-editorWidget-background));
    border: 1px solid var(--vscode-panel-border, var(--vscode-editorGroup-border));
    border-radius: 6px; padding: 6px 10px; font-size: 0.85em;
    cursor: pointer; text-align: left; color: var(--vscode-foreground);
}
#welcome .suggestion:hover { background: var(--vscode-list-hoverBackground); }
#input-wrapper {
    border-top: 1px solid var(--vscode-panel-border, var(--vscode-editorGroup-border));
    background: var(--vscode-editor-background);
}
#input-area { display: flex; gap: 4px; padding: 8px; align-items: flex-end; }
#input-area textarea {
    flex: 1; resize: none;
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    padding: 6px 8px; border-radius: 4px;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    max-height: 120px; min-height: 34px; line-height: 1.4;
}
#input-area textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
#input-area button {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none; border-radius: 4px; padding: 6px 10px;
    cursor: pointer; font-size: 14px; height: 34px;
    display: flex; align-items: center;
}
#input-area button:hover { background: var(--vscode-button-hoverBackground); }
#input-area #btn-stop { background: var(--vscode-statusBarItem-errorBackground, #c72e2e); display: none; }
#input-area #btn-stop.visible { display: flex; }
#input-area textarea::placeholder { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#license-overlay, #offline-overlay, #noproject-overlay {
    position: fixed; inset: 0;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    display: none; flex-direction: column; align-items: center; justify-content: center;
    text-align: center; padding: 24px; gap: 12px; z-index: 100;
}
#license-overlay.visible, #offline-overlay.visible, #noproject-overlay.visible { display: flex; }
#license-overlay .icon { font-size: 32px; opacity: 0.5; }
#license-overlay p, #offline-overlay p, #noproject-overlay p { color: var(--vscode-descriptionForeground); }
#offline-overlay a {
    color: var(--vscode-textLink-foreground);
    text-decoration: none;
    cursor: pointer;
}
#offline-overlay a:hover { text-decoration: underline; }
</style>
</head>
<body>
<div id="license-overlay">
    <div class="icon">&#128274;</div>
    <p><strong>${vscode.l10n.t('AI Assistant not available')}</strong></p>
    <p id="license-title">${vscode.l10n.t('This feature requires an AI-enabled license.')}</p>
    <p id="license-reason"></p>
</div>
<div id="noproject-overlay">
    <div class="icon">${tiaConnectLogo(48)}</div>
    <p><strong>${vscode.l10n.t('No project open')}</strong></p>
    <p>${vscode.l10n.t('Open a TIA Portal project to use the AI assistant.')}</p>
</div>
<div id="offline-overlay" class="visible">
    <div class="icon">${tiaConnectLogo(48)}</div>
    <p><strong>${vscode.l10n.t('Not connected')}</strong></p>
    <p>${vscode.l10n.t('Connect to the T-IA Connect server to use the AI assistant.')}</p>
</div>
<div id="welcome">
    <div class="welcome-icon">${tiaConnectLogo(64)}</div>
    <h3>T-IA Connect Copilot</h3>
    <p>${vscode.l10n.t('Ask questions about your TIA Portal project, generate blocks, or get help with PLC programming.')}</p>
    <div class="suggestions">
        <div class="suggestion" data-text="${vscode.l10n.t('Summarize my project')}">&#128196; ${vscode.l10n.t('Summarize my project')}</div>
        <div class="suggestion" data-text="${vscode.l10n.t('List all blocks and their status')}">&#128270; ${vscode.l10n.t('List all blocks and their status')}</div>
        <div class="suggestion" data-text="${vscode.l10n.t('Create a motor start/stop FB in SCL')}">&#9881; ${vscode.l10n.t('Create a motor start/stop FB')}</div>
    </div>
</div>
<div id="messages" class="hidden"></div>
<div id="input-wrapper">
    <div id="input-status"><span class="spinner"></span><span>${vscode.l10n.t('Thinking...')}</span></div>
    <div id="input-area">
        <textarea id="input" rows="1" placeholder="${vscode.l10n.t('Ask anything about your TIA project...')}"></textarea>
        <button id="btn-send" title="${vscode.l10n.t('Send')}">&#9654;</button>
        <button id="btn-stop" title="${vscode.l10n.t('Stop')}">&#9632;</button>
    </div>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const welcomeEl = document.getElementById('welcome');
const messagesEl = document.getElementById('messages');
const inputEl = document.getElementById('input');
const btnSend = document.getElementById('btn-send');
const btnStop = document.getElementById('btn-stop');
const inputStatus = document.getElementById('input-status');
const licenseOverlay = document.getElementById('license-overlay');
const offlineOverlay = document.getElementById('offline-overlay');
const licenseTitle = document.getElementById('license-title');
const licenseReason = document.getElementById('license-reason');
const noProjectOverlay = document.getElementById('noproject-overlay');
const inputWrapper = document.getElementById('input-wrapper');
let busy = false;

function showMessages() {
    welcomeEl.className = 'hidden';
    messagesEl.className = '';
}

document.querySelectorAll('.suggestion').forEach(el => {
    el.addEventListener('click', () => {
        const text = el.getAttribute('data-text');
        if (text && !busy) { vscode.postMessage({ type: 'send', text }); }
    });
});

function addMessage(role, content, renderedHtml) {
    showMessages();
    const div = document.createElement('div');
    div.className = 'msg msg-' + role;
    if (role === 'assistant' && typeof renderedHtml === 'string') {
        const parsed = new DOMParser().parseFromString(renderedHtml, 'text/html');
        Array.from(parsed.body.childNodes).forEach(node => div.appendChild(node));
    } else if (role === 'error') {
        div.textContent = content;
    } else {
        div.textContent = content;
    }
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addToolMsg(text) {
    showMessages();
    const div = document.createElement('div');
    div.className = 'tool-msg';
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
}

function setBusy(isBusy) {
    busy = isBusy;
    inputStatus.className = isBusy ? 'busy' : '';
    btnStop.className = isBusy ? 'visible' : '';
    btnSend.className = isBusy ? 'hidden' : '';
    inputEl.disabled = isBusy;
    if (isBusy) { messagesEl.scrollTop = messagesEl.scrollHeight; }
}

function send() {
    const text = inputEl.value.trim();
    if (!text || busy) return;
    vscode.postMessage({ type: 'send', text });
    inputEl.value = '';
    inputEl.style.height = 'auto';
}

btnSend.addEventListener('click', send);
btnStop.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});

inputEl.addEventListener('input', () => {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + 'px';
});

// Handle clicks on block links (event delegation)
document.addEventListener('click', (e) => {
    const target = e.target;
    if (target && target.classList && target.classList.contains('block-link')) {
        e.preventDefault();
        const blockName = target.getAttribute('data-block');
        if (blockName) {
            vscode.postMessage({ type: 'openBlock', blockName });
        }
        return;
    }
    const anchor = target && target.closest ? target.closest('a[href]') : null;
    if (anchor) {
        e.preventDefault();
        const href = anchor.getAttribute('href');
        if (href) {
            vscode.postMessage({ type: 'openExternal', href });
        }
    }
});

window.addEventListener('message', (e) => {
    const msg = e.data;
    switch (msg.type) {
        case 'addMessage':
            addMessage(msg.role, msg.content, msg.renderedHtml);
            break;
        case 'toolExecution':
            addToolMsg(msg.message);
            break;
        case 'updateStatus':
            setBusy(msg.status === 'busy');
            break;
        case 'history':
            messagesEl.replaceChildren();
            if (msg.messages && msg.messages.length > 0) {
                showMessages();
                msg.messages.forEach(m => {
                    const role = (m.Role || '').toLowerCase();
                    if (role === 'user' || role === 'assistant') {
                        addMessage(role, m.Content, m.RenderedHtml);
                    }
                });
            }
            break;
        case 'clearAll':
            messagesEl.replaceChildren();
            messagesEl.className = 'hidden';
            welcomeEl.className = '';
            setBusy(false);
            break;
        case 'error':
            addMessage('error', msg.message);
            break;
        case 'licenseBlocked':
            licenseOverlay.className = 'visible';
            licenseTitle.textContent = msg.title;
            licenseReason.textContent = msg.reason || '';
            offlineOverlay.className = '';
            noProjectOverlay.className = '';
            inputWrapper.style.display = 'none';
            welcomeEl.className = 'hidden';
            break;
        case 'offline':
            licenseOverlay.className = '';
            offlineOverlay.className = 'visible';
            noProjectOverlay.className = '';
            inputWrapper.style.display = 'none';
            welcomeEl.className = 'hidden';
            break;
        case 'noProject':
            licenseOverlay.className = '';
            offlineOverlay.className = '';
            noProjectOverlay.className = 'visible';
            inputWrapper.style.display = 'none';
            welcomeEl.className = 'hidden';
            break;
        case 'online':
            licenseOverlay.className = '';
            offlineOverlay.className = '';
            noProjectOverlay.className = '';
            inputWrapper.style.display = '';
            // Show welcome if no messages yet
            if (messagesEl.children.length === 0) {
                welcomeEl.className = '';
                messagesEl.className = 'hidden';
            }
            break;
    }
});

vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
    }
}
