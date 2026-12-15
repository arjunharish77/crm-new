// Communications P2 WP-L: browser window events for record-scoped realtime. The notification stream
// (providers/notification-provider.tsx) dispatches them; open timelines listen and refetch through
// the normal, permission-checked API. `detail.refs` lists opaque record refs (realtime-record-refs.ts).
export const RECORD_INVALIDATED_EVENT = "crm:record-invalidated";
export const REALTIME_RESYNC_EVENT = "crm:realtime-resync";
