'use client';

import * as React from 'react';
import { ThemeProvider as NextThemesProvider } from 'next-themes';

export default function ThemeRegistry({ children }: { children: React.ReactNode }) {
    return (
        <NextThemesProvider
            attribute="class" defaultTheme="light" enableSystem disableTransitionOnChange
            // Its script only works in a page that comes from the server. Moving from one area to another puts it on the
            // page in the browser, where React warns about a script unless it is marked as plain data.
            scriptProps={typeof window === 'undefined' ? undefined : { type: 'application/json' }}
        >
            {children}
        </NextThemesProvider>
    );
}
