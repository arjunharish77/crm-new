"use client";

import { useRef } from "react";
import { Maximize2, X } from "lucide-react";

// A screenshot in a frame of its own, with its number and what it shows underneath, so it can't be taken for
// part of the page. Its place is kept while it loads, and a click shows it as large as the window allows.
export function HelpPicture({ src, alt, width, height, number }: { src: string; alt: string; width: number; height: number; number?: number }) {
  const large = useRef<HTMLDialogElement>(null);
  // Taken at twice the size, so text stays sharp. In the text a picture stays small enough to see the steps
  // around it; a click shows it large.
  const realWidth = Math.round(width / 2);
  const shownWidth = Math.round(Math.min(realWidth, 560, (360 * width) / height));
  return (
    <figure className="overflow-hidden rounded-lg border break-inside-avoid">
      <button type="button" onClick={() => large.current?.showModal()} aria-label={`Enlarge the picture: ${alt}`} className="group/picture relative flex w-full cursor-zoom-in justify-center bg-muted p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        {/* eslint-disable-next-line @next/next/no-img-element -- a ready-made picture of the right size */}
        <img src={src} alt={alt} width={shownWidth} height={Math.round((shownWidth * height) / width)} loading="lazy" decoding="async" className="h-auto max-w-full rounded-md border border-border-strong bg-white" />
        <span aria-hidden className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-md border bg-card text-muted-foreground group-hover/picture:text-foreground print:hidden"><Maximize2 className="size-3.5" /></span>
      </button>
      <figcaption className="border-t px-3 py-2 text-[13px] leading-5 text-muted-foreground"><span className="font-semibold text-foreground">{number ? `Picture ${number}` : "Picture"}</span><span aria-hidden> · </span>{alt}</figcaption>
      <dialog ref={large} aria-label={alt} onClick={() => large.current?.close()} className="m-auto max-h-[94vh] max-w-[96vw] cursor-zoom-out overflow-auto rounded-lg border bg-white p-0 backdrop:bg-black/70">
        <button type="button" aria-label="Close" className="sticky left-full top-2 z-10 mr-2 flex size-8 items-center justify-center rounded-full border bg-white text-black shadow"><X aria-hidden className="size-4" /></button>
        {/* On a phone it opens at its real size and scrolls; made to fit, it would be as small as before. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt="" width={width} height={height} loading="lazy" style={{ "--real-width": `${realWidth}px` } as React.CSSProperties} className="-mt-8 h-auto max-md:w-[min(900px,var(--real-width))] max-md:max-w-none md:max-w-full" />
      </dialog>
    </figure>
  );
}
