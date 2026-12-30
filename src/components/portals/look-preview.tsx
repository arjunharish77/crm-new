import { fontStack, SHADOWS, type PortalTheme } from "@/lib/portals/style";

/** A small drawing of a look: a page with its own colours, fonts and corners. The only colours here are the portal's. */
export function LookPreview({ theme, className }: { theme: PortalTheme; className?: string }) {
    const { colors } = theme, heading = { fontFamily: fontStack(theme.headingFont), fontWeight: theme.headingWeight, color: colors.text };
    return (
        <span aria-hidden className={className} style={{ display: "block", background: colors.background, color: colors.text, fontFamily: fontStack(theme.bodyFont), overflow: "hidden" }}>
            <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "5px 8px", borderBottom: `1px solid ${colors.border}` }}>
                <span style={{ width: 22, height: 5, borderRadius: 3, background: colors.primary }} />
                <span style={{ display: "flex", gap: 4 }}>{[0, 1, 2].map((at) => <span key={at} style={{ width: 10, height: 3, borderRadius: 2, background: colors.muted, opacity: 0.6 }} />)}</span>
            </span>
            <span style={{ display: "block", padding: "8px 8px 6px" }}>
                <span style={{ ...heading, display: "block", fontSize: 12, lineHeight: 1.2 }}>Welcome</span>
                <span style={{ display: "block", width: "80%", height: 3, margin: "5px 0 3px", borderRadius: 2, background: colors.muted, opacity: 0.5 }} />
                <span style={{ display: "inline-block", marginTop: 4, padding: "3px 7px", fontSize: 8, lineHeight: 1.2, fontWeight: theme.buttons.weight, borderRadius: Math.min(theme.buttons.radius, 10), background: colors.primary, color: colors.onPrimary }}>Start</span>
            </span>
            <span style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 5, padding: "6px 8px 8px", background: colors.surface }}>
                {[colors.accent, colors.primary, colors.muted].map((color, at) => <span key={at} style={{ display: "block", height: 18, padding: 4, borderRadius: Math.min(theme.radius, 6), background: colors.background, border: `1px solid ${colors.border}`, boxShadow: SHADOWS[theme.shadow] }}><span style={{ display: "block", width: "60%", height: 3, borderRadius: 2, background: color }} /></span>)}
            </span>
        </span>
    );
}
