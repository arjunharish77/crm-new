import { formatCount } from "@/lib/display/format";
import type { PlannedOptions } from "@/lib/new-options";
import { MOST_OPTIONS } from "@/lib/option-match";

/** The options an import would add to dropdowns that take new values by themselves. Nothing when it adds none. */
export function NewOptionsList({ fields }: { fields: PlannedOptions[] | undefined }) {
    if (!fields?.length) return null;
    return (
        <div data-preview-options className="min-w-0">
            <h3 className="text-sm font-medium">New options this import will add</h3>
            <ul className="mt-2 space-y-1.5 rounded-lg border p-3 text-sm">
                {fields.map((item) => (
                    <li key={item.field} className="break-words">
                        <span className="font-medium">{item.field}</span>{item.count ? <>: {item.values.join(", ")}{item.count > item.values.length ? ` and ${formatCount(item.count - item.values.length)} more` : ""}</> : null}
                        {item.full ? <span className="block text-xs text-muted-foreground">This dropdown {item.count ? "will then have" : "has"} {MOST_OPTIONS} options, the most it can have. Other new values are saved with their records but not added.</span> : null}
                    </li>
                ))}
            </ul>
        </div>
    );
}
