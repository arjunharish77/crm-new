"use client";

/* eslint-disable @next/next/no-img-element -- pictures come from the portal's own files, already in the right size; next/image has no loader for them */
import { createElement, useMemo } from "react";
import { cleanPortalHtml, portalHtmlAssets } from "@/lib/portals/html";
import type { Block } from "./block-view";
import { usePortalSite } from "./context";
import { PortalIcon } from "./icons";
import { PortalLink } from "./link";

// Words, pictures and other plain blocks. The keys of site.t are the ones listed in src/lib/portals/text.ts.

const Heading: Block = ({ node, props, root }) => {
  const site = usePortalSite();
  return createElement(`h${props.level}`, { ...root, "data-size": props.looksLike ?? props.level }, site.t(`${node.id}.text`, props.text));
};
const Text: Block = ({ node, props, root }) => {
  const html = usePortalSite().t(`${node.id}.html`, props.html);
  const clean = useMemo(() => cleanPortalHtml(html, "text"), [html]);
  return <div {...root} dangerouslySetInnerHTML={{ __html: clean }} />;
};
const Html: Block = ({ node, props, root }) => {
  const site = usePortalSite(), html = site.t(`${node.id}.html`, props.html), { assetHref } = site;
  const clean = useMemo(() => portalHtmlAssets(cleanPortalHtml(html, "html"), assetHref), [html, assetHref]);
  return <div {...root} dangerouslySetInnerHTML={{ __html: clean }} />;
};

const Picture: Block = ({ node, props, root, eager }) => {
  const site = usePortalSite();
  if (!props.assetId) return site.isReal ? null : <figure {...root}><div className="p-placeholder"><PortalIcon name="image" size={28} /><span>Choose a picture</span></div></figure>;
  const alt = props.decorative ? "" : site.t(`${node.id}.alt`, props.alt), caption = props.caption ? site.t(`${node.id}.caption`, props.caption) : "";
  const picture = <img src={site.assetHref(props.assetId)} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" />;
  return (
    <figure {...root}>
      {props.link ? <PortalLink link={props.link} {...(alt ? {} : { "aria-label": caption || site.t("ui.open", "Open") })}>{picture}</PortalLink> : picture}
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
};

/** The film opens on its own site in a new tab: this page loads nothing from there. */
const Video: Block = ({ node, props, root }) => {
  const site = usePortalSite(), title = site.t(`${node.id}.title`, props.title);
  const inside = (
    <>
      {props.posterId ? <img src={site.assetHref(props.posterId)} alt="" loading="lazy" decoding="async" /> : null}
      <span className="p-video-play"><PortalIcon name="play" size={30} /></span>
      <span className="p-video-title"><span className="p-hidden-text">{site.t("ui.playVideo", "Play the video:")} </span>{title}<span className="p-hidden-text"> {site.t("ui.newTab", "(opens in a new tab)")}</span></span>
    </>
  );
  return props.url ? <a {...root} href={props.url} target="_blank" rel="noopener noreferrer">{inside}</a> : site.isReal ? null : <div {...root}>{inside}</div>;
};

const Button: Block = ({ node, props, root }) => {
  const site = usePortalSite();
  const icon = props.icon ? <PortalIcon name={props.icon} /> : null;
  return (
    <PortalLink {...root} link={props.link} data-look={props.look} data-tone={props.tone} data-full={props.full ? "" : undefined}>
      {props.iconAt === "start" ? icon : null}<span>{site.t(`${node.id}.text`, props.text)}</span>{props.iconAt === "end" ? icon : null}
    </PortalLink>
  );
};

const Icon: Block = ({ node, props, root }) => {
  const site = usePortalSite();
  return <span {...root}><PortalIcon name={props.name} size={props.size} label={props.label ? site.t(`${node.id}.label`, props.label) : undefined} /></span>;
};

const List: Block = ({ node, props, root }) => {
  const site = usePortalSite();
  return createElement(props.look === "number" ? "ol" : "ul", { ...root, "data-look": props.look }, props.items.map((item: { id: string; text: string }) => (
    <li key={item.id}>
      <span className="p-list-mark" aria-hidden="true">{props.look === "check" ? <PortalIcon name="check" /> : props.look === "arrow" ? <PortalIcon name="arrow-right" /> : null}</span>
      <span>{site.t(`${node.id}.items.${item.id}.text`, item.text)}</span>
    </li>
  )));
};

const Table: Block = ({ node, props, root }) => {
  const site = usePortalSite(), caption = props.caption ? site.t(`${node.id}.caption`, props.caption) : "";
  const rows: Array<{ id: string; cells: string[] }> = props.rows, wide = Math.max(...rows.map((row) => row.cells.length));
  const words = (row: { id: string; cells: string[] }, at: number) => row.cells[at] ? site.t(`${node.id}.rows.${row.id}.${at}`, row.cells[at]) : "";
  const cells = Array.from({ length: wide }, (_, at) => at);
  return (
    <div {...root} className={`${root.className} p-table-scroll`} role="region" tabIndex={0} aria-label={caption || site.t("ui.table", "Table")}>
      <table className="p-table">
        {caption ? <caption>{caption}</caption> : null}
        {props.header ? <thead><tr>{cells.map((at) => { const text = words(rows[0], at); return text ? <th key={at} scope="col">{text}</th> : <td key={at} />; })}</tr></thead> : null}
        <tbody>{rows.slice(props.header ? 1 : 0).map((row) => <tr key={row.id}>{cells.map((at) => <td key={at}>{words(row, at)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
};

const Testimonials: Block = ({ node, props, root }) => {
  const site = usePortalSite();
  return (
    <div {...root} data-cols={props.columns} style={{ "--cols": props.columns } as React.CSSProperties}>
      {props.items.map((item: { id: string; quote: string; name: string; role?: string; assetId?: string }) => (
        <figure key={item.id}>
          <blockquote>{site.t(`${node.id}.items.${item.id}.quote`, item.quote)}</blockquote>
          <figcaption>
            {item.assetId ? <img src={site.assetHref(item.assetId)} alt="" loading="lazy" decoding="async" width={44} height={44} /> : null}
            <span><strong>{item.name}</strong>{item.role ? <><br /><span className="p-muted p-small">{site.t(`${node.id}.items.${item.id}.role`, item.role)}</span></> : null}</span>
          </figcaption>
        </figure>
      ))}
    </div>
  );
};

const Stats: Block = ({ node, props, root }) => {
  const site = usePortalSite();
  return <dl {...root}>{props.items.map((item: { id: string; value: string; label: string }) => <div key={item.id}><dt>{site.t(`${node.id}.items.${item.id}.label`, item.label)}</dt><dd>{site.t(`${node.id}.items.${item.id}.value`, item.value)}</dd></div>)}</dl>;
};

const Place: Block = ({ node, props, root }) => {
  const site = usePortalSite(), place = site.t(`${node.id}.place`, props.place), address = props.address ? site.t(`${node.id}.address`, props.address) : "";
  return (
    <a {...root} href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([props.place, props.address].filter(Boolean).join(", "))}`} target="_blank" rel="noopener noreferrer">
      {props.assetId ? <img src={site.assetHref(props.assetId)} alt="" loading="lazy" decoding="async" /> : null}
      <span className="p-map-words"><PortalIcon name="map-pin" size={22} /><span><strong>{place}</strong>{address ? <><br /><span className="p-muted">{address}</span></> : null}<br /><span className="p-small">{site.t("ui.openMap", "Open the map")}</span><span className="p-hidden-text"> {site.t("ui.newTab", "(opens in a new tab)")}</span></span></span>
    </a>
  );
};

export const CONTENT_BLOCKS: Record<string, Block> = { heading: Heading, text: Text, html: Html, image: Picture, video: Video, button: Button, icon: Icon, list: List, table: Table, testimonials: Testimonials, stats: Stats, map: Place };
