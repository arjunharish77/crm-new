import { formatCount } from "@/lib/display/format";
import { typedDateHint } from "@/lib/typed-date";
import type { DateColumnPreview } from "./import-mapping";

/** The columns mapped to a date, with their first values as they will be read. Nothing when there are none. */
export function DatePreview({ dates }: { dates: DateColumnPreview[] }) {
    if (!dates.length) return null;
    return (
        <div data-preview-dates className="min-w-0">
            <h3 className="text-sm font-medium">How dates will be read</h3>
            <ul className="mt-2 space-y-1.5 rounded-lg border p-3 text-sm">
                {dates.map((column) => (
                    <li key={column.header} className="break-words">
                        <span className="font-medium">{column.label}</span> <span className="text-muted-foreground">(column “{column.header}”)</span>:{" "}
                        {column.samples.map((sample, index) => (
                            <span key={sample.typed} className={sample.read ? "tabular-nums" : "tabular-nums text-destructive"}>
                                {index > 0 ? <span className="text-muted-foreground">; </span> : null}{sample.typed} → {sample.read ?? "can’t be read"}
                            </span>
                        ))}
                        {column.refused > 0 ? (
                            <span className="block text-xs text-destructive">
                                {formatCount(column.refused)} {column.refused === 1 ? "value" : "values"} in this column can’t be read as a date. {typedDateHint()}
                            </span>
                        ) : null}
                    </li>
                ))}
            </ul>
            <p className="mt-2 text-xs text-muted-foreground">A date written in numbers is read day first, as the CRM shows dates: 05/01/2027 is 5 January 2027.</p>
        </div>
    );
}
