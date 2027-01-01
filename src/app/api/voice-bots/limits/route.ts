import { NextResponse } from "next/server";
import { readJson, voiceBotRoute } from "@/lib/server/voice-bot-route";
import { botMinutesToday, saveBotMinutesPerDay } from "@/lib/server/voice-bot-minutes";

// Bot minutes a day for the whole workspace, for calls out and for incoming ones, and how many are used today.
export async function GET(request: Request) {
    return voiceBotRoute(request, "manage", async (user) => NextResponse.json(await botMinutesToday(user.tenantId)));
}

export async function PUT(request: Request) {
    return voiceBotRoute(request, "manage", async (user) => {
        const { perDay, incomingPerDay } = await readJson(request);
        return NextResponse.json(await saveBotMinutesPerDay(user, { perDay, incomingPerDay }));
    });
}
