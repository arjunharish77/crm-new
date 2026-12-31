import { listDevices } from "@/lib/server/push/devices";
import { alertsRoute, answer } from "@/lib/server/push/http";
import { pushKey } from "@/lib/server/push/key";

// My account › Notifications, "Alerts on this device": the key a browser needs to switch them on, and the person's devices.
export const GET = (request: Request) => alertsRoute(request, async (user) => {
  const [{ publicKey }, devices] = await Promise.all([pushKey(), listDevices(user.tenantId, user.id)]);
  return answer({ available: true, publicKey, devices });
});
