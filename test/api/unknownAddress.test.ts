import { afterEach, describe, expect, it, vi } from 'vitest';
import { TiaClient } from '../../src/api/client';
import { TiaApiError } from '../../src/api/errors';

const NEEDS_UPDATE = 'This function needs a newer version of T-IA Connect. Update T-IA Connect, then try again.';

/** Sends one call to a T-IA Connect that gives this answer, and returns the refusal. */
async function refusal(method: 'get' | 'post', path: string, status: number, body: string): Promise<TiaApiError> {
    vi.stubGlobal('fetch', async () => new Response(body, { status }));
    return new TiaClient()[method](path).then(() => { throw new Error('the call was accepted'); }, (error: TiaApiError) => error);
}

// The answers below were recorded on the web server libraries installed with T-IA Connect 3.0.314.
describe('an address that T-IA Connect does not serve', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([
        ['an unknown address', 404, ''],
        ['an unknown method on a known address', 405, '{"Message":"The requested resource does not support http method \'POST\'."}'],
    ])('asks for a newer version: %s', async (_case, status, body) => {
        expect(await refusal('post', '/api/assistant/chat', status, body)).toMatchObject({ message: NEEDS_UPDATE, failure: 'unsupported', status });
    });

    it('keeps the text of T-IA Connect when a block is missing', async () => {
        const error = await refusal('get', '/api/devices/PLC_1/blocks/FB1/content', 404, '{"success":false,"message":"Block not found"}');
        expect(error).toMatchObject({ message: 'Block not found', failure: 'rejected', status: 404 });
    });

    it('keeps the text of a 405 sent by something else, such as a proxy', async () => {
        expect(await refusal('post', '/api/assistant/chat', 405, '{"message":"Blocked by the proxy"}')).toMatchObject({ message: 'Blocked by the proxy', failure: 'rejected' });
    });

    it('asks for a newer version when a 405 comes without text', async () => {
        expect(await refusal('post', '/api/assistant/chat', 405, '')).toMatchObject({ failure: 'unsupported' });
    });

    // T-IA Connect answers an empty 404 for an unknown job, whether it is read or cancelled.
    it.each(['/api/jobs/42/cancel', '/api/jobs/42?details=true'])('does not blame the version for an unknown job: %s', async path => {
        expect(await refusal('post', path, 404, '')).toMatchObject({ failure: 'rejected' });
    });

    it.each(['/api/devices/PLC_1/blocks/A%2FB/content', '/api/devices/S7-1500%2fET200MP%20station_1/blocks'])('explains the slash instead of blaming the version: %s', async path => {
        const error = await refusal('get', path, 404, '');
        expect(error).toMatchObject({ failure: 'rejected', status: 404 });
        expect(error.message).toContain('whose name contains a slash (/)');
    });

    it('never sends to TIA Portal for a name that TIA Portal does not know, such as a Git branch', async () => {
        const error = await refusal('get', '/api/source-control/branches/feature%2Fx', 404, '');
        expect(error).toMatchObject({ failure: 'rejected', message: 'T-IA Connect does not accept a name that contains a slash (/) from VS Code yet.' });
    });

    it('still asks for a newer version when only the query holds a slash', async () => {
        expect(await refusal('get', '/api/docs/search?q=A%2FB', 404, '')).toMatchObject({ failure: 'unsupported' });
    });

    it('does not take a forgotten job for an old version', async () => {
        expect(await refusal('get', '/api/jobs/42', 404, '')).toMatchObject({ message: 'HTTP 404', failure: 'rejected', status: 404 });
    });
});
