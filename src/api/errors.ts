/** What T-IA Connect (or the network) refused, so callers never have to parse a translated message. */
export type ApiFailure =
    | 'unreachable'
    | 'cancelled'
    | 'unauthorized'
    | 'forbidden'
    | 'quota'
    | 'noProject'
    | 'unsupported'
    | 'rejected';

/**
 * Failure of one T-IA Connect call. `message` is the product's own explanation whenever it sent one:
 * T-IA Connect accepts or refuses, the extension only reports. `data` keeps the business payload of a
 * refused call, because a failed compilation carries its error list in an HTTP 400 answer.
 */
export class TiaApiError extends Error {
    constructor(
        message: string,
        readonly failure: ApiFailure,
        readonly status?: number,
        readonly data?: unknown,
    ) {
        super(message);
        this.name = 'TiaApiError';
    }
}

/** True when the call failed for the given cause; any other thrown value is never a match. */
export function isApiFailure(error: unknown, failure: ApiFailure): error is TiaApiError {
    return error instanceof TiaApiError && error.failure === failure;
}

/** Text to show for any thrown value. */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Recognizes the answers meaning "T-IA Connect works but no project can be used". The broker of 3.x answers
 * "Select a project instance ...", then "Wait until the selected project is ready ..." once that project was closed or
 * while it is opening; the other wordings come from 2.x and from project processes. This is a normal
 * state, never a fault. The product sends no machine-readable code for it, hence the wording. The patterns name TIA
 * Portal or the project on purpose: "Template service not available." is a refusal like any other, and taking it for a
 * missing project would clear the project on screen.
 */
export function isNoProjectMessage(message: string): boolean {
    return /select a project instance|selected project is ready|portal (is )?not connected|not connected to TIA Portal|aucun projet|^no project\.?$|no project (is )?(currently )?open/i.test(message);
}

/**
 * True when T-IA Connect does not serve the called address at all, which means that it is older than the function.
 * Measured on its web server: an unknown address answers 404 with an empty body, and a known address
 * called with an unknown method answers 405. A missing block, device or test also answers 404, but with its own text,
 * which must stay on screen. Two other cases answer an empty 404 and are excluded: an unknown job, read or cancelled, and a name holding a
 * slash (block "A/B", device "S7-1500/ET200MP station_1"), because the web server decodes %2F before it looks for the
 * address. Only the path counts, since a slash in the query changes nothing. A 405 with another text comes from
 * something else, such as a proxy, and keeps that text.
 */
export function isUnknownAddress(status: number, path: string, body: string): boolean {
    if (status === 405) { return body.trim() === '' || /does not support http method/i.test(body); }
    const address = path.split('?')[0];
    return status === 404 && body.trim() === '' && !address.startsWith('/api/jobs/') && !/%2F/i.test(address);
}

/**
 * True when T-IA Connect could not find the address because a name in it holds a slash, such as block "FC_A/B". Its web
 * server decodes %2F before it looks for the address, so no such item can be reached until T-IA Connect changes
 *. The empty body tells it apart from a missing item, which is answered with its own text.
 */
export function isSlashInName(status: number, path: string, body: string): boolean {
    return status === 404 && body.trim() === '' && /%2F/i.test(path.split('?')[0]);
}

/**
 * True when the address names an item of the TIA Portal project, which the user can rename there. A Git branch, a remote
 * repository or a PLC test can hold a slash too, but TIA Portal knows nothing about them.
 */
export function isProjectItemAddress(path: string): boolean {
    return path.startsWith('/api/devices/');
}

/**
 * Recognizes the refusal of a tag import because some names already exist; its text lists them (at most 20). The
 * REST answer of 3.0.0 has no dedicated code for it, hence the wording. A miss only means a plain error message.
 */
export function isExistingTagsRefusal(error: unknown): error is TiaApiError {
    return isApiFailure(error, 'rejected') && /tag name\(s\) already exist in the table/i.test(error.message);
}
