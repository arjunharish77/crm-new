// What the portal says besides its buttons: where something stands, what is still to do, and what went wrong. These
// words are written where they are used, in the server too, and looked up here by the words themselves when a page is
// shown in another language. {name} stands for a part that is filled in. `tests/portal-said-words.test.ts` checks
// that everything a visitor can be told is in the list.

export const SAID_WORDS = [
  // Where it stands
  "Not sent in yet", "Waiting for your confirmation", "Waiting for your payment", "It is sent in by itself as soon as your payment has arrived.", "Received", "Something to change", "Withdrawn", "Closed",
  // What happened
  "Started", "Sent in", "Sent in again", "Filled in for you", "Confirmed and sent in", "Opened again for changes", "Document accepted", "Document sent back", "File couldn't be accepted", "Payment received", "Money returned", "Complete, waiting for the payment", "Opened again to change something", "Couldn't be sent in",
  // What to do
  "Finish it and send it in", "Waiting for the person's own confirmation", "Check the answers and send it in", "Change what we asked for and send it in again", "Upload: {name}", "Upload again: {name}", "Read our answer", "Pay {amount}: {name}", "Pay {amount}: {name} (late)",
  // The form, the documents and the payment on one page
  "Complete", "Everything is filled in", "Upload, now or after sending in: {name}", "Fill in the form", "This can't be changed any more.", "Everything that is needed is here.", "Uploaded. We are checking the files.", "Nothing can be uploaded right now.", "None is needed. You can add some if you like.", "{step}: some answers are missing",
  "Opens after you pay the {name}.", "Opens after you finish {name}.", "Opens after you pay the {name} and finish {what}.", "{step}: Opens after you pay the {name}.", "{step}: Opens after you finish {name}.", "{step}: Opens after you pay the {name} and finish {what}.",
  // Answers that don't fit
  "This is needed", "Upload a file", "Please tick this to go on", "Choose yes or no", "Enter a number", "Enter {number} or more", "Enter {number} or less", "Choose from the list", "Enter an address", "This address is too long", "Enter at least the first line and the city", "Check this list", "Check this answer",
  "Enter an email address such as name@example.com", "Enter a phone number with its country code", "Enter a date", "Choose a day in the past", "Choose a day from today on", "Use letters only", "Use numbers only", "Enter a 6-digit PIN code", "Enter a PAN such as ABCDE1234F", "Enter an address that starts with https://", "Add {number} at most", "Add at least {number}", "Use {number} characters at most", "Use at least {number} characters", "You need to be at least {number}",
  // Signing in
  "Enter an email address such as name@example.com.", "Check this address", "Check this number", "Enter an email or a phone number", "Enter an email or a phone number.", "Enter your email address", "Enter your email address.", "Enter the six numbers", "Enter the six numbers of the code.", "Not the right code", "This isn't the right code. You can try once more.", "This isn't the right code. You can try {number} more times.", "This code has ended. Ask for a new one.", "This took too long. Ask for a new code.",
  "Codes by phone don't work at the moment. Use your email address.", "Enter a phone number with its country code.", "Sign in with your email address here.", "We couldn't send a code to this address. Check it, or use another one.", "We couldn't send a code to this number. Check it, or use your email address.", "We don't know this address yet. Use the one you gave us, or contact us.", "This link has ended. Open it again from the CRM.", "You are looking at this as somebody else. Nothing can be changed.", "This can't be done while you fill in for somebody.", "This account is closed. Contact us if you think that is wrong.", "This is the test version of this page. Only people on its list of testers can sign in.", "This is the test version of this page. Sign in as one of its testers.", "Please sign in again.", "Write your full name", "Write the name", "Please tick this to go on.", "A parent or guardian has to agree as well.",
  "There is another account with this address. Sign in with it instead.", "Your address comes from your partner account.", "A phone number can't be confirmed here.", "Check the phone number.", "Choose a language from the list.",
  // Filling in and sending in
  "Check the marked fields.", "Some answers are still missing.", "A question that you can't answer isn't answered yet. Ask the person, or an admin.", "Tick the declaration first.", "Please tick this to send it in", "Choose the programme first.", "This programme isn't here any more.", "There is no form to fill in here yet.", "This form isn't here any more. Please load the page again.", "Say who it is for.", "Enter the person's email address.", "Enter the person's own email address, not yours.", "Use the person's own address", "This address can't be used here. Enter the person's own address.", "Use another address", "Partners can't fill this in. Share your link instead.",
  "This was sent in and can't be changed any more.", "This was changed in another window or on another device. We show you the newest version.", "This is closed.", "This isn't here, or it belongs to somebody else.", "You have {number} open {what} already. Send one in or withdraw it first.", "Pay the {name} first, then send it in.", "Upload this first, then send it in: {name}.", "This waits for the payment. Choose \"Change my answers\" first to change something.", "This programme isn't open for applications. Choose another one.", "This intake is closed. Choose another one.", "Choose another course.",
  // Files
  "Choose a file to upload.", "Choose the file again.", "Choose what this file is for.", "We are looking at this file already. Upload a newer one instead.", "Choose a {types} file.", "The file is empty.", "This file is larger than {number} MB.", "There are too many files here. Remove one first.", "Files can't be uploaded here yet.", "This file isn't there.", "This file isn't there any more.", "This file was accepted already.", "This paper was accepted already.", "This paper isn't asked for here.", "This is closed. Nothing can be uploaded any more.", "This file is still being checked. Try again in a minute.", "This file can't be opened.",
  // The code before an enquiry
  "We need to check your email address or phone number with a code before we can take this. If this page doesn't ask for the code, load it again.", "No code is needed any more. Send the form again.", "Choose another way to get your code.", "We need to send you a code first. Check the marked answer.",
  "Enter your email address. We send a code to it.", "Enter your phone number. We send a code to it.", "We can only send codes to phone numbers in {name}.", "The code belongs to another address. Ask for a new one.",
  "We couldn't send a code to this number. Check it, or choose another way.", "Wait a moment before you ask for another code.", "Too many codes were asked for. Please try again later.", "We can only send codes to phone numbers in {name}. Use your email address instead.",
  "Too many wrong codes were typed for this email address or phone number. Please try again tomorrow.", "Too many wrong codes were typed from this connection. Please try again in an hour.",
  "We can't send any more codes by SMS or WhatsApp at the moment. Use your email address instead.", "We can't send any more codes by SMS or WhatsApp at the moment. Please try again later.", "There is a file here already. Remove it first.",
  // Questions and enquiries
  "Write your question", "Questions can't be asked here.", "You sent many messages in a short time. Please wait a little.", "Leave an email address or a phone number, so that we can answer.", "Too many messages were sent from here. Please try again in a few minutes.",
  // Paying
  "Open", "Late", "Partly paid", "Paid", "Not needed", "Cancelled", "Refunded", "Being checked", "Receipt", "Tax invoice", "Refund note", "Choose", "State", "GSTIN", "Address", "Name on the invoice", "Details for the tax invoice (if you need them)", "Opening the payment page", "I have a voucher", "Voucher code", "Use", "Was due on {date}", "Due on {date}", "{amount} taken off", "{amount} tax included", "{amount} already paid", "Pay {amount}", "This has to be paid before you can send it in.", "There is nothing to pay.", "There is nothing left to pay.",
  "We are checking your payment with the bank. You don't have to pay again.", "Paid. Thank you.", "Your payment has arrived.", "We are checking your payment", "The bank hasn't confirmed it yet. You don't have to pay again, and you can close this page.", "Nothing was paid", "The payment page was left before the payment was finished. You can try again.", "The payment didn't work", "Nothing was counted. If money left your account, the bank usually gives it back within a few days.", "This payment page is over", "Nothing was paid on it. You can start again.", "Your payment has arrived", "It doesn't quite fit the fee, so the team looks at it and gets in touch. Please don't pay again.",
  "See the receipt", "Look again", "Go back and try again", "Go to my page", "Go to the start page", "Paid with a link somebody sent you? Open that link again to try once more.", "Fee", "When", "Amount", "There are no fees.", "The fees can't be shown right now. Please try again in a moment.",
  "Before the form opens", "Before the form opens, in {number} parts", "Before you send it in", "After you send it in", "After you send it in, in {number} parts", "After you send it in, within {number} days", "After you send it in, within 1 day", "Before you send it in, in {number} parts", "Later; we tell you when", "Later; we tell you when, in {number} parts", "Later; we tell you when, within {number} days", "Later; we tell you when, within 1 day",
  "Type the code.", "This link has ended. Enter your address instead.", "This fee is already paid.", "This fee can't be paid online. Please contact the team.", "This fee isn't there any more.", "This was withdrawn, so there is nothing to pay.", "The amount has just changed. Look at the fee again and pay it then.", "Paying online isn't possible here yet. The team has been told and will get in touch.", "The payment page needs a little more.", "The payment page couldn't be opened. Nothing was taken from you. Please try again in a moment.", "A payment for this fee is being started already. Try again in a moment.", "This payment link isn't valid any more. Ask for a new one.", "This link has ended. Ask for a new one.", "This link has been used up. Ask for a new one.", "We don't know this payment.", "This receipt isn't here.",
  // The interview
  "Choose a time for your interview", "The interview took place.", "You weren't there. Ask us for another time.", "Interview booked", "Interview moved", "Interview cancelled", "Interview held", "Interview missed",
  "Only the person can choose the time of the interview.", "An interview can't be booked at the moment.", "This time has just been taken. Please choose another one.", "There is no interview booked.", "Choose a time.",
  "You have changed it as often as is possible. Ask us if you can't come.", "It can't be changed here. Ask us if you can't come.", "It can be changed until {number} hours before. Ask us if you can't come.", "It can be changed until 1 hour before. Ask us if you can't come.", "It can be changed until {number} days before. Ask us if you can't come.",
  // Anything
  "This page isn't available.",   "Something went wrong. Please try again.", "Something went wrong. Try again.", "Something went wrong on our side. Please try again in a moment.", "We can't reach the page's server. Check your connection and try again.", "We can't take this at the moment. Please try again later.", "That was a lot at once. Please wait a minute and try again.", "Too many tries in a short time. Please wait a few minutes.", "Please wait a moment and look again.", "This has a character that can't be saved. Remove it and try again.",
] as const;

/** The key a wording's translation is kept under: made from the words, so that no name has to be thought up for each. */
export function saidKey(text: string): string {
  let hash = 5381;
  for (let at = 0; at < text.length; at += 1) hash = ((hash * 33) ^ text.charCodeAt(at)) >>> 0;
  return `said.${text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)}.${hash.toString(36)}`;
}

const PLACE = /\{(\w+)\}/g;
type Pattern = { key: string; find: RegExp; names: string[]; fixed: number };
let patterns: Pattern[] | null = null;
/** The wordings with a part to fill in, the most exact first. */
const allPatterns = () => (patterns ??= SAID_WORDS.filter((text) => text.includes("{")).map((text) => ({
  key: saidKey(text), names: [...text.matchAll(PLACE)].map((match) => match[1]), fixed: text.replace(PLACE, "").length,
  find: new RegExp(`^${text.split(PLACE).map((part, at) => (at % 2 ? "(.+?)" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("")}$`, "s"),
})).sort((first, second) => second.fixed - first.fixed));

export type Said = (text: string) => string;
const asItIs: Said = (text) => text;
/** Says something in the visitor's language; what has no translation stays as it is. */
export function saidIn(words: Record<string, string> | undefined): Said {
  if (!words) return asItIs;
  return (text) => {
    const own = words[saidKey(text)];
    if (own?.trim()) return own;
    for (const { key, find, names } of allPatterns()) {
      const wording = words[key]?.trim() ? words[key] : null, match = wording ? find.exec(text) : null;
      if (match) return wording!.replace(PLACE, (whole, name: string) => (names.includes(name) ? match[names.indexOf(name) + 1] : whole));
    }
    return text;
  };
}
