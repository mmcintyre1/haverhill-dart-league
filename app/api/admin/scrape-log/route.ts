import { NextRequest, NextResponse } from "next/server";
import { db, scrapeLog } from "@/lib/db";
import { desc, eq, sql } from "drizzle-orm";

export const runtime = "nodejs";

function authorized(req: NextRequest) {
  const secret = process.env.SCRAPE_SECRET;
  if (!secret) return true;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

export type ScrapePhaseSummary = {
  phase: string;
  teams: number | null;
  teamsFailed: number;
  recapsLoaded: number | null;
  recapsFailed: number | null;
  scoresWritten: number | null;
  forfeitsAwarded: number | null;
  playersUpdated: number | null;
  nameDriftResolved: number | null;
  ghostsRemoved: number | null;
  sessionError: string | null;
};

export type ScrapeSeasonSummary = {
  key: string;
  ok: boolean;
  error: string | null;
  phases: ScrapePhaseSummary[];
};

export type ScrapeRun = {
  id: number;
  createdAt: string;
  triggeredBy: string;
  status: string;
  playersUpdated: number;
  matchesUpdated: number;
  errorMessage: string | null;
  /** What the run was really like, as opposed to whether it returned 200.
   *  "unknown" is for runs that recorded no per-season detail — early ones,
   *  before the scraper kept any. Those are not evidence of a good run, and
   *  saying "clean" about them would be the same false reassurance that let a
   *  week of empty scrapes go unnoticed. */
  health: "clean" | "warnings" | "failed" | "unknown";
  /** Plain-language problems. Empty when the run was genuinely clean. */
  warnings: string[];
  seasons: ScrapeSeasonSummary[];
};

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Pull the handful of numbers worth reading out of a scrape's debug blob.
 *
 *  The blob also holds sample payloads (one full history entry, one full
 *  competitor row) that are large and of no use in a list, so this is a
 *  summary rather than a trim — the raw blob stays available per-run via
 *  ?id=, for when something actually needs digging into. */
function summarise(raw: string | null): { seasons: ScrapeSeasonSummary[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!raw) return { seasons: [], warnings };

  let debug: Record<string, unknown>;
  try {
    debug = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { seasons: [], warnings: ["This run's debug record couldn't be read."] };
  }

  const seasonResults = (debug.seasonResults ?? {}) as Record<
    string,
    { ok?: boolean; error?: string; debug?: Record<string, unknown> }
  >;

  const seasons: ScrapeSeasonSummary[] = [];
  for (const [key, val] of Object.entries(seasonResults)) {
    const d = val.debug ?? {};
    const seasonName = key.replace(/^\d+_/, "");
    const phases: ScrapePhaseSummary[] = [];

    for (const phase of ["REG", "POST"]) {
      const perTeam = d[`${phase}_historyPerTeam`] as Record<string, number | string> | undefined;
      const sessionError = (d[`${phase}_sessionError`] as string | undefined) ?? null;
      // A phase that never ran leaves nothing behind at all — skip it rather
      // than showing a row of dashes.
      if (!perTeam && sessionError == null && d[`${phase}_segmentsLoaded`] == null) continue;

      const teamNames = perTeam ? Object.keys(perTeam) : [];
      // A team's entry is its history row count on success, an "err: …" string on failure.
      const teamsFailed = teamNames.filter((n) => typeof perTeam![n] === "string").length;

      const recapsFailed = num(d[`${phase}_fetchFailures`]);
      const recapsLoaded = num(d[`${phase}_segmentsLoaded`]);

      phases.push({
        phase,
        teams: teamNames.length || null,
        teamsFailed,
        recapsLoaded,
        recapsFailed,
        scoresWritten: num(d[`${phase}_matchScoresUpdated`]),
        forfeitsAwarded: num(d[`${phase}_forfeitsAwarded`]),
        playersUpdated: num(d[`${phase}_playersUpdated`]),
        nameDriftResolved: num(d[`${phase}_nameDriftResolved`]),
        ghostsRemoved: num(d[`${phase}_ghostFixturesRemoved`]),
        sessionError,
      });

      const where = `${seasonName} ${phase === "REG" ? "regular season" : "playoffs"}`;
      if (sessionError) warnings.push(`${where}: couldn't start a DartConnect session, so nothing was refreshed.`);
      else if (teamsFailed > 0) warnings.push(`${where}: ${teamsFailed} of ${teamNames.length} teams wouldn't return their match history.`);
      if (recapsFailed && recapsFailed > 0) warnings.push(`${where}: ${recapsFailed} match recap${recapsFailed === 1 ? "" : "s"} failed to load.`);
      const unreadable = d[`${phase}_unreadableHistoryRows`];
      if (Array.isArray(unreadable) && unreadable.length > 0) warnings.push(`${where}: DartConnect returned a match record we don't know how to read.`);
    }

    if (val.ok === false) warnings.push(`${seasonName}: the season failed to scrape${val.error ? ` — ${val.error}` : ""}.`);
    seasons.push({ key: seasonName, ok: val.ok !== false, error: val.error ?? null, phases });
  }

  return { seasons, warnings };
}

// GET /api/admin/scrape-log?page=1&limit=20   → paginated runs with a summary
// GET /api/admin/scrape-log?id=206            → one run's full debug record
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

  const [{ total }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(scrapeLog);

  const rows = await db
    .select()
    .from(scrapeLog)
    .orderBy(desc(scrapeLog.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);

  const runs: ScrapeRun[] = rows.map((r) => {
    const { seasons, warnings } = summarise(r.debugJson);
    const failed = r.status !== "success" || seasons.some((s) => !s.ok);
    // No per-season detail means nothing was recorded to judge, not that
    // there was nothing wrong.
    const unverifiable = seasons.length === 0 || seasons.every((s) => s.phases.length === 0);
    return {
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      triggeredBy: r.triggeredBy,
      status: r.status,
      playersUpdated: r.playersUpdated ?? 0,
      matchesUpdated: r.matchesUpdated ?? 0,
      errorMessage: r.errorMessage,
      health: failed ? "failed" : warnings.length > 0 ? "warnings" : unverifiable ? "unknown" : "clean",
      warnings,
      seasons,
    };
  });

  return NextResponse.json({ runs, total, page, limit });
}
