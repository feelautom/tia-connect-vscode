/** Views being prepared, by panel key. A view becomes known to its own module only once it is ready, seconds later. */
const openings = new Map<string, Promise<void>>();

/**
 * Runs one opening at a time per panel key. A double-click asks twice before the panel is ready: the second request
 * joins the first one, and its result, instead of opening a second tab. A finished or failed opening is forgotten, so
 * the view can be opened again. The key must name the kind of view, because every view shares the same list.
 */
export function openOnce(panelKey: string, open: () => Promise<void>): Promise<void> {
    const pending = openings.get(panelKey);
    if (pending) { return pending; }

    const opening = open().finally(() => openings.delete(panelKey));
    openings.set(panelKey, opening);
    return opening;
}

let shownProject = '';

/** Sets the project, as `projectKey` gives it, that the next tabs belong to. */
export function setTabProject(project: string): void {
    shownProject = project;
}

/**
 * Key of the tab of one object of the project shown in the explorer. It holds the project, because two projects can use
 * the same names: a tab left open on the previous project must not be shown for the new one.
 */
export function tabKey(kind: string, deviceName: string, name: string): string {
    return JSON.stringify([kind, shownProject.toLowerCase(), deviceName, name]);
}
