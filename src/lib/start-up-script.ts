// Runs in the <head> of every page (app/layout.tsx) and does something only in these areas.
const AREAS = "dashboard|platform-admin";

/**
 * Before anything is drawn: asks for the start of the page early (start-up.ts takes the answer), and says how wide the
 * menu will be, so that the waiting frame has the width the menu gets (dashboard-layout.tsx).
 */
export const START_UP_SCRIPT = `try {
  if (/^\\/(${AREAS})(\\/|$)/.test(location.pathname)) {
    var open = null;
    try { open = localStorage.getItem('sidebar-open'); } catch (e) {}
    document.documentElement.setAttribute('data-menu', (open === null ? innerWidth >= 1200 : open === 'true') ? 'open' : 'rail');
    window.__startUp = { at: Date.now(), response: fetch('/api/start-up', { credentials: 'same-origin' }) };
    window.__startUp.response.catch(function () {});
  }
} catch (e) {}`;
