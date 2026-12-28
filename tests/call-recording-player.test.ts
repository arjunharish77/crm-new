import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchRecording, nextSpeed, playTime } from "@/lib/call-recording";

const answer = (body: BodyInit, init: ResponseInit) => vi.stubGlobal("fetch", vi.fn(async () => new Response(body, init)));
afterEach(() => vi.unstubAllGlobals());

describe("the recording player", () => {
  it("writes times and steps through the speeds", () => {
    expect([0, 9.7, 254, 3729, NaN].map(playTime)).toEqual(["0:00", "0:09", "4:14", "1:02:09", "0:00"]);
    expect([nextSpeed(1), nextSpeed(1.5), nextSpeed(2)]).toEqual([1.5, 2, 1]);
  });

  it("asks only the CRM's own address, once for listening and once for a file", async () => {
    answer(new Uint8Array([1, 2]), { status: 200, headers: { "content-type": "audio/wav", "Content-Disposition": 'attachment; filename="call-c1.wav"' } });
    const { file, name } = await fetchRecording("c1", "DOWNLOAD");
    expect(file.size).toBe(2);
    expect(name).toBe("call-c1.wav");
    expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual(["/api/telephony/call-recordings/c1/media?action=DOWNLOAD"]);
  });

  it("says what is wrong, and whether trying again can help", async () => {
    answer("You don't have access to this recording.", { status: 403 });
    await expect(fetchRecording("c1", "PLAY")).rejects.toMatchObject({ message: "You don't have access to this recording.", final: true });
    answer("The dialler didn't return the recording. Try again in a moment.", { status: 502 });
    await expect(fetchRecording("c1", "PLAY")).rejects.toMatchObject({ final: false });
    answer("<html>Bad gateway</html>", { status: 504 });
    await expect(fetchRecording("c1", "PLAY")).rejects.toMatchObject({ message: "The recording couldn't be opened. Try again in a moment.", final: false });
    answer(JSON.stringify({ message: "Too many requests -- please slow down." }), { status: 429 });
    await expect(fetchRecording("c1", "PLAY")).rejects.toMatchObject({ message: "Too many requests at once. Wait a moment, then try again.", final: false });
  });
});
