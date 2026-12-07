import Link from "next/link";
import VenueToggle from "@/components/VenueToggle";
import NewsCarousel from "@/components/NewsCarousel";
import { db, seasons, matches, newsPosts, teams, seasonsNewestFirst } from "@/lib/db";
import { eq, desc, asc, and, or, gt, ne, isNull, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { formatShortDate } from "@/lib/format";
import { dcRecapUrl } from "@/lib/dartconnect";
import { ForfeitBadge } from "@/app/components/ForfeitBadge";

export const revalidate = 86400;

async function getActiveSeason() {
  // Prefer the current active season, but only if it's publicly visible — a
  // season hidden pending publish shouldn't blank out the homepage. Fall back
  // to the most recent visible season otherwise (mirrors the other pages).
  const visibleSeasons = await db
    .select()
    .from(seasons)
    .where(eq(seasons.visible, true))
    .orderBy(seasonsNewestFirst);
  return visibleSeasons.find((s) => s.isActive) ?? visibleSeasons[0] ?? null;
}

async function getNews() {
  return db
    .select()
    .from(newsPosts)
    .where(ne(newsPosts.hidden, true))
    .orderBy(desc(newsPosts.publishedAt))
    .limit(10);
}

async function getNextRound(seasonId: number) {
  const homeTeams = alias(teams, "home_teams");

  // The next round's date, resolved in SQL and from real fixtures only.
  // Divisions with an odd number of teams leave a BYE row sitting at status
  // "P" for every week ever played, so by midseason the pending list is mostly
  // stale byes. Reading a capped page of pending rows and picking the date out
  // of it in memory let those byes fill the cap and push real matches off the
  // end: on Dec 08, with 26 stale byes ahead of it, division A rendered 2 of
  // its 4. Resolving the date first means nothing competes for a row budget.
  const [next] = await db
    .select({ schedDate: matches.schedDate })
    .from(matches)
    .where(
      and(
        eq(matches.seasonId, seasonId),
        eq(matches.status, "P"),
        isNotNull(matches.homeTeamName),
        isNotNull(matches.awayTeamName)
      )
    )
    .orderBy(asc(matches.schedDate), asc(matches.roundSeq))
    .limit(1);

  if (!next) return null;
  const nextDate = next.schedDate ?? null;

  // Byes on that date are wanted, since they render as "BYE" opposite the team
  // sitting out. They're excluded from choosing the date, not from the round.
  const nextMatches = await db
    .select({
      id: matches.id,
      roundSeq: matches.roundSeq,
      schedDate: matches.schedDate,
      prettyDate: matches.prettyDate,
      divisionName: matches.divisionName,
      homeTeamName: matches.homeTeamName,
      awayTeamName: matches.awayTeamName,
      homeTeamVenueName: homeTeams.venueName,
      homeTeamVenueAddress: homeTeams.venueAddress,
      homeTeamVenuePhone: homeTeams.venuePhone,
    })
    .from(matches)
    .leftJoin(homeTeams, eq(matches.homeTeamId, homeTeams.id))
    .where(
      and(
        eq(matches.seasonId, seasonId),
        eq(matches.status, "P"),
        nextDate === null
          ? isNull(matches.schedDate)
          : eq(matches.schedDate, nextDate)
      )
    )
    .orderBy(asc(matches.roundSeq));

  if (nextMatches.length === 0) return null;

  const byDivision = new Map<string, typeof nextMatches>();
  for (const m of nextMatches) {
    const key = m.divisionName ?? "";
    if (!byDivision.has(key)) byDivision.set(key, []);
    byDivision.get(key)!.push(m);
  }

  return {
    // The round number comes off a real fixture: a bye row can carry a
    // different roundSeq than the week it sits in.
    round:
      nextMatches.find((m) => m.homeTeamName && m.awayTeamName)?.roundSeq ??
      nextMatches[0].roundSeq,
    schedDate: nextDate,
    divisions: [...byDivision.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([divisionName, divMatches]) => ({ divisionName, matches: divMatches })),
  };
}

async function getLastRound(seasonId: number) {
  // Same shape as getNextRound: resolve the date in SQL, then read that date.
  // Byes can't crowd this one out (they're status "P" with no score), but
  // capping the read and filtering afterwards would fail the same way as soon
  // as one round's results outgrew the cap.
  const played = or(eq(matches.status, "C"), gt(matches.homeScore!, 0));

  const [last] = await db
    .select({ schedDate: matches.schedDate })
    .from(matches)
    .where(
      and(eq(matches.seasonId, seasonId), played, isNotNull(matches.schedDate))
    )
    .orderBy(desc(matches.schedDate))
    .limit(1);

  // schedDate is required above because Postgres sorts NULLs first on DESC, so
  // one undated result would otherwise become "last week" for the whole site.
  if (!last?.schedDate) return null;
  const lastDate = last.schedDate;

  const lastMatches = await db
    .select()
    .from(matches)
    .where(
      and(
        eq(matches.seasonId, seasonId),
        played,
        eq(matches.schedDate, lastDate)
      )
    )
    .orderBy(asc(matches.roundSeq));

  if (lastMatches.length === 0) return null;

  const byDivision = new Map<string, typeof lastMatches>();
  for (const m of lastMatches) {
    const key = m.divisionName ?? "";
    if (!byDivision.has(key)) byDivision.set(key, []);
    byDivision.get(key)!.push(m);
  }

  return {
    round: lastMatches[0].roundSeq,
    schedDate: lastDate,
    divisions: [...byDivision.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([divisionName, divMatches]) => ({ divisionName, matches: divMatches })),
  };
}


export default async function HomePage() {
  const [season, news] = await Promise.all([getActiveSeason(), getNews()]);

  const [nextRound, lastRound] = season
    ? await Promise.all([getNextRound(season.id), getLastRound(season.id)])
    : [null, null];

  return (
    <div className="space-y-10">
      {/* ── Hero + News (side-by-side on desktop, stacked on mobile) ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Hero */}
        <div className="relative rounded-2xl overflow-hidden bg-slate-900 border border-slate-800 shadow-2xl">
          <div className="absolute inset-0 bg-gradient-to-br from-amber-600/20 via-transparent to-transparent pointer-events-none" />
          <div className="relative px-8 py-10 flex flex-col h-full">
            <div>
              <div className="flex items-center gap-3 mb-3">
                <span className="text-amber-400 text-3xl select-none">◎</span>
                <span className="text-xs font-semibold uppercase tracking-widest text-amber-500">
                  {process.env.LEAGUE_NAME}
                </span>
              </div>
              <h1 className="text-3xl sm:text-4xl font-bold text-white leading-tight mb-3">
                Home of Tuesday Night Darts
              </h1>
              <p className="text-slate-400 text-base">
                {season
                  ? nextRound
                    ? `${season.name} is underway. Follow standings, results, and player stats all season long.`
                    : lastRound
                    ? `The ${season.name} season has wrapped up. Browse final standings, results, and player stats.`
                    : `${season.name} is set — schedule and stats will appear here once play begins.`
                  : "Stats, schedules, and results for every week of the season."}
              </p>
            </div>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link
                href="/leaderboard"
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold px-4 py-2 transition-colors"
              >
                View Leaderboard →
              </Link>
              <Link
                href="/matches"
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-medium px-4 py-2 border border-slate-700 transition-colors"
              >
                This Week's Matches
              </Link>
              {season && process.env.DC_LEAGUE_ID && (
                <a
                  href={`https://tv.dartconnect.com/league/${process.env.DC_LEAGUE_ID}/${season.id}/standings`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-sm font-medium px-4 py-2 border border-slate-700 transition-colors"
                >
                  DartConnect ↗
                </a>
              )}
            </div>
          </div>
        </div>

        {/* News */}
        <div className="flex flex-col">
          <div className="flex items-center gap-3 mb-4">
            <h2 className="text-lg font-semibold text-slate-100">News &amp; Announcements</h2>
            <div className="flex-1 h-px bg-slate-800" />
          </div>

          <NewsCarousel posts={news} />
        </div>
      </div>

      {/* ── Quick Look: Next Up + Last Week ── */}
      {(nextRound || lastRound) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* Next Up */}
          {nextRound && (
            <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
              <div className="bg-slate-800/60 px-4 py-2.5 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">
                  Next Up
                </span>
                <span className="text-xs text-slate-400">
                  {formatShortDate(nextRound.schedDate)}
                </span>
              </div>
              <div className="divide-y divide-slate-800">
                {nextRound.divisions.map((d, i) => (
                  <details key={d.divisionName} className="group" open>
                    <summary className="px-3 py-2 flex items-center gap-2 cursor-pointer hover:bg-slate-800/40 transition-colors list-none [&::-webkit-details-marker]:hidden select-none">
                      <span className="text-[0.6rem] text-slate-600 transition-transform duration-150 group-open:rotate-90 inline-block shrink-0">▸</span>
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        {d.divisionName || "—"}
                      </span>
                      <span className="text-[11px] text-slate-600">· {d.matches.length} match{d.matches.length === 1 ? "" : "es"}</span>
                    </summary>
                    <div className="divide-y divide-slate-800/60">
                      {d.matches.map((m) => (
                        <div
                          key={m.id}
                          className="px-3 py-2 flex items-center text-sm"
                        >
                          <span className={`flex-1 min-w-0 font-medium text-right truncate pr-1 ${m.awayTeamName ? "text-slate-200" : "text-slate-600 italic"}`}>
                            {m.awayTeamName || "BYE"}
                          </span>
                          <span className="w-8 shrink-0 text-center text-slate-600 text-xs font-semibold">@</span>
                          <span className={`flex-1 min-w-0 font-medium truncate pl-1 ${m.homeTeamName ? "text-slate-200" : "text-slate-600 italic"}`}>
                            {m.homeTeamName || "BYE"}
                          </span>
                          <div className="hidden lg:block w-40 shrink-0 ml-2 pl-2 border-l border-slate-700/60 min-w-0">
                            {m.homeTeamVenueName && (
                              <VenueToggle
                                name={m.homeTeamVenueName}
                                address={m.homeTeamVenueAddress}
                                phone={m.homeTeamVenuePhone}
                                showCity={false}
                              />
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
              <div className="px-4 py-2 border-t border-slate-800">
                <Link href="/matches" className="text-xs text-slate-500 hover:text-amber-400 transition-colors">
                  Full schedule →
                </Link>
              </div>
            </div>
          )}

          {/* Last Week */}
          {lastRound && (
            <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
              <div className="bg-slate-800/60 px-4 py-2.5 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Last Week
                </span>
                <span className="text-xs text-slate-400">
                  {formatShortDate(lastRound.schedDate)}
                </span>
              </div>
              <div className="divide-y divide-slate-800">
                {lastRound.divisions.map((d, i) => (
                  <details key={d.divisionName} className="group" open>
                    <summary className="px-3 py-2 flex items-center gap-2 cursor-pointer hover:bg-slate-800/40 transition-colors list-none [&::-webkit-details-marker]:hidden select-none">
                      <span className="text-[0.6rem] text-slate-600 transition-transform duration-150 group-open:rotate-90 inline-block shrink-0">▸</span>
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        {d.divisionName || "—"}
                      </span>
                      <span className="text-[11px] text-slate-600">· {d.matches.length} match{d.matches.length === 1 ? "" : "es"}</span>
                    </summary>
                    <div className="divide-y divide-slate-800/60">
                      {d.matches.map((m) => {
                        const hw = (m.homeScore ?? 0) > (m.awayScore ?? 0);
                        const aw = (m.awayScore ?? 0) > (m.homeScore ?? 0);
                        return (
                          <div
                            key={m.id}
                            className="px-3 py-2 flex items-center gap-2 text-sm"
                          >
                            <span className={`flex-1 text-right truncate font-medium ${hw ? "text-white" : "text-slate-400"}`}>
                              {m.homeTeamName}
                            </span>
                            <span className="text-slate-200 font-bold tabular-nums text-xs shrink-0">
                              {m.homeScore} – {m.awayScore}
                            </span>
                            <span className={`flex-1 truncate font-medium ${aw ? "text-white" : "text-slate-400"}`}>
                              {m.awayTeamName}
                            </span>
                            <span className="w-5 shrink-0 flex items-center justify-end">
                              {m.forfeitedByTeamId != null && (
                                <ForfeitBadge
                                  compact
                                  teamName={m.forfeitedByTeamId === m.homeTeamId ? m.homeTeamName : m.awayTeamName}
                                />
                              )}
                              {m.dcGuid && (
                                <a
                                  href={dcRecapUrl(m.dcGuid)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label="View on DartConnect"
                                  className="text-red-700 hover:text-red-500 transition-colors"
                                >
                                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                                    <circle cx="12" cy="12" r="10"/>
                                    <circle cx="12" cy="12" r="5"/>
                                    <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>
                                  </svg>
                                </a>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </details>
                ))}
              </div>
              <div className="px-4 py-2 border-t border-slate-800">
                <Link href="/matches" className="text-xs text-slate-500 hover:text-amber-400 transition-colors">
                  All results →
                </Link>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
