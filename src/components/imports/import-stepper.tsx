"use client";

import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { STEP_LABELS, WIZARD_STEPS, type WizardStep } from "./wizard-state";

// The wizard's step list: numbered, the current step marked (aria-current="step"), finished steps
// ticked. A step you may go to is a button; the rest are plain text. Wraps on narrow screens.
export function ImportStepper({ current, isAvailable, isDone, onGoTo }: {
    current: WizardStep;
    isAvailable: (step: WizardStep) => boolean;
    isDone: (step: WizardStep) => boolean;
    onGoTo: (step: WizardStep) => void;
}) {
    return (
        <nav aria-label="Import steps" className="min-w-0">
            <ol className="flex min-w-0 flex-wrap gap-2">
                {WIZARD_STEPS.map((step, index) => {
                    const isCurrent = step === current;
                    const done = !isCurrent && isDone(step);
                    const available = !isCurrent && isAvailable(step);
                    const content = (
                        <>
                            <span
                                aria-hidden
                                className={cn(
                                    "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium tabular-nums",
                                    isCurrent && "border-primary bg-primary text-primary-foreground",
                                    done && "border-primary text-primary",
                                    !isCurrent && !done && "border-border text-muted-foreground",
                                )}
                            >
                                {done ? <Check className="size-3.5" /> : index + 1}
                            </span>
                            <span className="min-w-0 truncate">{STEP_LABELS[step]}</span>
                            {done ? <span className="sr-only"> (done)</span> : null}
                        </>
                    );
                    return (
                        <li key={step} data-step={step} data-state={isCurrent ? "current" : done ? "done" : "todo"} className="min-w-0">
                            {available ? (
                                <button
                                    type="button"
                                    onClick={() => onGoTo(step)}
                                    className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                    {content}
                                </button>
                            ) : (
                                <span
                                    aria-current={isCurrent ? "step" : undefined}
                                    className={cn("flex min-w-0 items-center gap-2 px-2 py-1.5 text-sm", isCurrent ? "font-medium text-foreground" : "text-muted-foreground")}
                                >
                                    {content}
                                </span>
                            )}
                        </li>
                    );
                })}
            </ol>
        </nav>
    );
}
