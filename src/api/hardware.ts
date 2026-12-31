/**
 * Hardware Configuration API — export/import hardware config.
 */

import { writeFile } from 'fs/promises';
import { client } from './client';

function enc(s: string): string {
    return encodeURIComponent(s);
}

/** Asks T-IA Connect for the hardware of one device as AutomationML and writes it to the file chosen by the user. */
export async function exportHardwareConfig(deviceName: string, filePath: string): Promise<void> {
    const response = await client.post<string>(`/api/devices/${enc(deviceName)}/actions/export-hardware`);
    if (typeof response.Data !== 'string' || !response.Data) { throw new Error('T-IA Connect returned no hardware data.'); }
    await writeFile(filePath, response.Data, 'utf8');
}

/**
 * Imports an AutomationML file. TIA Portal applies it to the whole project, not only to the given device:
 * the caller must have obtained the user's explicit agreement, which this call declares to T-IA Connect.
 */
export async function importHardwareConfig(deviceName: string, filePath: string): Promise<void> {
    await client.post('/api/projects/devices/actions/import-hardware-sync', {
        FilePath: filePath,
        TargetDeviceName: deviceName,
        ConfirmProjectWideReplacement: true,
    });
}
