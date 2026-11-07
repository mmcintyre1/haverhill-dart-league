import { NextRequest, NextResponse } from "next/server";
import { db, scrapeLog } from "@/lib/db";
import { desc, eq, inArray, sql } from "drizzle-orm";
import {
  summariseScrapeJson,
  type ScrapeHealth,
  type ScrapeSeasonSummary,
} from "@/lib/scrape-summary";

export const runtime = "nodejs";

function authorized(req: NextRequest) {
  const secret = process.env.SCRAPE_SECRET;
  if (!secret) return true;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

export type ScrapeRun = {
  id: number;
  createdAt: string;
  triggeredBy: string;
  status: string;
  playersUpdated: number;
  matchesUpdated: number;
  errorMessage: string | null;
  health: ScrapeHealth;
  warnings: string[];
  seasons: ScrapeSeasonSummary[];
};

/** Runs worth looking at. Kept as a list so it reads the same in the query
 *  and in the count, and so adding a state later can't make the two drift. */
const PROBLEM_HEALTHS: ScrapeHealth[] = ["warnings", "failed"];

// GET /api/admin/scrape-log?page=1&limit=20[&filter=problems]
// GET /api/admin/scrape-log?id=206   → one run's full debug record
export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);

  const idParam = url.searchParams.get("id");
  if (idParam) {
    const id = parseInt(idParam, 10);
    if (!Number.isFinite(id)) {
      return NextResponse.json({ error: "id must be a number" }, { status: 400 });
    }
    const [row] = await db
      .select({ id: scrapeLog.id, debugJson: scrapeLog.debugJson })
      .from(scrapeLog)
      .where(eq(scrapeLog.id, id));
    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
    let debug: unknown = null;
    try {
      debug = row.debugJson ? JSON.parse(row.debugJson) : null;
    } catch {
      debug = { unparseable: row.debugJson };
    }
    return NextResponse.json({ id: row.id, debug });
  }

  const page = Math.max(1, parseInt(url.searchParams.get("page") ?? "1", 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") ?? "20", 10) || 20));
  const problemsOnly = url.searchParams.get("filter") === "problems";

  // Filtering and paging both run in SQL off the stored verdict. Deriving it
  // on read instead would mean parsing every debug blob in the table to find
  // the twenty rows for one page, and these blobs carry whole sample payloads.
  const where = problemsOnly ? inArray(scrapeLog.health, PROBLEM_HEALTHS) : undefined;

  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      problems: sql<number>`count(*) filter (where ${scrapeLog.health} in ('warnings', 'failed'))::int`,
    })
    .from(scrapeLog);

  const rows = await db
    .select()
    .from(scrapeLog)
    .where(where)
    .orderBy(desc(scrapeLog.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);

  const runs: ScrapeRun[] = rows.map((r) => {
    // The per-phase detail is still derived here — it's only wanted for the
    // rows actually on screen, so there's nothing to gain by storing it.
    const summary = summariseScrapeJson(r.debugJson, r.status);
    let warnings = summary.warnings;
    if (r.warnings) {
      try {
        const stored = JSON.parse(r.warnings);
        if (Array.isArray(stored)) warnings = stored as string[];
      } catch { /* fall back to the derived list */ }
    }
    return {
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      triggeredBy: r.triggeredBy,
      status: r.status,
      playersUpdated: r.playersUpdated ?? 0,
      matchesUpdated: r.matchesUpdated ?? 0,
      errorMessage: r.errorMessage,
      // Prefer the verdict the row was filtered on, so what's shown can never
      // disagree with what the filter selected.
      health: (r.health as ScrapeHealth | null) ?? summary.health,
      warnings,
      seasons: summary.seasons,
    };
  });

  return NextResponse.json({
    runs,
    total: problemsOnly ? counts.problems : counts.total,
    totalAll: counts.total,
    totalProblems: counts.problems,
    page,
    limit,
  });
}
