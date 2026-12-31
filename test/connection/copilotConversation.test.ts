import { beforeEach, describe, expect, it, vi } from 'vitest';

const signalr = vi.hoisted(() => ({ connected: true, connectionNumber: 1, connect: vi.fn(async () => {}), invoke: vi.fn() }));
vi.mock('../../src/api/signalr', () => ({ getSignalRClient: () => signalr }));
vi.mock('../../src/views/outputChannel', () => ({ log: () => {}, logError: () => {}, debug: () => {} }));

import { stubServer } from './helpers';

const EXPIRED = { status: 400, body: { success: false, message: 'AssistantConversationInvalid' } };

/** Loads the module afresh so no conversation is shared between tests. */
async function load() {
    vi.resetModules();
    return import('../../src/api/copilot');
}

beforeEach(() => {
    Object.assign(signalr, { connected: true, connectionNumber: 1 });
    let n = 0;
    signalr.invoke.mockReset().mockImplementation(async () => `conversation-${++n}`);
});

describe('T-IA Connect answers only inside a conversation it opened', () => {
    it('opens one conversation and reuses it on the same connection', async () => {
        const { featureCalls } = stubServer({ 'POST /api/assistant/chat': {} });
        const { sendCopilotMessage } = await load();
        await sendCopilotMessage('one');
        await sendCopilotMessage('two');
        expect(signalr.invoke).toHaveBeenCalledTimes(1);
        expect(signalr.invoke).toHaveBeenCalledWith('assistanthub', 'CreateConversation');
        expect(featureCalls().map(call => call.body.ConversationId)).toEqual(['conversation-1', 'conversation-1']);
    });

    it('opens another conversation after a reconnection', async () => {
        const { featureCalls } = stubServer({ 'POST /api/assistant/chat': {} });
        const { sendCopilotMessage } = await load();
        await sendCopilotMessage('one');
        signalr.connectionNumber = 2;
        await sendCopilotMessage('two');
        expect(featureCalls().at(-1)?.body.ConversationId).toBe('conversation-2');
    });

    it('replaces an expired conversation once, then reports the refusal', async () => {
        let answers = 0;
        const { featureCalls } = stubServer({ 'POST /api/assistant/chat': () => (++answers === 1 ? EXPIRED : {}) });
        const { sendCopilotMessage } = await load();
        await sendCopilotMessage('one');
        expect(featureCalls().map(call => call.body.ConversationId)).toEqual(['conversation-1', 'conversation-2']);

        const always = stubServer({ 'POST /api/assistant/chat': EXPIRED });
        await expect(sendCopilotMessage('two')).rejects.toThrow('AssistantConversationInvalid');
        expect(always.featureCalls()).toHaveLength(2);
    });

    it('sends nothing when the real-time channel is closed', async () => {
        signalr.connected = false;
        const { featureCalls } = stubServer({ 'POST /api/assistant/chat': {} });
        const { sendCopilotMessage } = await load();
        await expect(sendCopilotMessage('one')).rejects.toThrow('real-time');
        expect(featureCalls()).toHaveLength(0);
    });
});
