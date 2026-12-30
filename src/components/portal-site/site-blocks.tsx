"use client";

/* eslint-disable @next/next/no-img-element -- pictures come from the portal's own files, already in the right size; next/image has no loader for them */
import { useEffect, useId, useRef, useState } from "react";
import type { PortalMenuItem } from "@/lib/portals/document";
import { languageName } from "@/lib/portals/text";
import { BlockView, type Block } from "./block-view";
import { usePortalSite } from "./context";
import { PortalIcon } from "./icons";
import { PortalLink } from "./link";

const Logo: Block = ({ node, props, root }) => {
  const site = usePortalSite(), picture = props.assetId ?? site.document.site.logoId;
  const home = site.document.pages.find((page) => page.path === ""), name = props.text ? site.t(`${node.id}.text`, props.text) : site.t("site.title", site.document.site.title);
  return <a {...root} href={home ? site.pageHref(home.id) : `${site.base}/`}>{picture ? <img src={site.assetHref(picture)} alt={name} style={{ blockSize: props.height }} decoding="async" /> : <span>{name}</span>}</a>;
};

type Leaf = Omit<PortalMenuItem, "items">;
const Menu: Block = ({ props, root }) => {
  const site = usePortalSite(), id = useId(), box = useRef<HTMLElement>(null), toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [below, setBelow] = useState<string | null>(null);
  const shows = (item: Leaf) => site.mode === "builder" || item.show === "always" || (item.show === "signed_in") === !!site.account;
  const items = site.document.menus[props.menu as "header" | "footer" | "account"].filter(shows), folds = props.look === "row" && props.menu !== "footer";
  const active = open || below !== null;
  useEffect(() => {
    if (!active) return;
    const close = () => { setOpen(false); setBelow(null); };
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { close(); toggle.current?.focus(); } };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [active]);
  if (!items.length) return site.mode === "builder" ? <nav {...root}><span className="p-muted p-small">This menu is empty</span></nav> : null;
  const name = props.menu === "footer" ? site.t("ui.footerMenu", "More pages") : props.menu === "account" ? site.t("ui.accountMenu", "My pages") : site.t("ui.menu", "Menu");
  return (
    <nav {...root} ref={box} aria-label={name} data-look={props.look} data-folds={folds ? "" : undefined} data-open={open ? "" : undefined}>
      {folds ? <button ref={toggle} type="button" className="p-icon-button p-menu-toggle" aria-expanded={open} aria-controls={id} aria-label={name} onClick={() => setOpen((now) => !now)}>{open ? <PortalIcon name="x" size={24} /> : <MenuLines />}</button> : null}
      <ul id={id} className="p-menu-list" onClick={(event) => { if ((event.target as Element).closest("a")) { setOpen(false); setBelow(null); } }}>
        {items.map((item) => {
          const label = site.t(`menu:${item.id}.label`, item.label), inner = (item.items ?? []).filter(shows);
          return (
            <li key={item.id}>
              <PortalLink link={item.link} className="p-menu-link">{label}</PortalLink>
              {inner.length ? (
                <>
                  <button type="button" className="p-menu-link" aria-expanded={below === item.id} aria-controls={`${id}-${item.id}`} aria-label={`${site.t("ui.moreOf", "More")}: ${label}`} onClick={() => setBelow((now) => now === item.id ? null : item.id)}><PortalIcon name="chevron-down" size={18} /></button>
                  <div className="p-submenu" id={`${id}-${item.id}`} hidden={below !== item.id}><ul>{inner.map((entry) => <li key={entry.id}><PortalLink link={entry.link} className="p-menu-link">{site.t(`menu:${entry.id}.label`, entry.label)}</PortalLink></li>)}</ul></div>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
    </nav>
  );
};
const MenuLines = () => <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>;

/** The chosen language goes into the address as ?lang=; the server answers in it and remembers it. */
const LanguageSwitch: Block = ({ root }) => {
  const site = usePortalSite(), { main, others } = site.document.languages;
  if (!others.length) return site.mode === "builder" ? <span {...root} title={`Shows once there is a language besides ${languageName(main)}`}><span className="p-muted"><PortalIcon name="globe" size={22} /></span></span> : null;
  return (
    <span {...root} className={`${root.className} p-language-box`}>
      <PortalIcon name="globe" size={22} />
      <select className="p-input p-language" value={site.language} aria-label={site.t("ui.language", "Language")} onChange={(event) => { if (site.mode === "builder") return; const next = new URL(window.location.href); next.searchParams.set("lang", event.target.value); window.location.assign(next); }}>
        {[main, ...others].map((code) => <option key={code} value={code} lang={code}>{languageName(code)}</option>)}
      </select>
    </span>
  );
};

const NETWORKS: Record<string, { name: string; path: string }> = {
  facebook: { name: "Facebook", path: "M14 21v-7.5h2.7l.5-3.3H14V8.1c0-1 .4-1.7 1.8-1.7h1.6V3.5c-.4-.1-1.3-.2-2.3-.2-2.6 0-4.2 1.5-4.2 4.3v2.6H8.1v3.3h2.8V21z" },
  linkedin: { name: "LinkedIn", path: "M5.2 3.5a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8zM3.6 8.8h3.2V20.5H3.6zM9 8.8h3.1v1.6c.5-.9 1.6-1.9 3.4-1.9 3.3 0 4.5 2 4.5 5v7h-3.2v-6.3c0-1.7-.4-2.9-2-2.9-1.7 0-2.6 1.2-2.6 2.9v6.3H9z" },
  x: { name: "X", path: "M3.5 3.5h5l4 5.6 4.9-5.6h2.3l-6.1 7 6.9 10h-5l-4.4-6.2-5.4 6.2H3.4l6.6-7.6zm3.3 1.7 9.6 13.6h1.5L8.3 5.2z" },
  youtube: { name: "YouTube", path: "M21.6 7.6a2.6 2.6 0 0 0-1.8-1.9C18.2 5.3 12 5.3 12 5.3s-6.2 0-7.8.4a2.6 2.6 0 0 0-1.8 1.9C2 9.2 2 12 2 12s0 2.8.4 4.4a2.6 2.6 0 0 0 1.8 1.9c1.6.4 7.8.4 7.8.4s6.2 0 7.8-.4a2.6 2.6 0 0 0 1.8-1.9c.4-1.6.4-4.4.4-4.4s0-2.8-.4-4.4zM10 15V9l5.2 3z" },
};
const NAMES: Record<string, string> = { instagram: "Instagram", whatsapp: "WhatsApp", website: "Website" };
const SocialLinks: Block = ({ props, root }) => {
  const site = usePortalSite(), items: Array<{ id: string; network: string; url: string }> = props.items;
  if (!items.length) return site.isReal ? null : <div {...root}><span className="p-muted p-small">Add your social pages</span></div>;
  return (
    <div {...root} className={`${root.className} p-social`}>
      {items.map((item) => {
        const known = NETWORKS[item.network];
        return (
          <a key={item.id} href={item.url} target="_blank" rel="noopener noreferrer" aria-label={`${known?.name ?? NAMES[item.network] ?? item.network} ${site.t("ui.newTab", "(opens in a new tab)")}`}>
            {known ? <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={known.path} /></svg>
              : item.network === "instagram" ? <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="5" /><circle cx="12" cy="12" r="4" /><circle cx="17" cy="7" r=".6" fill="currentColor" /></svg>
                : <PortalIcon name={item.network === "whatsapp" ? "message-circle" : "globe"} size={22} />}
          </a>
        );
      })}
    </div>
  );
};

/** Shows a shared part. In the builder it is one block: what is in it is changed in the part itself. */
const Part: Block = ({ props, root }) => {
  const site = usePortalSite(), part = site.document.parts.find((entry) => entry.id === props.partId);
  if (!part) return site.isReal ? null : <div {...root}><div className="p-placeholder">This shared part isn&apos;t there any more</div></div>;
  return <div {...root} className={`${root.className}${part.node.type === "section" ? " p-part-band" : ""}`}><BlockView node={part.node} editable={false} /></div>;
};

export const SITE_BLOCKS: Record<string, Block> = { logo: Logo, menu: Menu, languageSwitch: LanguageSwitch, socialLinks: SocialLinks, part: Part };
