import Link from "next/link";
import { Fragment } from "react";

export function HelpCrumbs({ items }: { items: Array<{ title: string; href: string }> }) {
  return (
    <nav aria-label="You are here" className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {items.map((item, index) => (
        <Fragment key={item.href}>
          {index ? <span aria-hidden>/</span> : null}
          <Link href={item.href} className="hover:text-foreground hover:underline">{item.title}</Link>
        </Fragment>
      ))}
    </nav>
  );
}
