"use client";

/** Something went wrong on our side: said to the visitor without a word about what runs behind the page. */
export default function PortalSiteError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24, textAlign: "center", fontFamily: "system-ui, sans-serif", background: "#fff", color: "#1f2328" }}>
      <div><h1 style={{ fontSize: 22, fontWeight: 600, marginBottom: 8 }}>Something went wrong</h1><p>Please try again in a moment. What you had saved is safe.</p><button type="button" onClick={reset} style={{ marginTop: 16, minHeight: 44, padding: "0 20px", borderRadius: 8, border: "1px solid #888" }}>Try again</button></div>
    </main>
  );
}
