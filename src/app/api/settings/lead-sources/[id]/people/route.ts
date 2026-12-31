import { z } from "zod";
import { addContact, agencyPageAddress, listContacts } from "@/lib/server/capture/agency-page";
import { adminRoute } from "@/lib/server/capture/http";
import { SourceError } from "@/lib/server/capture/sources";

type Params = { params: Promise<{ id: string }> };
export const GET = (request: Request, { params }: Params) => adminRoute(request, async (user) => { const { id } = await params; return { people: await listContacts(user.tenantId, id), address: agencyPageAddress(id) }; });
/** Adds somebody of the agency, or sends them a new link, and emails it. */
export const POST = (request: Request, { params }: Params) => adminRoute(request, async (user, body) => {
  const { id } = await params, parsed = z.object({ email: z.string().max(254), name: z.string().max(120).nullish() }).strict().safeParse(body);
  if (!parsed.success) throw new SourceError("Enter an email address.");
  const { sent } = await addContact(user, id, parsed.data);
  return { sent, people: await listContacts(user.tenantId, id) };
}, { slow: true });
