"use client";

/* eslint-disable @next/next/no-img-element -- pictures come from the portal's own files, already in the right size; next/image has no loader for them */
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { Children, rootAttributes, type Block } from "./block-view";
import { useBuilderView } from "./builder-view";
import { usePortalSite } from "./context";
import { PortalIcon } from "./icons";
import { popupElementId } from "./link";

// Blocks somebody operates: tabs, questions, slider, gallery, pop-up, countdown. Everything is in the page from the
// start (search engines and people without scripts can read it) and works with the keyboard.

const titleOf = (panel: PortalNode) => String(panel.props.title ?? "");
const Empty = ({ node, text }: { node: PortalNode; text: string }) => <div className="p-drop-hint" data-empty={node.id}>{text}</div>;

const Tabs: Block = ({ node, root, editable }) => {
  const site = usePortalSite(), builder = useBuilderView(), base = useId(), panels = node.children ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const wanted = panels.find((panel) => builder?.openIds.has(panel.id))?.id;
  const [seen, setSeen] = useState(wanted);
  if (wanted !== seen) { setSeen(wanted); if (wanted) setChosen(wanted); }
  const current = panels.some((panel) => panel.id === chosen) ? chosen : panels[0]?.id;
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: KeyboardEvent, at: number) => {
    const forward = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
    const next = event.key === "ArrowRight" ? at + forward : event.key === "ArrowLeft" ? at - forward : event.key === "Home" ? 0 : event.key === "End" ? panels.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const to = (next + panels.length) % panels.length;
    setChosen(panels[to].id); buttons.current[to]?.focus();
  };
  if (!panels.length) return <div {...root}>{builder && editable ? <Empty node={node} text="Add a tab" /> : null}</div>;
  return (
    <div {...root}>
      <div role="tablist" className="p-tablist">
        {panels.map((panel, at) => (
          <button key={panel.id} ref={(element) => { buttons.current[at] = element; }} type="button" role="tab" className="p-tab" id={`${base}-t-${panel.id}`} aria-controls={`${base}-p-${panel.id}`} aria-selected={panel.id === current} tabIndex={panel.id === current ? 0 : -1} onClick={() => setChosen(panel.id)} onKeyDown={(event) => onKeyDown(event, at)}>
            {site.t(`${panel.id}.title`, titleOf(panel))}
          </button>
        ))}
      </div>
      {panels.map((panel) => (
        <div key={panel.id} {...rootAttributes(panel, !!builder, editable, "p-panel")} role="tabpanel" id={`${base}-p-${panel.id}`} aria-labelledby={`${base}-t-${panel.id}`} hidden={panel.id !== current} tabIndex={0}>
          <Children node={panel} editable={editable} />
        </div>
      ))}
    </div>
  );
};

const Accordion: Block = ({ node, props, root, editable }) => {
  const site = usePortalSite(), builder = useBuilderView(), panels = node.children ?? [];
  return (
    <div {...root}>
      {!panels.length && builder && editable ? <Empty node={node} text="Add a question" /> : null}
      {panels.map((panel, at) => (
        <details key={panel.id} open={(props.firstOpen && at === 0) || !!builder?.openIds.has(panel.id)}>
          <summary className="p-summary"><span>{site.t(`${panel.id}.title`, titleOf(panel))}</span><PortalIcon name="chevron-down" /></summary>
          <div className="p-accordion-body"><div {...rootAttributes(panel, !!builder, editable, "p-panel")}><Children node={panel} editable={editable} /></div></div>
        </details>
      ))}
    </div>
  );
};

const Slider: Block = ({ node, props, root, editable }) => {
  const site = usePortalSite(), builder = useBuilderView(), panels = node.children ?? [], track = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0), [atEnd, setAtEnd] = useState(false), [playing, setPlaying] = useState(false), [held, setHeld] = useState(false);
  const count = panels.length, seconds = Number(props.auto) || 0;
  const go = useCallback((to: number) => {
    const box = track.current, slide = box?.children[to] as HTMLElement | undefined;
    if (box && slide) box.scrollTo({ left: slide.offsetLeft - (box.children[0] as HTMLElement).offsetLeft });
  }, []);
  const look = useCallback(() => {
    const box = track.current;
    if (!box?.children.length) return;
    const start = Math.abs(box.scrollLeft), first = (box.children[0] as HTMLElement).offsetLeft;
    const places = [...box.children].map((slide) => Math.abs((slide as HTMLElement).offsetLeft - first));
    setAt(places.reduce((best, place, index) => Math.abs(place - start) < Math.abs(places[best] - start) ? index : best, 0));
    setAtEnd(start + box.clientWidth >= box.scrollWidth - 4);
  }, []);
  useEffect(() => { look(); }, [look, count, props.perView]);
  // Moves by itself only when nobody asked for less motion, and never while somebody is in it.
  useEffect(() => { setPlaying(seconds > 0 && !builder && !window.matchMedia("(prefers-reduced-motion: reduce)").matches); }, [seconds, builder]);
  useEffect(() => {
    if (!playing || held || count < 2) return;
    const timer = setInterval(() => { if (!document.hidden) go(atEnd ? 0 : at + 1); }, seconds * 1000);
    return () => clearInterval(timer);
  }, [playing, held, count, go, at, atEnd, seconds]);
  const wanted = panels.findIndex((panel) => builder?.openIds.has(panel.id));
  useEffect(() => { if (wanted >= 0) go(wanted); }, [wanted, go]);
  if (!count) return <div {...root}>{builder && editable ? <Empty node={node} text="Add a slide" /> : null}</div>;
  return (
    <div {...root} role="group" aria-roledescription={site.t("ui.slider", "slider")} onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setHeld(false); }}>
      <div ref={track} className="p-slides" data-per={props.perView} style={{ "--per": props.perView } as CSSProperties} tabIndex={0} onScroll={look} aria-live={playing ? "off" : "polite"} aria-label={site.t("ui.slides", "Slides")}>
        {panels.map((panel, index) => (
          <div key={panel.id} role="group" aria-label={`${index + 1} / ${count}: ${site.t(`${panel.id}.title`, titleOf(panel))}`}>
            <div {...rootAttributes(panel, !!builder, editable, "p-panel")}><Children node={panel} editable={editable} /></div>
          </div>
        ))}
      </div>
      {count > 1 ? (
        <div className="p-slider-bar">
          <button type="button" className="p-icon-button" aria-label={site.t("ui.previous", "Previous")} disabled={at === 0} onClick={() => go(at - 1)}><PortalIcon name="arrow-left" /></button>
          <span className="p-small p-muted" aria-hidden="true">{at + 1} / {count}</span>
          <button type="button" className="p-icon-button" aria-label={site.t("ui.next", "Next")} disabled={atEnd} onClick={() => go(at + 1)}><PortalIcon name="arrow-right" /></button>
          {seconds > 0 ? <button type="button" className="p-button" data-look="soft" data-size="small" onClick={() => setPlaying((now) => !now)}>{playing ? site.t("ui.pause", "Pause") : site.t("ui.play", "Play")}</button> : null}
        </div>
      ) : null}
    </div>
  );
};

/** Closes a window when somebody presses beside it. */
const closeOutside = (box: RefObject<HTMLDialogElement | null>) => (event: { target: EventTarget }) => { if (event.target === box.current) box.current?.close(); };

const Gallery: Block = ({ node, props, root, editable }) => {
  const site = usePortalSite(), items: Array<{ id: string; assetId: string; alt: string; caption?: string }> = props.items;
  const box = useRef<HTMLDialogElement>(null), [open, setOpen] = useState(0), shown = items[Math.min(open, items.length - 1)];
  const words = (item: (typeof items)[number]) => ({ alt: site.t(`${node.id}.items.${item.id}.alt`, item.alt), caption: item.caption ? site.t(`${node.id}.items.${item.id}.caption`, item.caption) : "" });
  const move = (step: number) => setOpen((now) => (now + step + items.length) % items.length);
  if (!items.length) return site.isReal ? null : <div {...root}><div className="p-placeholder" style={{ gridColumn: "1 / -1" }}><PortalIcon name="image" size={28} /><span>Add pictures</span></div></div>;
  return (
    <>
      <div {...root} data-cols={props.columns} style={{ "--cols": props.columns } as CSSProperties}>
        {items.map((item, at) => {
          const { alt, caption } = words(item);
          return (
            <figure key={item.id}>
              <button type="button" className="p-gallery-open" aria-haspopup="dialog" aria-label={`${site.t("ui.openPicture", "Open the picture")}${alt ? `: ${alt}` : ""}`} onClick={() => { setOpen(at); if (site.mode !== "builder") box.current?.showModal(); }}>
                <img src={site.assetHref(item.assetId)} alt="" loading="lazy" decoding="async" />
              </button>
              {caption ? <figcaption>{caption}</figcaption> : null}
            </figure>
          );
        })}
      </div>
      <dialog ref={box} className="p-dialog p-lightbox" aria-label={site.t("ui.pictures", "Pictures")} onClick={closeOutside(box)} onKeyDown={(event) => { if (event.key === "ArrowRight") move(1); if (event.key === "ArrowLeft") move(-1); }}>
        <div className="p-dialog-in">
          <div className="p-lightbox-bar"><span className="p-small" aria-live="polite">{Math.min(open, items.length - 1) + 1} / {items.length}</span><button type="button" className="p-icon-button" aria-label={site.t("ui.close", "Close")} onClick={() => box.current?.close()}><PortalIcon name="x" /></button></div>
          <figure><img src={site.assetHref(shown.assetId)} alt={words(shown).alt} loading="lazy" />{words(shown).caption ? <figcaption>{words(shown).caption}</figcaption> : null}</figure>
          {items.length > 1 ? <div className="p-lightbox-bar"><button type="button" className="p-icon-button" aria-label={site.t("ui.previous", "Previous")} onClick={() => move(-1)}><PortalIcon name="arrow-left" /></button><button type="button" className="p-icon-button" aria-label={site.t("ui.next", "Next")} onClick={() => move(1)}><PortalIcon name="arrow-right" /></button></div> : null}
        </div>
      </dialog>
    </>
  );
};

const Popup: Block = ({ node, props, root, editable }) => {
  const site = usePortalSite(), box = useRef<HTMLDialogElement>(null), heading = useId(), title = site.t(`${node.id}.title`, props.title);
  // The builder shows it where it stands, as a sketch; on the page it only exists once it is opened.
  if (site.mode === "builder") return <div {...root} className={`${root.className} p-popup-sketch`}><span className="p-small p-muted">Pop-up: opens from a button</span><strong className="p-title">{title}</strong><Children node={node} editable={editable} /></div>;
  return (
    <dialog {...root} ref={box} id={popupElementId(node.id)} className={`${root.className} p-dialog`} data-size={props.size} aria-labelledby={heading} onClick={closeOutside(box)}>
      <div className="p-dialog-in">
        <div className="p-dialog-head"><h2 id={heading} className="p-title">{title}</h2><button type="button" className="p-icon-button" aria-label={site.t("ui.close", "Close")} onClick={() => box.current?.close()}><PortalIcon name="x" /></button></div>
        <Children node={node} editable={editable} />
      </div>
    </dialog>
  );
};

const Countdown: Block = ({ node, props, root }) => {
  const site = usePortalSite(), until = props.until ? Date.parse(props.until) : NaN;
  // The server can't know the visitor's clock: the numbers come in once the page is there.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => { setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  if (Number.isNaN(until)) return site.isReal ? null : <div {...root}><div className="p-placeholder">Choose a day</div></div>;
  if (now !== null && now >= until) return <div {...root}><strong>{site.t(`${node.id}.done`, props.done)}</strong></div>;
  const left = now === null ? null : Math.floor((until - now) / 1000);
  const parts = [["days", "days", left === null ? null : Math.floor(left / 86400)], ["hours", "hours", left === null ? null : Math.floor(left / 3600) % 24], ["minutes", "minutes", left === null ? null : Math.floor(left / 60) % 60], ["seconds", "seconds", left === null ? null : left % 60]] as const;
  return <div {...root} role="timer" aria-live="off">{parts.map(([key, words, value]) => <span key={key} className="p-countdown-part"><strong>{value ?? "–"}</strong><span>{site.t(`ui.${key}`, words)}</span></span>)}</div>;
};

export const WIDGET_BLOCKS: Record<string, Block> = { tabs: Tabs, accordion: Accordion, slider: Slider, gallery: Gallery, popup: Popup, countdown: Countdown };
