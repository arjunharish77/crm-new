"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { CHARGE_STATE_LABELS, formatMoney, GST_STATES } from "@/lib/portals/payments";
import type { SiteCharge } from "@/lib/portals/site-types";
import { portalCall, PortalCallError, usePortalSite } from "../context";
import { SAMPLE_CHARGES } from "./sample";
import { useSay } from "./shared";

// A person's own fees: what is due, the way to the gateway's page, vouchers and receipts; the page they come back to;
// and the page behind a payment link. The browser never says what a fee costs or whether it is paid.

type PayStart = { reference: string; url: string; fields?: Record<string, string> };
type Errors = { message: string; fields: Record<string, string> };
const errorsOf = (error: unknown): Errors => (error instanceof PortalCallError ? { message: error.message, fields: error.fields } : { message: "Something went wrong. Please try again.", fields: {} });
const dayIn = (language: string, value: string) => new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${value.slice(0, 10)}T00:00:00Z`));

/** To the gateway's own page. One of them (PayU) is reached with a form instead of a link. */
function goToGateway({ url, fields }: PayStart) {
  if (!/^https:\/\//.test(url)) throw new Error("Not a payment page");
  if (!fields) { window.location.assign(url); return; }
  const form = document.createElement("form");
  form.method = "POST"; form.action = url; form.hidden = true;
  for (const [name, value] of Object.entries(fields)) { const input = document.createElement("input"); input.type = "hidden"; input.name = name; input.value = value; form.append(input); }
  document.body.append(form);
  form.submit();
}

/** The Pay button and, where they are needed, who the tax invoice is for and how the gateway reaches the payer. */
function PayForm({ path, label, gst, disabled, onChanged }: { path: string; label: string; gst: boolean; disabled?: boolean; onChanged?: () => void }) {
  const { said } = usePortalSite(), say = useSay(), id = useId(), [busy, setBusy] = useState(false), [errors, setErrors] = useState<Errors | null>(null), [contact, setContact] = useState<string[]>([]);
  // Back from the gateway with the browser's Back button: the page is shown again as it was left.
  useEffect(() => { const again = (event: PageTransitionEvent) => { if (event.persisted) { setBusy(false); onChanged?.(); } }; window.addEventListener("pageshow", again); return () => window.removeEventListener("pageshow", again); }, [onChanged]);
  async function pay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget), text = (name: string) => String(form.get(name) ?? "").trim() || null;
    setBusy(true); setErrors(null);
    try {
      const payer = { name: text("name"), state: text("state"), gstin: text("gstin"), address: text("address") };
      goToGateway(await portalCall<PayStart>(path, { body: { ...(Object.values(payer).some(Boolean) ? { payer } : {}), ...(text("email") ? { email: text("email") } : {}), ...(text("phone") ? { phone: text("phone") } : {}) } }));
    } catch (error) {
      const found = errorsOf(error);
      setErrors(found); setBusy(false);
      setContact((asked) => [...new Set([...asked, ...["email", "phone"].filter((name) => found.fields[name])])]);
      if (error instanceof PortalCallError && ["ALREADY_PAID", "CHECKING", "CHANGED"].includes(error.code ?? "")) onChanged?.();
    }
  }
  // A problem inside the closed part would never be seen.
  const invoiceProblem = Object.keys(errors?.fields ?? {}).some((name) => name.startsWith("payer.") || ["name", "state", "gstin", "address"].includes(name));
  const field = (name: string, words: string, type = "text", width = "half") => {
    const problem = errors?.fields[name] ?? errors?.fields[`payer.${name}`];
    return (
      <div className="p-field" data-width={width} key={name}>
        <label className="p-label" htmlFor={`${id}-${name}`}>{said(words)}</label>
        {name === "state" ? <select className="p-input" id={`${id}-state`} name="state" defaultValue="" aria-invalid={!!problem}><option value="">{said("Choose")}</option>{Object.entries(GST_STATES).sort((a, b) => a[1].localeCompare(b[1])).map(([code, state]) => <option key={code} value={code}>{state}</option>)}</select>
          : <input className="p-input" id={`${id}-${name}`} name={name} type={type} autoComplete={{ email: "email", phone: "tel", name: "name" }[name]} aria-invalid={!!problem} aria-describedby={problem ? `${id}-${name}-error` : undefined} />}
        {problem ? <p className="p-error" id={`${id}-${name}-error`}>{said(problem)}</p> : null}
      </div>
    );
  };
  return (
    <form className="p-stack" data-gap="small" onSubmit={pay} noValidate>
      {contact.length ? <div className="p-form-grid">{contact.map((name) => field(name, say(name === "email" ? "email" : "phone"), name === "email" ? "email" : "tel"))}</div> : null}
      {gst ? <details open={invoiceProblem || undefined}><summary className="p-small">{said("Details for the tax invoice (if you need them)")}</summary><div className="p-form-grid" style={{ marginBlockStart: 12 }}>{field("name", "Name on the invoice")}{field("state", "State")}{field("gstin", "GSTIN")}{field("address", "Address", "text", "full")}</div></details> : null}
      {errors ? <p className="p-notice" data-tone="danger" role="alert">{said(errors.message)}</p> : null}
      <div><button className="p-button" type="submit" disabled={disabled || busy} aria-busy={busy}>{said(busy ? "Opening the payment page" : label)}</button></div>
    </form>
  );
}

function VoucherForm({ chargeId, onUsed }: { chargeId: string; onUsed: () => void }) {
  const { said } = usePortalSite(), id = useId(), [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  async function use(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setProblem(null);
    try { await portalCall(`pay/charges/${encodeURIComponent(chargeId)}/voucher`, { body: { code: String(new FormData(event.currentTarget).get("code") ?? "") } }); setOpen(false); onUsed(); } catch (error) { setProblem(errorsOf(error).message); } finally { setBusy(false); }
  }
  if (!open) return <div><button className="p-button" data-look="link" data-size="small" type="button" onClick={() => setOpen(true)}>{said("I have a voucher")}</button></div>;
  return (
    <form className="p-field" onSubmit={use}>
      <label className="p-label" htmlFor={id}>{said("Voucher code")}</label>
      <div className="p-inline"><input className="p-input" id={id} name="code" maxLength={60} autoFocus autoComplete="off" autoCapitalize="characters" style={{ maxInlineSize: 220 }} aria-invalid={!!problem} aria-describedby={problem ? `${id}-error` : undefined} /><button className="p-button" data-look="outline" type="submit" disabled={busy} aria-busy={busy}>{said("Use")}</button></div>
      {problem ? <p className="p-error" id={`${id}-error`} role="alert">{said(problem)}</p> : null}
    </form>
  );
}

const RECEIPT_WORDS = { RECEIPT: "Receipt", TAX_INVOICE: "Tax invoice", CREDIT_NOTE: "Refund note" };
function Charge({ charge, isReal, onChanged }: { charge: SiteCharge; isReal: boolean; onChanged: () => void }) {
  const { said, language } = usePortalSite(), state = CHARGE_STATE_LABELS[charge.state], left = charge.payableMinor - charge.paidMinor, open = ["DUE", "LATE", "PARTLY_PAID", "CHECKING"].includes(charge.state);
  return (
    <section className="p-card" data-tone="plain" aria-label={charge.name}>
      <div className="p-stack" data-gap="small">
        <div className="p-spread"><h3 className="p-title">{charge.name}</h3><span className="p-badge" data-tone={state.tone}>{said(state.label)}</span></div>
        <div className="p-spread">
          <span className="p-strong" style={{ fontSize: "1.25em" }}>{formatMoney(open ? left : charge.payableMinor, charge.currency)}</span>
          {open && charge.dueOn ? <span className={charge.state === "LATE" ? "p-error" : "p-muted"}>{said(`${charge.state === "LATE" ? "Was due on" : "Due on"} ${dayIn(language, charge.dueOn)}`)}</span> : null}
        </div>
        {charge.discountMinor || charge.taxMinor || (open && charge.paidMinor) ? <p className="p-small p-muted">{[charge.discountMinor ? said(`${formatMoney(charge.discountMinor, charge.currency)} taken off`) : "", charge.taxMinor ? said(`${formatMoney(charge.taxMinor, charge.currency)} tax included`) : "", open && charge.paidMinor ? said(`${formatMoney(charge.paidMinor, charge.currency)} already paid`) : ""].filter(Boolean).join(", ")}</p> : null}
        {charge.state === "CHECKING" ? <p className="p-notice" data-tone="info">{said("We are checking your payment with the bank. You don't have to pay again.")}</p> : null}
        {open && charge.needed ? <p className="p-small">{said("This has to be paid before you can send it in.")}</p> : null}
        {charge.canPay ? <PayForm path={`pay/charges/${encodeURIComponent(charge.id)}`} label={`Pay ${formatMoney(left, charge.currency)}`} gst={charge.taxMinor > 0} disabled={!isReal} onChanged={onChanged} /> : null}
        {charge.canPay && !charge.paidMinor && isReal ? <VoucherForm chargeId={charge.id} onUsed={onChanged} /> : null}
        {charge.receipts.length ? <div className="p-inline">{charge.receipts.map((receipt) => <a className="p-button" data-look="link" data-size="small" key={receipt.id} href={isReal ? `/api/portal/pay/receipts/${encodeURIComponent(receipt.id)}` : undefined} target="_blank" rel="noreferrer">{said(RECEIPT_WORDS[receipt.kind])} {receipt.number}</a>)}</div> : null}
      </div>
    </section>
  );
}

/** The fees of one submission, or of all somebody has. `onNews`: something was paid, taken off or checked in the meantime. */
export function Charges({ submissionId, only, onNews, nothing = true }: { submissionId?: string | null; only?: (charge: SiteCharge) => boolean; onNews?: () => void; nothing?: boolean }) {
  const { said, isReal } = usePortalSite(), say = useSay(), [charges, setCharges] = useState<SiteCharge[] | null>(null), [problem, setProblem] = useState<string | null>(null), known = useRef<string | null>(null), tell = useRef(onNews);
  useEffect(() => { tell.current = onNews; });
  const load = useCallback(() => {
    if (!isReal) return;
    portalCall<{ charges: SiteCharge[] }>("pay/charges").then((answer) => {
      const now = answer.charges.map((charge) => `${charge.id}:${charge.state}:${charge.payableMinor - charge.paidMinor}`).join();
      setCharges(answer.charges); setProblem(null);
      if (known.current !== null && known.current !== now) tell.current?.();
      known.current = now;
    }, (error) => setProblem(errorsOf(error).message));
  }, [isReal]);
  useEffect(load, [load]);
  // While something is being checked the page looks again by itself.
  const checking = !!charges?.some((charge) => charge.state === "CHECKING");
  useEffect(() => { if (!checking) return; const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, 15_000); return () => clearInterval(timer); }, [checking, load]);
  const all = isReal ? charges : SAMPLE_CHARGES, own = submissionId && isReal ? all?.filter((charge) => charge.submissionId === submissionId) : all, shown = only ? own?.filter(only) : own;
  return (
    <>
      {problem ? <div className="p-notice" data-tone="danger" role="alert"><p>{said(problem)}</p><button className="p-button" data-look="link" data-size="small" type="button" onClick={load}>{say("tryAgain")}</button></div> : null}
      {!shown ? (problem ? null : <div className="p-skeleton" style={{ blockSize: 140 }} role="status" aria-label={say("loading")} />) : shown.length ? shown.map((charge) => <Charge key={charge.id} charge={charge} isReal={isReal} onChanged={load} />) : nothing ? <p className="p-empty">{said("There is nothing to pay.")}</p> : null}
    </>
  );
}
/** Fees to pay, payments made and receipts. On the page of one submission only its own. */
export function PaymentsBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), title = (node.props as { title?: string }).title, page = site.document.pages.find((entry) => entry.id === site.pageId);
  return <div className="p-stack" id="payment">{title ? <h2 className="p-title">{site.t(`${node.id}.title`, title)}</h2> : null}<Charges submissionId={page?.param === "submission" ? site.param : null} /></div>;
}

type Result = { state: "PAID" | "CHECKING" | "OPEN" | "FAILED" | "EXPIRED" | "REVIEW"; name: string; amountMinor: number; currency: string; receiptId: string | null };
const RESULT: Record<Result["state"], { tone: string; title: string; text: string }> = {
  PAID: { tone: "success", title: "Paid. Thank you.", text: "Your payment has arrived." }, CHECKING: { tone: "info", title: "We are checking your payment", text: "The bank hasn't confirmed it yet. You don't have to pay again, and you can close this page." },
  OPEN: { tone: "warning", title: "Nothing was paid", text: "The payment page was left before the payment was finished. You can try again." }, FAILED: { tone: "danger", title: "The payment didn't work", text: "Nothing was counted. If money left your account, the bank usually gives it back within a few days." },
  EXPIRED: { tone: "warning", title: "This payment page is over", text: "Nothing was paid on it. You can start again." }, REVIEW: { tone: "info", title: "Your payment has arrived", text: "It doesn't quite fit the fee, so the team looks at it and gets in touch. Please don't pay again." },
};
const LOOKS = 40;
/** /pay/return?ref=…: "we are checking", then the result. What the address says is only a question; the server asks the gateway. */
export function PayReturnBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), { said } = site, given = (node.props as { ref?: string }).ref, isReal = site.isReal;
  const [result, setResult] = useState<Result | null>(null), [problem, setProblem] = useState<string | null>(null), [round, setRound] = useState(0), looks = useRef(0);
  useEffect(() => {
    if (!isReal) return;
    // Juspay can't carry our own words in the address and sends its order number instead, which is the same one.
    const query = new URLSearchParams(window.location.search), reference = given || query.get("ref") || query.get("order_id") || "";
    let timer: ReturnType<typeof setTimeout> | undefined, gone = false;
    looks.current = 0;
    const look = async () => {
      looks.current += 1;
      let again = true;
      try {
        const answer = await portalCall<Result>(`pay/status?ref=${encodeURIComponent(reference)}`);
        if (gone) return;
        // Somebody just back with "nothing yet": a moment later the gateway often knows more.
        again = answer.state === "CHECKING" || (answer.state === "OPEN" && looks.current < 4);
        setResult(answer.state === "OPEN" && again ? { ...answer, state: "CHECKING" } : answer); setProblem(null);
      } catch (error) {
        if (gone) return;
        again = !(error instanceof PortalCallError) || error.status !== 404;
        if (!again || looks.current > 2) setProblem(errorsOf(error).message);
      }
      if (again && looks.current < LOOKS) timer = setTimeout(look, looks.current < 10 ? 6000 : 20_000);
    };
    void look();
    return () => { gone = true; clearTimeout(timer); };
  }, [given, isReal, round]);
  const shown = isReal ? result : { state: "PAID" as const, name: "Application fee", amountMinor: 150_000, currency: "INR", receiptId: null }, words = RESULT[shown?.state ?? "CHECKING"];
  const mine = site.account ? site.linkHref({ to: "signin" }) : null, home = `${site.base}/`;
  return (
    <div className="p-stack">
      {problem && !shown ? <div className="p-notice" data-tone="warning" role="alert"><p>{said(problem)}</p></div> : (
        <div className="p-stack" data-gap="small" role="status" aria-live="polite">
          <h1 className="p-title">{said(words.title)}</h1>
          {shown ? <p><span className="p-strong">{shown.name}</span>, {formatMoney(shown.amountMinor, shown.currency)}</p> : null}
          <p className="p-notice" data-tone={words.tone}>{said(words.text)}</p>
        </div>
      )}
      <div className="p-inline">
        {shown?.state === "PAID" && shown.receiptId && site.account ? <a className="p-button" href={`/api/portal/pay/receipts/${encodeURIComponent(shown.receiptId)}`} target="_blank" rel="noreferrer">{said("See the receipt")}</a> : null}
        {!shown || shown.state === "CHECKING" ? <button className="p-button" data-look="outline" type="button" onClick={() => setRound((value) => value + 1)}>{said("Look again")}</button> : null}
        <a className="p-button" data-look={shown && ["OPEN", "FAILED", "EXPIRED"].includes(shown.state) && mine ? "filled" : "outline"} href={mine ?? home}>{said(mine ? (shown && ["OPEN", "FAILED", "EXPIRED"].includes(shown.state) ? "Go back and try again" : "Go to my page") : "Go to the start page")}</a>
      </div>
      {shown && !mine && ["OPEN", "FAILED", "EXPIRED"].includes(shown.state) ? <p className="p-small p-muted">{said("Paid with a link somebody sent you? Open that link again to try once more.")}</p> : null}
    </div>
  );
}

type LinkView = { name: string; portal: string; amountMinor: number; currency: string; dueOn: string | null; isPaid: boolean; gst: boolean };
/** /pay/<token>: one fee, for whoever was sent the link. No sign-in, and nothing about the person it is for. */
export function PayLinkBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), { said } = site, say = useSay(), token = (node.props as { token?: string }).token ?? "", isReal = site.isReal, path = `pay/link/${encodeURIComponent(token)}`;
  const [fee, setFee] = useState<LinkView | null>(null), [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(() => { if (isReal) portalCall<LinkView>(path).then((answer) => { setFee(answer); setProblem(null); }, (error) => setProblem(errorsOf(error).message)); }, [isReal, path]);
  useEffect(load, [load]);
  const shown = isReal ? fee : { name: "Application fee", portal: site.document.site.title, amountMinor: 150_000, currency: "INR", dueOn: null, isPaid: false, gst: false };
  if (problem) return <p className="p-notice" data-tone="warning" role="alert">{said(problem)}</p>;
  if (!shown) return <div className="p-skeleton" style={{ blockSize: 160 }} role="status" aria-label={say("loading")} />;
  return (
    <section className="p-card" data-tone="plain">
      <div className="p-stack" data-gap="small">
        <p className="p-small p-muted">{shown.portal}</p>
        <div className="p-spread"><h1 className="p-title">{shown.name}</h1>{shown.isPaid ? <span className="p-badge" data-tone="success">{said("Paid")}</span> : null}</div>
        <p className="p-strong" style={{ fontSize: "1.5em" }}>{formatMoney(shown.amountMinor, shown.currency)}</p>
        {shown.dueOn && !shown.isPaid ? <p className="p-muted">{said(`Due on ${dayIn(site.language, shown.dueOn)}`)}</p> : null}
        {shown.isPaid ? <p>{said("There is nothing left to pay.")}</p> : <PayForm path={path} label={`Pay ${formatMoney(shown.amountMinor, shown.currency)}`} gst={shown.gst} disabled={!isReal} onChanged={load} />}
      </div>
    </section>
  );
}
