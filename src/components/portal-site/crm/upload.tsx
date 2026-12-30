"use client";

import { useId, useRef, useState } from "react";
import type { SiteFile } from "@/lib/portals/site-types";
import { portalCall, usePortalSite } from "../context";
import { PortalIcon } from "../icons";
import { goSignIn, troubleOf, useSay } from "./shared";

// Uploading, and the files that are there. What a file really is and whether it is safe is found out by the server.

const TYPES: Record<string, string> = { pdf: "application/pdf,.pdf", jpg: "image/jpeg,.jpg,.jpeg", png: "image/png,.png" };
const TONES: Record<SiteFile["state"], "info" | "success" | "warning" | "danger"> = { CHECKING: "info", READY: "success", ACCEPTED: "success", REFUSED: "danger", UNSAFE: "danger" };
const sizeOf = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export function FileList({ submissionId, files, onChanged, canRemove }: { submissionId: string; files: SiteFile[]; onChanged: () => void; canRemove: boolean }) {
  const site = usePortalSite(), say = useSay(), [busy, setBusy] = useState<string | null>(null), [problem, setProblem] = useState<string | null>(null);
  const words = { CHECKING: say("fileChecking"), READY: say("fileReady"), ACCEPTED: say("fileAccepted"), REFUSED: say("fileRefused"), UNSAFE: say("fileUnsafe") };
  if (!files.length) return null;
  return (
    <>
      <ul className="p-stack" data-gap="small">
        {files.map((file) => (
          <li key={file.id} className="p-file">
            <PortalIcon name="file-text" size={20} />
            <span className="p-file-name">{site.isReal && ["READY", "ACCEPTED", "REFUSED"].includes(file.state) ? <a href={`/api/portal/submissions/${encodeURIComponent(submissionId)}/files/${encodeURIComponent(file.id)}`}>{file.fileName}</a> : file.fileName} <span className="p-small p-muted">{sizeOf(file.byteSize)}</span></span>
            <span className="p-badge" data-tone={TONES[file.state]}>{words[file.state]}</span>
            {canRemove && file.state !== "ACCEPTED" ? <button type="button" className="p-icon-button" disabled={busy === file.id} aria-label={say("removeFile", { name: file.fileName })} onClick={async () => { if (!site.isReal) return; setBusy(file.id); setProblem(null); try { await portalCall(`submissions/${encodeURIComponent(submissionId)}/files/${encodeURIComponent(file.id)}`, { method: "DELETE" }); onChanged(); } catch (error) { setProblem(troubleOf(error).message); } finally { setBusy(null); } }}><PortalIcon name="x" size={18} /></button> : null}
            {file.reason ? <span className="p-error p-file-reason">{file.reason}</span> : null}
          </li>
        ))}
      </ul>
      {problem ? <p className="p-error" role="alert">{site.said(problem)}</p> : null}
    </>
  );
}

/** The box to drop a file in or press. `label` says for whom it is read out what the file is for. */
export function UploadBox({ submissionId, fieldKey, accept, room, label, onDone }: { submissionId: string; fieldKey: string; accept: readonly string[]; room: number; label: string; onDone: (file: SiteFile) => void }) {
  const site = usePortalSite(), say = useSay(), id = useId(), input = useRef<HTMLInputElement>(null), [over, setOver] = useState(false), [sending, setSending] = useState<string | null>(null), [problem, setProblem] = useState<string | null>(null);
  const { maxMb, open } = site.uploads, types = accept.map((entry) => entry.toUpperCase()).join(", ");
  if (!open) return <p className="p-notice" data-tone="warning">{say("uploadsClosed")}</p>;
  if (room <= 0) return null;
  async function send(list: FileList | null) {
    if (sending || !list?.length) return;
    setProblem(null); setOver(false);
    for (const file of [...list].slice(0, room)) {
      if (file.size > maxMb * 1024 * 1024) { setProblem(say("fileTooBig", { size: maxMb })); break; }
      if (!accept.some((entry) => TYPES[entry]?.split(",").some((type) => (type.startsWith(".") ? file.name.toLowerCase().endsWith(type) : file.type === type)))) { setProblem(say("fileWrongType", { types })); break; }
      if (!site.isReal) break;
      setSending(file.name);
      const form = new FormData(); form.set("file", file); form.set("fieldKey", fieldKey); form.set("requestKey", crypto.randomUUID());
      try { onDone((await portalCall<{ file: SiteFile }>(`submissions/${encodeURIComponent(submissionId)}/files`, { form })).file); } catch (error) { const trouble = troubleOf(error); if (goSignIn(site, trouble)) return; setProblem(trouble.message); break; }
    }
    setSending(null);
    if (input.current) input.current.value = "";
  }
  return (
    <>
      <div className="p-upload" data-over={over ? "" : undefined} aria-busy={!!sending} onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(event) => { event.preventDefault(); void send(event.dataTransfer.files); }}>
        {sending ? <p role="status">{say("uploading", { name: sending })}</p> : <p className="p-upload-words">{say("dropFile")} <label className="p-upload-choose" htmlFor={id}>{say("chooseFile")}</label></p>}
        <input ref={input} id={id} className="p-hidden-text" type="file" accept={accept.map((entry) => TYPES[entry]).filter(Boolean).join(",")} multiple={room > 1} disabled={!!sending} aria-label={`${say("chooseFile")}: ${label}`} aria-describedby={`${id}-help`} aria-invalid={!!problem} onChange={(event) => void send(event.target.files)} />
        <p className="p-help" id={`${id}-help`}>{say("takesFiles", { types, size: maxMb })}</p>
      </div>
      {problem ? <p className="p-error" role="alert">{site.said(problem)}</p> : null}
    </>
  );
}
