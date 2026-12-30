"use client";

import { createContext, useContext } from "react";

// What the builder tells the renderer. On a real page there is none. `openIds`: the selected block and everything
// around it, so the tab, question or slide that holds it is the one that shows.
export type BuilderView = { openIds: ReadonlySet<string> };
export const BuilderViewContext = createContext<BuilderView | null>(null);
export const useBuilderView = () => useContext(BuilderViewContext);
