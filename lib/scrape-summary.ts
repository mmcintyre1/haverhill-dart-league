// Reading a scrape's debug record and deciding whether the run was any good.
//
// This lives on its own because three callers need exactly the same verdict:
// the scraper (which stores it on the row as it writes it), the backfill that
// filled in the runs recorded before that, and the admin API (which still
// derives the per-phase detail on read). If they disagreed, the list would
// filter on one answer and display another.

export type ScrapeHealth = "clean" | "warnings" | "failed" | "unknown";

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
  matchesSkippedUnknownTeam: number | null;
  teamsBehindDc: number | null;
  sessionError: string | null;
};

export type ScrapeSeasonSummary = {
  key: string;
  ok: boolean;
  error: string | null;
  phases: ScrapePhaseSummary[];
};

export type ScrapeSummary = {
  health: ScrapeHealth;
  /** Plain-language problems. Empty when the run was genuinely clean. */
  warnings: string[];
  seasons: ScrapeSeasonSummary[];
};

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Judge a run on what it actually did.
 *
 *  Every scrape_log row says status "success", including the week of scrapes
 *  that read nothing at all — "success" only ever meant the run reached the
 *  end without throwing. So the verdict comes from the counters instead:
 *
 *    clean     everything it tried to read, it read
 *    warnings  finished, but didn't read everything
 *    failed    threw, or a season didn't complete
 *    unknown   recorded nothing to judge it by
 *
 *  `unknown` is not a tidier `clean`. Runs from before the scraper kept
 *  per-season counters have no evidence either way, and saying they were fine
 *  would be the same false reassurance this exists to replace. */
export function summariseScrapeDebug(debug: unknown, status: string): ScrapeSummary {
  const warnings: string[] = [];
  const seasons: ScrapeSeasonSummary[] = [];

  const root = (debug ?? {}) as Record<string, unknown>;
  const seasonResults = (root.seasonResults ?? {}) as Record<
    string,
    { ok?: boolean; error?: string; debug?: Record<string, unknown> }
  >;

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

      phases.push({
        phase,
        teams: teamNames.length || null,
        teamsFailed,
        recapsLoaded: num(d[`${phase}_segmentsLoaded`]),
        recapsFailed,
        scoresWritten: num(d[`${phase}_matchScoresUpdated`]),
        forfeitsAwarded: num(d[`${phase}_forfeitsAwarded`]),
        playersUpdated: num(d[`${phase}_playersUpdated`]),
        nameDriftResolved: num(d[`${phase}_nameDriftResolved`]),
        ghostsRemoved: num(d[`${phase}_ghostFixturesRemoved`]),
        matchesSkippedUnknownTeam: num(d[`${phase}_matchesSkippedUnknownTeam`]),
        teamsBehindDc: num(d[`${phase}_teamsBehindDc`]),
        sessionError,
      });

      const where = `${seasonName} ${phase === "REG" ? "regular season" : "playoffs"}`;
      if (sessionError) warnings.push(`${where}: couldn't start a DartConnect session, so nothing was refreshed.`);
      else if (teamsFailed > 0) warnings.push(`${where}: ${teamsFailed} of ${teamNames.length} teams wouldn't return their match history.`);
      if (recapsFailed && recapsFailed > 0) warnings.push(`${where}: ${recapsFailed} match recap${recapsFailed === 1 ? "" : "s"} failed to load.`);
      // A run that quietly dropped matches is not a clean run. This counter
      // exists because DartConnect served a partial team list and two whole
      // divisions stopped updating while the verdict still read "clean".
      const skippedTeams = num(d[`${phase}_matchesSkippedUnknownTeam`]);
      if (skippedTeams && skippedTeams > 0) {
        warnings.push(
          `${where}: ${skippedTeams} match${skippedTeams === 1 ? "" : "es"} couldn't be saved because ` +
          `DartConnect didn't identify both teams, so ${skippedTeams === 1 ? "it is" : "they are"} showing stale results.`
        );
      }
      // The broadest check there is: our match table against DC's own count.
      const behind = num(d[`${phase}_teamsBehindDc`]);
      if (behind && behind > 0) {
        warnings.push(
          `${where}: ${behind} team${behind === 1 ? " is" : "s are"} showing fewer played matches than ` +
          `DartConnect credits them with, so the site is behind on their results.`
        );
      }
      const skippedUnread = num(d[`${phase}_matchesSkippedUnread`]);
      if (skippedUnread && skippedUnread > 0) {
        warnings.push(
          `${where}: ${skippedUnread} match${skippedUnread === 1 ? "" : "es"} were left at their previous ` +
          `result because their recaps hadn't loaded.`
        );
      }
      const unreadable = d[`${phase}_unreadableHistoryRows`];
      if (Array.isArray(unreadable) && unreadable.length > 0) warnings.push(`${where}: DartConnect returned a match record we don't know how to read.`);
    }

    if (val.ok === false) warnings.push(`${seasonName}: the season failed to scrape${val.error ? ` — ${val.error}` : ""}.`);
    seasons.push({ key: seasonName, ok: val.ok !== false, error: val.error ?? null, phases });
  }

  const failed = status !== "success" || seasons.some((s) => !s.ok);
  const unverifiable = seasons.length === 0 || seasons.every((s) => s.phases.length === 0);
  const health: ScrapeHealth =
    failed ? "failed" :
    warnings.length > 0 ? "warnings" :
    unverifiable ? "unknown" :
    "clean";

  return { health, warnings, seasons };
}

/** Parse a stored debug blob and summarise it. Returns an unknown-health
 *  summary rather than throwing if the blob can't be read. */
export function summariseScrapeJson(raw: string | null, status: string): ScrapeSummary {
  if (!raw) return { health: status === "success" ? "unknown" : "failed", warnings: [], seasons: [] };
  try {
    return summariseScrapeDebug(JSON.parse(raw), status);
  } catch {
    return {
      health: "unknown",
      warnings: ["This run's debug record couldn't be read."],
      seasons: [],
    };
  }
}
