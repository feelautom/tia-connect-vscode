import * as vscode from 'vscode';
import { client } from './client';
import { CopilotMessage } from './types';
import { log } from '../views/outputChannel';
import { getSignalRClient } from './signalr';
import { TiaApiError } from './errors';

export interface ChatHistoryEntry {
    Role: string;
    Content: string;
}

/** Refusal code of T-IA Connect for a missing, unknown or expired conversation. */
const INVALID_CONVERSATION = 'AssistantConversationInvalid';

/** Conversation opened on the current real-time connection; it dies with that connection or after 30 minutes. */
let conversation: { id: string; connection: number } | undefined;

/** Shown when T-IA Connect refuses the real-time channel although it accepts the key over HTTP. */
export function copilotNeedsNewerProduct(): string {
    return vscode.l10n.t('The Copilot in VS Code needs a newer version of T-IA Connect. Update T-IA Connect, then connect again.');
}

/**
 * Returns the conversation that T-IA Connect requires for every message, opening one when needed. The server issues the
 * identifier and sends the answers only to its members, so it must be created on the channel that will read them.
 * Throws a readable error when the real-time channel cannot be opened: without it no answer could ever arrive.
 */
async function ensureConversation(): Promise<string> {
    const signalr = getSignalRClient();
    await signalr.connect();
    if (!signalr.connected && signalr.refused) {
        throw new Error(copilotNeedsNewerProduct());
    }
    if (!signalr.connected) {
        throw new Error(vscode.l10n.t('The real-time link with T-IA Connect is not available, so no answer could be received. Try again in a moment.'));
    }
    if (conversation?.connection !== signalr.connectionNumber) {
        const id = await signalr.invoke<string>('assistanthub', 'CreateConversation');
        conversation = { id, connection: signalr.connectionNumber };
    }
    return conversation.id;
}

/**
 * Sends one message to the Copilot of T-IA Connect; the answer comes later through the real-time channel. An expired
 * conversation is replaced once: that refusal happens before the message is admitted, so nothing runs twice.
 */
export async function sendCopilotMessage(message: string, history?: ChatHistoryEntry[], locale?: string): Promise<void> {
    log(`[Copilot API] POST /api/assistant/chat (history=${history?.length ?? 0} msgs, locale=${locale ?? 'none'}) ...`);
    const send = async () => client.post('/api/assistant/chat', {
        ConversationId: await ensureConversation(),
        Message: message,
        History: history ?? [],
        Locale: locale ?? vscode.env.language,
    });
    let res;
    try {
        res = await send();
    } catch (error) {
        if (!(error instanceof TiaApiError) || error.message !== INVALID_CONVERSATION) { throw error; }
        conversation = undefined;
        res = await send();
    }
    log(`[Copilot API] POST response: Success=${res.Success} Message=${res.Message}`);
}

export async function getCopilotHistory(projectKey?: string): Promise<CopilotMessage[]> {
    const query = projectKey ? `?projectKey=${encodeURIComponent(projectKey)}` : '';
    const res = await client.get<CopilotMessage[]>(`/api/assistant/history${query}`);
    return res.Data ?? [];
}

export async function clearCopilotHistory(projectKey?: string): Promise<void> {
    const query = projectKey ? `?projectKey=${encodeURIComponent(projectKey)}` : '';
    await client.delete(`/api/assistant/history${query}`);
}

export async function stopCopilot(): Promise<void> {
    await client.post('/api/assistant/stop');
}
