"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ClipboardPaste, Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { nodeColor } from "@/components/automation/node-colors";
import type { AutomationBuilder } from "./use-automation-builder";
import { groupSteps } from "./step-groups";

const ITEM_CLASS = "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

// "Add automation step": a search box, then the steps this trigger allows under short headings,
// in two columns so the window doesn't need a long scroll. Keyboard: type to search, Down and Up
// move through the steps, Enter in the search box adds the first step shown.
export function AddStepDialog({ s }: { s: AutomationBuilder }) {
    const { addAfterNodeId, setAddAfterNodeId, clonedNodeData, addNode, pasteClonedNode, triggerScopeLabel, availableNodeTypes } = s;
    const open = Boolean(addAfterNodeId);
    const [search, setSearch] = useState("");
    const searchRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);

    // A fresh search each time, with the cursor in the box (after the window has taken focus).
    useEffect(() => {
        if (!open) return;
        setSearch("");
        const timer = window.setTimeout(() => searchRef.current?.focus(), 0);
        return () => window.clearTimeout(timer);
    }, [open]);

    const groups = groupSteps(availableNodeTypes, search);
    const firstStep = groups[0]?.steps[0];

    const items = () => Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-step]") ?? []);

    const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "ArrowDown") {
            event.preventDefault();
            items()[0]?.focus();
        } else if (event.key === "Enter" && search.trim() && firstStep) {
            event.preventDefault();
            addNode(firstStep.type, addAfterNodeId);
        }
    };

    const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const all = items();
        const index = all.indexOf(document.activeElement as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        if (event.key === "ArrowUp" && index === 0) searchRef.current?.focus();
        else if (event.key === "ArrowUp") all[index - 1]?.focus();
        else if (event.key === "ArrowDown") all[Math.min(index + 1, all.length - 1)]?.focus();
        else if (event.key === "Home") all[0]?.focus();
        else all[all.length - 1]?.focus();
    };

    return (
        <StandardDialog
            open={open}
            onClose={() => setAddAfterNodeId(null)}
            title="Add automation step"
            subtitle={`Trigger: ${triggerScopeLabel}. Only steps that work with it are shown.`}
            maxWidth="sm"
        >
            <div className="space-y-2">
                <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <Input
                        ref={searchRef}
                        type="search"
                        aria-label="Search steps"
                        aria-describedby="add-step-keys"
                        placeholder="Search steps"
                        className="pl-8"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        onKeyDown={onSearchKeyDown}
                    />
                    <p id="add-step-keys" className="sr-only">Press the Down arrow to move through the steps. Press Enter to add the first step shown.</p>
                </div>

                <div ref={listRef} onKeyDown={onListKeyDown} className="space-y-2">
                    {clonedNodeData && (
                        <button
                            type="button"
                            data-step
                            onClick={() => pasteClonedNode(addAfterNodeId)}
                            className={`${ITEM_CLASS} bg-primary/[0.06] hover:bg-primary/10`}
                        >
                            <ClipboardPaste className="size-4 shrink-0 text-primary" aria-hidden />
                            <span className="min-w-0 truncate">Paste {clonedNodeData.label || "copied step"}</span>
                        </button>
                    )}

                    {groups.length === 0 ? (
                        <p role="status" className="px-2 py-3 text-sm text-muted-foreground">No steps match that search.</p>
                    ) : (
                        <div className="gap-x-4 sm:columns-2">
                            {groups.map((group) => (
                                <section key={group.id} aria-labelledby={`add-step-group-${group.id}`} className="mb-2 break-inside-avoid">
                                    <h3 id={`add-step-group-${group.id}`} className="px-2 pb-0.5 pt-1 text-xs font-semibold text-muted-foreground">{group.title}</h3>
                                    <ul>
                                        {group.steps.map((nodeType) => {
                                            const Icon = nodeType.icon;
                                            return (
                                                <li key={nodeType.type}>
                                                    <button type="button" data-step onClick={() => addNode(nodeType.type, addAfterNodeId)} className={ITEM_CLASS}>
                                                        <Icon className="size-4 shrink-0" style={{ color: nodeColor(nodeType.type) }} aria-hidden />
                                                        <span className="min-w-0 truncate">{nodeType.label}</span>
                                                    </button>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </section>
                            ))}
                        </div>
                    )}
                </div>
            </div>
        </StandardDialog>
    );
}
