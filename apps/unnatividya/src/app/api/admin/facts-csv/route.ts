import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminSession } from "@/lib/admin-auth";
import { cmsWrite, readJson } from "@/lib/cms-api";
import { pool } from "@/lib/db";
import { CsvError } from "@/lib/facts-csv";
import { exportFactsCsv, importFactsCsv, planFactsImport } from "@/lib/facts-csv-server";
import { todayInIndia } from "@/lib/source-checks";

// Fees and eligibility spreadsheet (plan Q8). GET downloads it; POST previews an edited sheet or
// saves its changes as drafts.
export async function GET() {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "Sign in to the CMS again." }, { status: 401 });
  const csv = await exportFactsCsv(pool);
  return new NextResponse(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="unnatividya-fees-eligibility-${todayInIndia()}.csv"`, "Cache-Control": "no-store" } });
}

const schema = z.object({ csv: z.string().min(1).max(2_000_000), preview: z.boolean(), courseIds: z.array(z.string().min(1).max(200)).max(500).optional() }).strict();

export async function POST(request: Request) {
  return cmsWrite(async (db, session) => {
    const parsed = schema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "Choose a CSV file under 2 MB." }, { status: 400 });
    try {
      if (parsed.data.preview) {
        const { results } = await planFactsImport(db, parsed.data.csv);
        return NextResponse.json({ results });
      }
      const saved = await importFactsCsv(db, session.userId, parsed.data.csv, parsed.data.courseIds || []);
      return NextResponse.json({ saved });
    } catch (error) {
      if (error instanceof CsvError) return NextResponse.json({ error: error.message }, { status: 400 });
      throw error;
    }
  });
}
