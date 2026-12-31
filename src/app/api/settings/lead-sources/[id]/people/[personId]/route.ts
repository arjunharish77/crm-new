import { listContacts, removeContact } from "@/lib/server/capture/agency-page";
import { adminRoute } from "@/lib/server/capture/http";

export const DELETE = (request: Request, { params }: { params: Promise<{ id: string; personId: string }> }) => adminRoute(request, async (user) => {
  const { id, personId } = await params;
  await removeContact(user, id, personId);
  return { people: await listContacts(user.tenantId, id) };
});
