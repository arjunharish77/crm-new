import { NextResponse } from "next/server";
import { readJson, voiceBotRoute } from "@/lib/server/voice-bot-route";
import { getVoiceProviderSettings, saveVoiceProviderSettings } from "@/lib/server/voice-providers";

// Keys never go back to the browser. Each key of at least 16 characters comes with a hint of its last
// 4 characters, audited as REVEAL (reason "hint") for this user (G5 §3.6). Never cached.
export async function GET(request: Request) {
    return voiceBotRoute(request, "manage", async (user) => NextResponse.json(await getVoiceProviderSettings(user.tenantId, user), { headers: { "Cache-Control": "no-store" } }));
}

export async function PUT(request: Request) {
    return voiceBotRoute(request, "manage", async (user) => {
        const body = await readJson(request);
        return NextResponse.json(await saveVoiceProviderSettings(user.tenantId, user.id, {
            groqKey: body.groqKey, claudeKey: body.claudeKey, googleKey: body.googleKey, azureKey: body.azureKey, sarvamKey: body.sarvamKey,
            azureRegion: body.azureRegion, claudeMonthlyCapUsd: body.claudeMonthlyCapUsd,
            remove: Array.isArray(body.remove) ? body.remove.filter((item: unknown) => ["groq", "claude", "google", "azure", "sarvam"].includes(String(item))) : undefined,
        }, user), { headers: { "Cache-Control": "no-store" } });
    });
}
