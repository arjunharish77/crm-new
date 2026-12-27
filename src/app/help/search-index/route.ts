import { NextResponse } from "next/server";
import { helpSearchIndex } from "@/lib/help/content";

// The words of every help page, fetched once by the browser when someone starts to search.
export const dynamic = "force-static";
export const GET = () => NextResponse.json(helpSearchIndex());
