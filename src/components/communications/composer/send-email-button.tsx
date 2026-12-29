"use client";

import { useId } from "react";
import { Mail } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// Record email composer (piece 2): the "Email" action. When the record can't be emailed (no
// address, Do not Email, suppressed) the button stays focusable but disabled (aria-disabled), the
// reason is its accessible description and tooltip, and a tap says it again: never a silent no-op.
// `variant`: "header" (record header quick actions) or "bar" (the phone bottom action bar).

export type SendEmailButtonProps = {
  blockedReason: string | null;
  loading?: boolean;
  onOpen: () => Promise<string | null> | void;
  variant?: "header" | "bar";
  /** The button's words, where "Email" alone doesn't say what is sent (a case's answer). */
  label?: string;
  /** The one thing to do here: a filled button, not an outlined one. */
  main?: boolean;
};

export function SendEmailButton({ blockedReason, loading = false, onOpen, variant = "header", label = "Email", main = false }: SendEmailButtonProps) {
  const reasonId = useId();
  const disabled = !!blockedReason;
  const click = async () => {
    if (disabled) {
      toast.info(blockedReason);
      return;
    }
    const reason = await onOpen();
    if (reason) toast.info(reason);
  };
  const content = variant === "bar"
    ? <><Mail className="size-5" aria-hidden />{label}</>
    : <><Mail className="size-4" aria-hidden />{label}</>;
  const button = variant === "bar" ? (
    <button
      type="button"
      onClick={click}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled ? reasonId : undefined}
      aria-busy={loading || undefined}
      data-send-email={disabled ? "blocked" : "ready"}
      className={cn("flex flex-col min-w-11 items-center gap-0.5 px-1 py-1 text-xs", disabled && "opacity-50")}
    >
      {content}
    </button>
  ) : (
    <Button
      type="button"
      size="sm"
      variant={main ? "default" : "outline"}
      onClick={click}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled ? reasonId : undefined}
      aria-busy={loading || undefined}
      data-send-email={disabled ? "blocked" : "ready"}
      className={cn(disabled && "cursor-not-allowed opacity-50", disabled && !main && "hover:bg-background")}
    >
      {content}
    </Button>
  );
  if (!disabled) return button;
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent className="max-w-xs">{blockedReason}</TooltipContent>
      </Tooltip>
      <span id={reasonId} className="sr-only">{blockedReason}</span>
    </>
  );
}
