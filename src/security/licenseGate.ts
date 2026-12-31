import { l10n } from 'vscode';
import { client } from '../api/client';
import { errorMessage, isApiFailure } from '../api/errors';
import { LicenseFeatures } from '../api/types';
import { getApiKey, getServerUrl } from '../utils/config';

/** Capability published by T-IA Connect for its AI functions (LicenseFeatures.HasAi in the product). */
const AI_FEATURE = 'hasAi';
const GRANT_LIFETIME_MS = 5 * 60 * 1000;

/**
 * Answer of T-IA Connect about the key and the licence. `keyRefused` and `licenseRefused` carry the product's own
 * reason; `unavailable` means that nothing could be verified, and is never treated as an acceptance.
 */
export type AccessCheck =
    | { state: 'accepted'; license: LicenseFeatures }
    | { state: 'keyRefused' | 'licenseRefused' | 'unavailable'; message: string };

/** True between an explicit "Disconnect" and the next connection: AI must not reach the PLC project meanwhile. */
let disconnectedByUser = false;

/** Records the user's explicit choice to disconnect; a server going away is not such a choice. */
export function setDisconnectedByUser(value: boolean): void {
    disconnectedByUser = value;
}

/** Last AI grant, bound to the exact address and key that received it. Refusals are never cached. */
let aiGrant: { serverUrl: string; apiKey: string; expiresAt: number } | undefined;

/**
 * Asks T-IA Connect whether it accepts a key and holds a valid licence. This address is served by the broker, so it
 * answers without any open project, unlike the project overview that was used before and that hid refused keys
 *. Never throws: every failure becomes a refusal or `unavailable`.
 * @param candidateKey key being typed, checked without being stored; the stored key is used when omitted.
 */
export async function checkAccess(candidateKey?: string): Promise<AccessCheck> {
    try {
        if (!(candidateKey ?? getApiKey())) { await refuseIfKeyRequired(); }
        const response = await client.get<LicenseFeatures>('/api/license/features', { apiKey: candidateKey });
        // A valid HTTP answer may still describe an invalid licence: only an explicit true is an acceptance.
        return response.Data?.IsValid === true
            ? { state: 'accepted', license: response.Data }
            : { state: 'licenseRefused', message: response.Message };
    } catch (error) {
        const message = errorMessage(error);
        if (isApiFailure(error, 'unauthorized')) { return { state: 'keyRefused', message }; }
        if (isApiFailure(error, 'forbidden')) { return { state: 'licenseRefused', message }; }
        return { state: 'unavailable', message };
    }
}

/**
 * Without any key, asks T-IA Connect whether it wants one (its owner can turn that off) and throws its refusal. The
 * health address is used because T-IA Connect counts every other call without a key and, after three of them, warns
 * its user that "an AI client is trying to connect without an API key": a false alarm during a first connection. Any
 * other failure is ignored here (health also fails without an open project); the real check follows.
 */
async function refuseIfKeyRequired(): Promise<void> {
    try {
        await client.get('/api/health');
    } catch (error) {
        if (isApiFailure(error, 'unauthorized')) { throw error; }
    }
}

/**
 * Single AI control shared by the Copilot panel and the language model tools. It fails closed:
 * an absent capability, an invalid licence or an unreadable answer all refuse. `reason` is the product's explanation
 * when it gave one. Nothing is allowed either after the user disconnected VS Code. A grant is reused for five minutes for the same address and key only.
 */
export async function checkAiAccess(): Promise<{ allowed: boolean; reason?: string }> {
    if (disconnectedByUser) {
        return { allowed: false, reason: l10n.t('VS Code is disconnected from T-IA Connect. Connect first.') };
    }
    const serverUrl = getServerUrl();
    const apiKey = getApiKey();
    if (aiGrant && aiGrant.serverUrl === serverUrl && aiGrant.apiKey === apiKey && Date.now() < aiGrant.expiresAt) {
        return { allowed: true };
    }
    aiGrant = undefined;

    const access = await checkAccess();
    if (access.state !== 'accepted') { return { allowed: false, reason: access.message }; }
    if (!access.license.Features?.some(feature => feature.Key === AI_FEATURE && feature.Enabled === true)) {
        return { allowed: false };
    }
    aiGrant = { serverUrl, apiKey, expiresAt: Date.now() + GRANT_LIFETIME_MS };
    return { allowed: true };
}

/** Forgets the AI grant, so the next AI call asks T-IA Connect again. Called on disconnection. */
export function resetLicenseCache(): void {
    aiGrant = undefined;
}
