/**
 * Decodes a PLC source file (SCL, STL) chosen by the user. TIA Portal and Windows editors write these files in UTF-8
 * with a byte order mark, in UTF-16 or in the Windows code page; T-IA Connect refuses a source whose first character
 * is a byte order mark ("Missing block header"), and a wrong decoding would corrupt accented names silently.
 *
 * The byte order mark decides when present and is never returned. Without one, valid UTF-8 is read as UTF-8 and
 * anything else as Windows-1252, the Western European code page; another code page cannot be recognized. The text is
 * otherwise returned unchanged (case, line endings and Unicode form belong to the user's program). Never throws.
 */
export function decodeSourceText(bytes: Uint8Array): string {
    // TextDecoder drops the byte order mark of its own encoding by default.
    if (bytes[0] === 0xff && bytes[1] === 0xfe) { return new TextDecoder('utf-16le').decode(bytes); }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) { return new TextDecoder('utf-16be').decode(bytes); }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        // Invalid UTF-8 is the only failure of a fatal decoder: the file uses the Windows code page.
        return new TextDecoder('windows-1252').decode(bytes);
    }
}
