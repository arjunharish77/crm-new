/** "Chrome on Windows", from a browser's user agent. */
export function describeDevice(userAgent: string | null | undefined): string {
    if (!userAgent) return "Unknown device";
    // Edge and Opera also say "Chrome", and Chrome also says "Safari", so the order matters.
    const browser = /edg(e|a|ios)?\//i.test(userAgent) ? "Edge"
        : /opr\/|opera/i.test(userAgent) ? "Opera"
            : /firefox|fxios/i.test(userAgent) ? "Firefox"
                : /chrome|crios/i.test(userAgent) ? "Chrome"
                    : /safari/i.test(userAgent) ? "Safari" : "Browser";
    const system = /iphone/i.test(userAgent) ? "iPhone" : /ipad/i.test(userAgent) ? "iPad" : /android/i.test(userAgent) ? "Android"
        : /windows/i.test(userAgent) ? "Windows" : /mac os/i.test(userAgent) ? "Mac" : /cros/i.test(userAgent) ? "ChromeOS" : /linux/i.test(userAgent) ? "Linux" : null;
    return system ? `${browser} on ${system}` : browser;
}
