// When somebody last pressed Back or Forward in this tab. The screens that go back to their old place ask it.
//
// instrumentation-client.ts loads this before the app starts. Next listens to the same event and may draw the whole page
// before the next listener has its turn, when everything the page shows is still in memory. A window calls its listeners
// in the order they were added (`capture` changes nothing there), so ours has to be the first one.
let wentBackAt = -Infinity;
if (typeof window !== "undefined") window.addEventListener("popstate", () => { wentBackAt = Date.now(); });

export const sinceWentBack = () => Date.now() - wentBackAt;
