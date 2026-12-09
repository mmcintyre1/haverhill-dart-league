import { eq, and, or, gt, inArray, isNull } from "drizzle-orm";
import { summariseScrapeDebug } from "./scrape-summary";
import { db, seasons, divisions, teams, players, playerStats, playerWeekStats, matches, scrapeLog, playerSeasonTeams, scoringConfig, adminAlerts, playerStatAdjustments } from "./db";
import { parseCricketNotable, gameType, setWinner, guidToFakeId, parseDcMatchId, normalizeName } from "./scrape-utils";
import { weekKeyToISODate } from "./format";
import {
  fetchLeaguePageProps,
  fetchStandingsPageProps,
  fetchPlayerStandings,
  fetchLineups,
  normalizeLineups,
  fetchTeamMatchHistory,
  parseNonDcMatch,
  fetchGameSegments,
  fetchMatchData,
  fetchMatchPlayerStats,
  fetchLeaderboard,
  fetchTeamVenues,
  getCSRFCookies,
  decodeHtmlEntities,
  type DCMatch,
  type DCPlayerStat,
  type DCGameLeg,
  type DCMatchData,
  type DCMatchInfo,
  type DCMatchPlayerStats,
  type DCSeason,
  type DCForfeitSet,
  type DCNonDcMatch,
} from "./dartconnect";

// ── Types ─────────────────────────────────────────────────────────────────────

type Competitor = Record<string, unknown>;
// A roster entry carries its team's stable identifier, never just the name.
// DC returns team names HTML-escaped in some endpoints ("Kings &amp; Queens")
// and decoded in others, so resolving a team by name string silently fails
// for any team with an entity in its name — leaving that entire roster with
// a null team and division.
type PlayerWithTeam = DCPlayerStat & {
  _teamName: string;
  _teamDcId: number | null;      // DC's team id — set on the live roster path
  _teamSerialId: number | null;  // our teams.id — set on the DB fallback path
};

interface MatchMeta {
  homeTeamId: string;   // DC integer as string, may be "__unknown__"
  awayTeamId: string;
  weekKey: string;      // DC "27 Jan 2026" format
  roundSeq: number | null;
}

interface G3Config {
  include180: boolean;
  includeRo9: boolean;
  includeHout: boolean;
  includeRo6b: boolean;
  include100p: boolean;
  includeRnds: boolean;
  includeBulls: boolean;
  includePerfect: boolean;
}

interface WeekAccum {
  opponentTeam: string;
  setWins: number; setLosses: number;
  crktWins: number; crktLosses: number;
  col601Wins: number; col601Losses: number;
  col501Wins: number; col501Losses: number;
  hundredPlus: number;
  oneEighty: number;
  ro9: number;
  hOut: number;
  ldg: number;
  rnds: number;
  mpr: string | null;
  ppr: string | null;
}

function emptyWeek(opponentTeam: string): WeekAccum {
  return {
    opponentTeam,
    setWins: 0, setLosses: 0,
    crktWins: 0, crktLosses: 0,
    col601Wins: 0, col601Losses: 0,
    col501Wins: 0, col501Losses: 0,
    hundredPlus: 0, oneEighty: 0, ro9: 0, hOut: 0, ldg: 999, rnds: 0,
    mpr: null, ppr: null,
  };
}

interface PlayerAccum {
  dcId: string;
  name: string;
  teamName: string;
  setWins: number; setLosses: number;
  crktWins: number; crktLosses: number;
  col601Wins: number; col601Losses: number;
  col501Wins: number; col501Losses: number;
  hundredPlus: number;
  cricketRnds: number;
  oneEighty: number;
  ro9: number;
  hOut: number;
  minDarts501: number;
  zeroOnePointsTotal: number;
  zeroOneDartsTotal: number;
  crktMarksTotal: number;
  crktDartsTotal: number;
  /** True once any forfeited set's throwing has been subtracted for this
   *  player — DC's leaderboard MPR still counts it, so prefer ours. */
  hasVoidedThrows: boolean;
  ro6b: number;
  weekHundredPlus: Map<string, number>;
  weeksPlayed: Set<string>;
  opponentNames: string[];
  weekStats: Map<string, WeekAccum>;
}

function emptyAccum(dcId: string, name: string, teamName: string): PlayerAccum {
  return {
    dcId, name, teamName,
    setWins: 0, setLosses: 0,
    crktWins: 0, crktLosses: 0,
    col601Wins: 0, col601Losses: 0,
    col501Wins: 0, col501Losses: 0,
    hundredPlus: 0, cricketRnds: 0, oneEighty: 0, ro9: 0, hOut: 0, minDarts501: 999,
    zeroOnePointsTotal: 0, zeroOneDartsTotal: 0,
    crktMarksTotal: 0, crktDartsTotal: 0, hasVoidedThrows: false,
    ro6b: 0,
    weekHundredPlus: new Map(),
    weeksPlayed: new Set(),
    opponentNames: [],
    weekStats: new Map(),
  };
}

/** Pair a recap's `opponents[]` entries to the home and away sides.
 *  `opponents` carries no team id — the label really is the only link DC gives
 *  us here — but both `home_label` and `opponents[].name` are HTML-escaped, and
 *  inconsistently so across calls. Decode and normalise BOTH sides before
 *  comparing: matching a decoded label against a raw name silently missed for
 *  every team with an ampersand in its name ("Kings & Queens" vs
 *  "Kings &amp; Queens"), which quietly dropped those matches off the
 *  authoritative league_points score onto the segments-derived fallback. */
function splitOpponents(matchInfo: DCMatchInfo | undefined) {
  const opponents = matchInfo?.opponents ?? [];
  const norm = (s?: string | null) =>
    s ? (decodeHtmlEntities(s) ?? s).trim().toLowerCase() : null;
  const homeLabel = norm(matchInfo?.home_label);
  // No label at all → fall back to positional order. Label present but
  // unmatched → leave both unset rather than guessing the orientation.
  const homeOpp = homeLabel != null ? opponents.find((o) => norm(o.name) === homeLabel) : opponents[0];
  const awayOpp = homeOpp != null ? opponents.find((o) => o !== homeOpp) : opponents[1];
  return { homeOpp, awayOpp };
}

/** Record a data-quality issue for admin review. Deduped on (matchId, type,
 *  message) so re-scraping the same match doesn't spam duplicate alerts.
 *
 *  Respects "Ignore": if a human has marked this (matchId, type) as never
 *  actionable, nothing is raised. That check is deliberately on the issue and
 *  not on the message, because alert text embeds computed scores — keying on
 *  the message would let a one-point change resurrect something the admin
 *  already retired. The real case: a set DartConnect deleted outright, which
 *  the leg tally can never reconcile no matter how many times we look. */
async function raiseAlert(
  seasonId: number, matchId: number | null, type: string, message: string,
  dcGuid?: string | null, dcGuid2?: string | null
) {
  const [ignoredHere] = await db
    .select({ id: adminAlerts.id })
    .from(adminAlerts)
    .where(and(
      eq(adminAlerts.seasonId, seasonId),
      matchId != null ? eq(adminAlerts.matchId, matchId) : isNull(adminAlerts.matchId),
      eq(adminAlerts.type, type),
      eq(adminAlerts.ignored, true),
    ))
    .limit(1);
  if (ignoredHere) return;

  await db
    .insert(adminAlerts)
    .values({ seasonId, matchId, type, message, dcGuid: dcGuid ?? null, dcGuid2: dcGuid2 ?? null })
    .onConflictDoUpdate({
      target: [adminAlerts.matchId, adminAlerts.type, adminAlerts.message],
      // Reopen it if this exact issue was previously resolved and just
      // recurred — a rescan finding the same problem again should never stay
      // silently marked fixed.
      set: { resolved: false, autoResolvedAt: null },
    });
}

/** Auto-resolve any open alert of this (matchId, type) when a rescrape
 *  re-checks the same condition and it no longer holds — distinct from a
 *  human clicking Dismiss (autoResolvedAt marks which one happened), so an
 *  issue that's actually still wrong doesn't just quietly vanish unnoticed. */
async function autoResolveAlert(seasonId: number, matchId: number | null, type: string) {
  await db
    .update(adminAlerts)
    .set({ resolved: true, autoResolvedAt: new Date() })
    .where(and(
      eq(adminAlerts.seasonId, seasonId),
      matchId != null ? eq(adminAlerts.matchId, matchId) : isNull(adminAlerts.matchId),
      eq(adminAlerts.type, type),
      eq(adminAlerts.resolved, false),
      eq(adminAlerts.ignored, false),
    ));
}

async function backfillArchivedMetadata(
  archivedSeasons: DCSeason[],
  debug: Record<string, unknown>
): Promise<void> {
  if (archivedSeasons.length === 0) return;
  let ok = 0;
  for (const s of archivedSeasons) {
    try {
      type ArchComp = Record<string, unknown>;
      let comps: ArchComp[] = [];
      try {
        const props = await fetchStandingsPageProps(s.id);
        comps = (props.competitors ?? []) as ArchComp[];
      } catch { /* very old seasons may not have standings */ }
      if (comps.length === 0) { ok++; continue; }

      const divIdMap = new Map<number, number>();
      for (const comp of comps) {
        const dcDivId = comp.division_id != null ? Number(comp.division_id) : null;
        if (dcDivId == null) continue;
        const [row] = await db
          .insert(divisions)
          .values({ dcId: dcDivId, seasonId: s.id, name: String(comp.division ?? "") })
          .onConflictDoUpdate({ target: [divisions.dcId, divisions.seasonId], set: { name: String(comp.division ?? "") } })
          .returning({ id: divisions.id });
        if (row) divIdMap.set(dcDivId, row.id);
      }

      for (const comp of comps) {
        const dcTeamId = Number(comp.id);
        if (!dcTeamId) continue;
        const dcDivId = comp.division_id != null ? Number(comp.division_id) : null;
        await db
          .insert(teams)
          .values({
            dcId: dcTeamId,
            seasonId: s.id,
            divisionId: dcDivId != null ? (divIdMap.get(dcDivId) ?? null) : null,
            name: String(comp.team_name ?? comp.name ?? ""),
            dcWins: comp.win != null ? Number(comp.win) : null,
            dcLosses: comp.loss != null ? Number(comp.loss) : null,
            dcLeaguePoints: comp.league_points != null ? Number(comp.league_points) : null,
            dcRank: comp.rank != null ? Number(comp.rank) : null,
          })
          .onConflictDoUpdate({
            target: [teams.dcId, teams.seasonId],
            set: {
              divisionId: dcDivId != null ? (divIdMap.get(dcDivId) ?? null) : null,
              dcWins: comp.win != null ? Number(comp.win) : null,
              dcLosses: comp.loss != null ? Number(comp.loss) : null,
              dcLeaguePoints: comp.league_points != null ? Number(comp.league_points) : null,
              dcRank: comp.rank != null ? Number(comp.rank) : null,
            },
          });
      }
      ok++;
    } catch (e) {
      debug.archivedSeasonErrors = [
        ...((debug.archivedSeasonErrors as string[]) ?? []),
        `Season ${s.id}: ${e instanceof Error ? e.message : String(e)}`,
      ];
    }
  }
  debug.archivedSeasonsProcessed = ok;
}

// ── loadPostSeedGuids ─────────────────────────────────────────────────────────
// Returns match GUIDs already in the DB for this season's POST matches.
// Prevents losing data when DC's history API has a delay returning new GUIDs.

async function loadPostSeedGuids(
  seasonId: number,
  dcTeamToSerialId: Map<number, number>
): Promise<Map<string, MatchMeta>> {
  const result = new Map<string, MatchMeta>();
  try {
    const serialToDcId = new Map<number, number>();
    for (const [dcId, serialId] of dcTeamToSerialId) serialToDcId.set(serialId, dcId);
    const existing = await db
      .select({ dcGuid: matches.dcGuid, homeTeamId: matches.homeTeamId, awayTeamId: matches.awayTeamId, prettyDate: matches.prettyDate })
      .from(matches)
      .where(and(eq(matches.seasonId, seasonId), eq(matches.seasonStatus, "POST")));
    for (const m of existing) {
      if (!m.dcGuid || result.has(m.dcGuid)) continue;
      const homeDcId = m.homeTeamId ? String(serialToDcId.get(m.homeTeamId) ?? "__unknown__") : "__unknown__";
      const awayDcId = m.awayTeamId ? String(serialToDcId.get(m.awayTeamId) ?? "__unknown__") : "__unknown__";
      result.set(m.dcGuid, {
        homeTeamId: homeDcId,
        awayTeamId: awayDcId,
        weekKey: m.prettyDate ?? "",
        roundSeq: null,
      });
    }
  } catch { /* non-fatal */ }
  return result;
}

// ── scrapePhase ───────────────────────────────────────────────────────────────
// Single parameterized pass for both REG and POST seasons.
// Called twice per scrape: once with phase="REG" (empty seedGuids, full leaderboardMpr),
// once with phase="POST" (DB-seeded GUIDs, empty leaderboardMpr).

async function scrapePhase(
  targetSeasonId: number,
  phase: "REG" | "POST",
  teamCompetitors: Competitor[],
  dcTeamToSerialId: Map<number, number>,
  dateToRoundSeq: Map<string, number>,
  seedGuids: Map<string, MatchMeta>,
  g3: G3Config,
  leaderboardMprByName: Map<string, string>,
  debug: Record<string, unknown>
): Promise<{ playersUpdated: number; matchScoresUpdated: number }> {

  // ── C. Roster + history per team ────────────────────────────────────────────
  const roster: PlayerWithTeam[] = [];
  const seenPlayerIds = new Set<number>();
  const matchMeta = new Map<string, MatchMeta>();
  const historyDebug: Record<string, number | string> = {};
  let sampleHistoryEntry: unknown = null;

  // A match entered by hand in DC's "Non-DC Match" form is filed in match
  // history with no recap to fetch (see parseNonDcMatch). Collect those, plus
  // the points each team earned in its *played* matches, so step I3 can place
  // the result and cross-check it against DC's own standings.
  const nonDcMatches = new Map<string, DCNonDcMatch>();
  const playedPointsByTeam = new Map<number, number>();
  const unreadableHistoryRows: string[] = [];
  let historyRowsSeen = 0;

  // One session for the whole loop. This used to re-fetch cookies twice per
  // team, which meant 4 requests per team instead of 2 — half of DC's rate
  // budget spent re-establishing a session that never changes.
  //
  // If DC won't give us one at all, every call in this phase would fail as a
  // CSRF mismatch. Say that once, as itself, rather than letting 30 teams each
  // report it as their own missing history — and don't throw, because an
  // uncaught failure here abandons the whole season and scrape_log records
  // "success" regardless, so nobody would hear about it.
  //
  // Deliberately never auto-resolved: resolving by type would let whichever
  // phase ran last clear what the other just raised. Dismiss it instead; it
  // re-fires on its own if it happens again.
  let sessionCookies: { xsrf: string; session: string };
  try {
    sessionCookies = await getCSRFCookies();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    debug[`${phase}_sessionError`] = msg;
    console.log(`[scrape] ${phase} could not start a DC session: ${msg}`);
    await raiseAlert(
      targetSeasonId, null, "dc_session_failed",
      `DartConnect wouldn't start a session for the ${phase === "REG" ? "regular season" : "playoff"} pass, so ` +
      `nothing was refreshed from it on this run. Everything already on the site is unchanged — it is not wrong, ` +
      `just not newer. Usually DC throttling; re-run Data Refresh in a few minutes. (${msg})`
    );
    return { playersUpdated: 0, matchScoresUpdated: 0 };
  }

  // Clear last run's fetch failures up front; any that recur are re-raised
  // below. (These alerts aren't tied to a match, so they can't be resolved
  // individually by matchId — resolve the type, then let failures speak.)
  await autoResolveAlert(targetSeasonId, null, "team_history_fetch_failed");

  for (const team of teamCompetitors) {
    const teamId = String(team.id);
    const teamName = String(team.team_name ?? team.name ?? "");

    // Roster fetch — failures must not suppress the history fetch
    try {
      const c = sessionCookies;
      const res = await fetchPlayerStandings(targetSeasonId, { season_status: phase, opponent_guid: teamId }, c);
      const rosterFromTeam = res.roster ?? [];
      console.log(`[scrape] ${phase} roster team=${teamName}(${teamId}): ${rosterFromTeam.length} players, keys=${Object.keys(res).join(",")}`);
      for (const p of rosterFromTeam) {
        const pid = (p as unknown as Record<string, unknown>).id as number;
        if (!seenPlayerIds.has(pid)) {
          seenPlayerIds.add(pid);
          roster.push({
            ...(p as DCPlayerStat),
            _teamName: teamName,
            _teamDcId: Number.isFinite(Number(teamId)) ? Number(teamId) : null,
            _teamSerialId: null,
          });
        }
      }
    } catch (e) {
      console.log(`[scrape] ${phase} roster team=${teamName}(${teamId}) ERROR: ${e instanceof Error ? e.message : String(e)}`);
    }

    // History fetch — separate try-catch
    try {
      const c = sessionCookies;
      const history = await fetchTeamMatchHistory(targetSeasonId, teamId, c, phase);
      historyDebug[teamName] = history.length;
      historyRowsSeen += history.length;
      if (!sampleHistoryEntry && history.length > 0) sampleHistoryEntry = history[0];
      for (const entry of history) {
        const nonDcMatch = parseNonDcMatch(entry);
        if (nonDcMatch) {
          // Both teams' histories carry the same record, so key by DC's own id.
          nonDcMatches.set(nonDcMatch.recordId, nonDcMatch);
          continue;
        }

        const guid = entry.match_id;
        // A real recap guid is 24 hex characters. Anything else that isn't a
        // non-DC match is something DC has started doing that we don't read
        // yet — report it rather than dropping it. Silently skipping these is
        // how a forfeited match stayed invisible for a week.
        if (!guid || !/^[0-9a-f]{24}$/i.test(guid)) {
          unreadableHistoryRows.push(`${teamName}: ${JSON.stringify(entry).slice(0, 300)}`);
          continue;
        }

        // Points this team took from a played match, totalled for the step-I3
        // cross-check. opponent_index says which of DC's two opponent slots the
        // team we asked about occupies; it is only ever null on a forfeit.
        const oppIdx = entry.opponent_index != null ? Number(entry.opponent_index) : null;
        if (oppIdx === 0 || oppIdx === 1) {
          const pts = Number(oppIdx === 0 ? entry.op0_league_standings_points : entry.op1_league_standings_points);
          if (Number.isFinite(pts)) {
            playedPointsByTeam.set(Number(teamId), (playedPointsByTeam.get(Number(teamId)) ?? 0) + pts);
          }
        }

        const entryRoundSeq = entry.round_seq != null ? Number(entry.round_seq) : null;
        if (!matchMeta.has(guid)) {
          matchMeta.set(guid, {
            homeTeamId: entry.side === "Home" ? teamId : "__unknown__",
            awayTeamId: entry.side === "Away" ? teamId : "__unknown__",
            weekKey: entry.match_start_date ?? "",
            roundSeq: entryRoundSeq,
          });
        } else {
          const meta = matchMeta.get(guid)!;
          if (meta.homeTeamId === "__unknown__") meta.homeTeamId = teamId;
          if (meta.awayTeamId === "__unknown__") meta.awayTeamId = teamId;
          if (meta.roundSeq == null && entryRoundSeq != null) meta.roundSeq = entryRoundSeq;
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      historyDebug[teamName] = `err: ${msg}`;
      console.log(`[scrape] ${phase} history team=${teamName}(${teamId}) ERROR: ${msg}`);
      // A failed history fetch means none of this team's completed matches get
      // their scores refreshed — the site keeps showing whatever it had. That
      // used to be visible only in the scrape debug blob, so a team sat on a
      // stale score for days without anyone knowing. Surface it.
      await raiseAlert(
        targetSeasonId, null, "team_history_fetch_failed",
        `${decodeHtmlEntities(teamName) ?? teamName}: DartConnect wouldn't return this team's match history, so their ` +
        `completed matches were skipped and may be showing an out-of-date score. Usually transient — ` +
        `re-run the scrape. (${msg})`
      );
    }
  }

  // Merge seed GUIDs — won't overwrite GUIDs already found from history
  for (const [guid, meta] of seedGuids) {
    if (!matchMeta.has(guid)) matchMeta.set(guid, meta);
  }

  // Round inference: assign roundSeq to history matches using date offset from known lineup rounds
  {
    const isoEntries = Array.from(dateToRoundSeq.entries())
      .filter(([k]) => /^\d{4}-/.test(k))
      .sort(([a], [b]) => a.localeCompare(b));
    if (isoEntries.length > 0) {
      const [minDate, minRound] = isoEntries[0];
      const minMs = new Date(minDate).getTime();
      const inferred: Record<string, number> = {};
      for (const meta of matchMeta.values()) {
        const isoDate = weekKeyToISODate(meta.weekKey);
        if (!isoDate || isoDate >= minDate || dateToRoundSeq.has(isoDate)) continue;
        const daysBack = Math.round((minMs - new Date(isoDate).getTime()) / 86400000);
        if (daysBack > 0 && daysBack % 7 === 0) {
          const inferredRound = minRound - daysBack / 7;
          if (inferredRound > 0) {
            dateToRoundSeq.set(isoDate, inferredRound);
            inferred[isoDate] = inferredRound;
          }
        }
      }
      if (Object.keys(inferred).length > 0) debug.inferredRounds = inferred;
    }
  }

  // DB roster fallback: if fetchPlayerStandings returned nothing for all teams,
  // seed the roster from existing playerSeasonTeams for this season so we can still
  // update stats. DC IDs are already in the players table from prior scrapes.
  if (roster.length === 0 && phase === "REG") {
    try {
      const dbPlayers = await db
        .select({ dcGuid: players.dcGuid, name: players.name, teamName: playerSeasonTeams.teamName, teamId: playerSeasonTeams.teamId })
        .from(players)
        .innerJoin(
          playerSeasonTeams,
          and(eq(players.id, playerSeasonTeams.playerId), eq(playerSeasonTeams.seasonId, targetSeasonId))
        );
      for (const p of dbPlayers) {
        const [firstName, ...rest] = (p.name ?? "").split(" ");
        roster.push({
          id: parseInt(p.dcGuid ?? "0"),
          player_first_name: firstName ?? "",
          player_last_name: rest.join(" "),
          player_rank: null,
          matches: 0, legs: 0, wins: 0, points_01: 0, darts_01: 0, marks_cr: 0, darts_cr: 0, ppr: null, mpr: null, lw: null,
          _teamName: p.teamName ?? "",
          _teamDcId: null,
          _teamSerialId: p.teamId ?? null,
        } as PlayerWithTeam);
      }
      debug[`${phase}_rosterFallbackToDb`] = roster.length;
      console.log(`[scrape] ${phase} roster fallback from DB: ${roster.length} players`);
    } catch (e) {
      console.log(`[scrape] ${phase} roster DB fallback failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  debug[`${phase}_sampleHistoryEntry`] = sampleHistoryEntry;
  debug[`${phase}_rosterLength`] = roster.length;
  debug[`${phase}_matchGuids`] = matchMeta.size;
  debug[`${phase}_historyPerTeam`] = historyDebug;
  console.log(`[scrape] ${phase} phase C done: roster=${roster.length}, matchGuids=${matchMeta.size}, historyPerTeam=${JSON.stringify(historyDebug)}`);

  // ── D. Fetch segments + authoritative scores + per-match player stats ────────
  const guids = Array.from(matchMeta.keys());
  const segmentsMap = new Map<string, DCGameLeg[][]>();
  const matchDataMap = new Map<string, DCMatchData>();
  const matchPlayerStatsMap = new Map<string, DCMatchPlayerStats>();

  const fetchFailures: string[] = [];
  const why = (r: PromiseRejectedResult) =>
    r.reason instanceof Error ? r.reason.message : String(r.reason);

  await Promise.allSettled(
    guids.map(async (guid) => {
      const [sets, matchData, pStats] = await Promise.allSettled([
        fetchGameSegments(guid),
        fetchMatchData(guid),
        fetchMatchPlayerStats(guid),
      ]);
      if (sets.status === "fulfilled") segmentsMap.set(guid, sets.value);
      else fetchFailures.push(`segments: ${why(sets)}`);
      if (matchData.status === "fulfilled") matchDataMap.set(guid, matchData.value);
      else fetchFailures.push(`match: ${why(matchData)}`);
      if (pStats.status === "fulfilled") matchPlayerStatsMap.set(guid, pStats.value);
      else fetchFailures.push(`players: ${why(pStats)}`);
    })
  );
  debug[`${phase}_segmentsLoaded`] = segmentsMap.size;
  debug[`${phase}_matchPlayerStatsLoaded`] = matchPlayerStatsMap.size;
  // The old counter read rejections off the OUTER promise, which never rejects
  // — the inner allSettled swallows everything — so it reported 0 errors no
  // matter what. DartConnect changed its page markup in Oct 2026 and every
  // recap fetch threw for a week while this quietly said "0 errors, 0 loaded".
  debug[`${phase}_fetchFailures`] = fetchFailures.length;
  debug[`${phase}_fetchFailureSample`] = [...new Set(fetchFailures)].slice(0, 3);

  // Did we get every recap this phase depends on? Player stats are rebuilt
  // from the recaps, so a partial read means the accumulators are missing
  // whole nights for whoever played in the matches that failed.
  const recapsComplete =
    guids.length === 0 ||
    (segmentsMap.size === guids.length && matchPlayerStatsMap.size === guids.length);
  debug[`${phase}_recapsComplete`] = recapsComplete;

  if (guids.length > 0 && segmentsMap.size < guids.length) {
    const missed = guids.length - segmentsMap.size;
    await raiseAlert(
      targetSeasonId, null, "recap_fetch_failed",
      `${missed} of ${guids.length} match recaps could not be read from DartConnect, so those results aren't on the site. ` +
      `${segmentsMap.size === 0 ? "NONE loaded, which usually means DC changed its page format. " : ""}` +
      `First error: ${[...new Set(fetchFailures)][0] ?? "unknown"}`
    );
  } else if (guids.length > 0) {
    // Only clear it when this phase actually had matches to read. The POST
    // phase normally has none, and an unconditional clear here would wipe the
    // REG phase's alert moments after raising it.
    await autoResolveAlert(targetSeasonId, null, "recap_fetch_failed");
  }

  // ── Forfeited sets ──────────────────────────────────────────────────────────
  // League rule: on a game forfeit the no-show's name is lined out and no darts
  // count, so a forfeited set contributes NOTHING to a player's stats except
  // the win and the loss. DC nonetheless keeps leftover leg data for these
  // sets, and it can be nonsense — one real forfeited set records a side
  // "winning" on 102 marks against 342 — so the whole set is excluded from
  // every throwing stat rather than trusted.
  //
  // Built once here, before stats are accumulated, and reused by step I.
  // /matches/'s `is_forfeit` is the structured signal; DC's free-text
  // "Set #N: Set Forfeited by X" notes are a fallback for the forfeits it
  // records only as prose. Across one full season, 9 matches had a forfeit:
  // 7 carried both signals, 1 only `is_forfeit`, 1 only a note. setNum is
  // 1-indexed to match /games/'s set_index and DC's own "Set #N" wording;
  // DCForfeitSet.setIndex is 0-indexed, hence the + 1.
  // isNull = a joint forfeit, where both teams invalidated themselves. Nobody
  // wins it and nobody loses it; the set is wiped. An ordinary forfeit has a
  // winner and effectively no loser, since there's no player to pin a loss on.
  interface ForfeitInfo { setNum: number; forfeitingTeam: string; fs?: DCForfeitSet; message: string; isNull?: boolean }
  const forfeitsByGuid = new Map<string, ForfeitInfo[]>();
  for (const [guid, meta] of matchMeta) {
    const matchData = matchDataMap.get(guid);
    if (!matchData) continue;
    const nameFor = (dcTeamId: string) => {
      const t = teamCompetitors.find((c) => String(c.id) === dcTeamId);
      return decodeHtmlEntities(String(t?.team_name ?? t?.name ?? "")) ?? "";
    };
    const homeName = nameFor(meta.homeTeamId);
    const awayName = nameFor(meta.awayTeamId);

    const noteBySetNum = new Map<number, string>();
    for (const note of [
      ...(matchData.matchInfo?.notes?.sets ?? []),
      ...(matchData.matchInfo?.notes?.games ?? []),
    ]) {
      if (!note || !/forfeit/i.test(note)) continue;
      const m = note.match(/^Set #(\d+): /i);
      if (m) noteBySetNum.set(Number(m[1]), note);
    }

    const list: ForfeitInfo[] = [];
    for (const fs of matchData.forfeitSets) {
      const setNum = fs.setIndex + 1;
      if (fs.isForfeitBoth) {
        // Both sides forfeited: still a forfeited set, so none of its throwing
        // counts — it just has no winner to credit. Skipping it outright (as
        // this did before) let a nulled game's marks and notables through.
        list.push({
          setNum, forfeitingTeam: "", fs, isNull: true,
          message: noteBySetNum.get(setNum) ?? `Set #${setNum}: forfeited by both teams`,
        });
        continue;
      }
      const forfeitingTeam = fs.homeWin ? awayName : homeName;
      list.push({
        setNum, forfeitingTeam, fs,
        message: noteBySetNum.get(setNum) ?? `Set #${setNum}: Set Forfeited by ${forfeitingTeam}`,
      });
    }
    for (const [setNum, message] of noteBySetNum) {
      if (list.some((f) => f.setNum === setNum)) continue;
      const m = message.match(/forfeited by (.+?)\.?$/i);
      list.push({ setNum, forfeitingTeam: m ? m[1].trim() : "", message });
    }
    if (list.length > 0) forfeitsByGuid.set(guid, list);
  }
  debug[`${phase}_forfeitedSets`] = [...forfeitsByGuid.values()].reduce((n, l) => n + l.length, 0);

  // ── Name drift ──────────────────────────────────────────────────────────────
  // /games/ turn data carries only a player's NAME, and DC's spelling there
  // drifts from the roster's: "Fran` Donoghue" for "Fran Donoghue", "Steve
  // Sirios" for "Steve Sirois", "Aracyles Dejesus" for "Aracelys Dejesus".
  // Every one of those silently dropped that player's whole night, because the
  // accumulator lookup simply missed. /matches/ attributes the same labels to
  // sets WITH the DC player id, so a drifted name can be resolved to the right
  // player. Four players over ten match appearances were affected this season.
  const labelToDcIdByGuid = new Map<string, Map<string, string>>();
  for (const [guid, matchData] of matchDataMap) {
    const labelToDcId = new Map<string, string>();
    const labelsByDcId = new Map<string, Set<string>>();
    for (const { label, dcId } of matchData.playerIds) {
      if (!dcId) continue;
      const name = normalizeName(label);
      if (!name || name === "-SHORT-") continue;
      labelToDcId.set(name, dcId);
      if (!labelsByDcId.has(dcId)) labelsByDcId.set(dcId, new Set());
      labelsByDcId.get(dcId)!.add(name);
    }
    // Drop any id DC stamped on more than one player in the same match. Seen
    // for real: one guid on both Chuck Stanley and Shannon Barhanys. Trusting
    // it would merge two players' stats, which is worse than the drift.
    for (const [dcId, names] of labelsByDcId) {
      if (names.size > 1) for (const n of names) labelToDcId.delete(n);
    }
    if (labelToDcId.size > 0) labelToDcIdByGuid.set(guid, labelToDcId);
  }

  /** True when this set was forfeited, so none of its throwing counts. */
  const isForfeitedSet = (guid: string, setNum: number | null | undefined): boolean =>
    setNum != null && (forfeitsByGuid.get(guid) ?? []).some((f) => f.setNum === setNum);

  // ── Which match row an alert is allowed to name ──────────────────────────────
  // admin_alerts.match_id is a foreign key, so an alert may only ever point at
  // a row we actually hold. DC's league_match_id names one *only* when the
  // schedule endpoint gave us that row: an archived season returns no lineups
  // at all, so all of its rows are history-only and keyed by
  // guidToFakeId(guid) instead. Passing DC's id then violated the foreign key
  // and the failed insert took the whole season's scrape down with it — which
  // is why Spring 2026 could not be rescraped at all, while Fall (whose
  // lineups do resolve) never hit it. Resolve by the recap guid, which is
  // unique on matches, and only fall back to DC's id if we really hold it.
  const localMatchIds = new Set<number>();
  const localIdByGuid = new Map<string, number>();
  for (const r of await db
    .select({ id: matches.id, dcGuid: matches.dcGuid })
    .from(matches)
    .where(eq(matches.seasonId, targetSeasonId))) {
    localMatchIds.add(r.id);
    if (r.dcGuid) localIdByGuid.set(r.dcGuid, r.id);
  }
  /** The id of our own row for this recap, or null when we hold none yet. */
  const alertableMatchId = (g: string, dcMatchId: number | null): number | null =>
    localIdByGuid.get(g) ?? (dcMatchId != null && localMatchIds.has(dcMatchId) ? dcMatchId : null);

  // ── E. Build player accumulators from segments ──────────────────────────────
  const accumByName = new Map<string, PlayerAccum>();
  // Same accumulators, indexed by DC player id. The per-turn data in /games/
  // carries only a player's name, so name has to stay the primary key for stat
  // accumulation — but wherever DC *does* hand us an id (forfeit sets in
  // /matches/), resolve through this instead, so a label that doesn't match the
  // roster spelling can't silently drop the credit on the floor.
  const accumByDcId = new Map<string, PlayerAccum>();
  for (const p of roster) {
    const s = p as unknown as Record<string, unknown>;
    const firstName = String(s.player_first_name ?? "").trim();
    const lastName  = String(s.player_last_name  ?? "").trim();
    const playerName = normalizeName([firstName, lastName].filter(Boolean).join(" "));
    if (!playerName) continue;
    const dcId = s.id != null ? String(s.id) : "";
    if (!accumByName.has(playerName)) {
      accumByName.set(playerName, emptyAccum(dcId, playerName, String(s._teamName ?? "")));
    }
    if (dcId) accumByDcId.set(dcId, accumByName.get(playerName)!);
  }

  /** Map a name as DC wrote it in this match onto the rostered player's name.
   *  Rostered spelling wins when it matches, since that is already id-derived;
   *  otherwise fall back to the per-set DC id, which is what rescues a drifted
   *  name. Returns the input unchanged when neither resolves, so genuinely
   *  unknown names still behave as before. */
  const unresolvedNames = new Map<string, Set<string>>();
  const canonicalName = (guid: string, rawName: string | null | undefined): string => {
    const n = normalizeName(String(rawName ?? ""));
    if (!n || accumByName.has(n)) return n;
    const dcId = labelToDcIdByGuid.get(guid)?.get(n);
    const acc = dcId ? accumByDcId.get(dcId) : undefined;
    if (acc) {
      debug[`${phase}_nameDriftResolved`] = (Number(debug[`${phase}_nameDriftResolved`]) || 0) + 1;
      return acc.name;
    }
    // Neither the roster nor a DC id knows this name, so every stat for it is
    // about to be dropped. That used to happen in silence — it's how two
    // players went a whole season with no record at all. Flag it instead.
    if (n !== "-SHORT-") {
      if (!unresolvedNames.has(guid)) unresolvedNames.set(guid, new Set());
      unresolvedNames.get(guid)!.add(n);
    }
    return n;
  };

  for (const [guid, sets] of segmentsMap) {
    const meta = matchMeta.get(guid);
    if (!meta) continue;
    const { homeTeamId, awayTeamId, weekKey } = meta;
    const homeTeamName = String((t => t?.team_name ?? t?.name ?? "")(teamCompetitors.find((t) => String(t.id) === homeTeamId)));
    const awayTeamName = String((t => t?.team_name ?? t?.name ?? "")(teamCompetitors.find((t) => String(t.id) === awayTeamId)));
    const matchHomePlayers = new Set<string>();
    const matchAwayPlayers = new Set<string>();
    // Each player may appear in at most one set per game type (0 or 1 times) —
    // legs within a single best-of-3 set naturally repeat the same players,
    // so this counts distinct SETS per (player, game type), not legs.
    const gameTypeSetsByPlayer = new Map<string, Map<string, number>>();

    for (const legs of sets) {
      if (legs.length === 0) continue;
      const type = gameType(legs[0].game_name ?? "");
      // A forfeited set contributes nothing here: not its throwing, and not a
      // win or loss off legs DC may have recorded for a game nobody played.
      // Forfeit results are credited in step I, from the player attribution
      // /matches/ carries, which is the only trustworthy source for one.
      const isForfeited = isForfeitedSet(guid, legs[0]?.set_index);
      const winner = setWinner(legs);

      const homePlayers = new Set<string>();
      const awayPlayers = new Set<string>();
      for (const leg of legs) {
        for (const turn of leg.turns ?? []) {
          // "-SHORT-" is DC's placeholder name for a missing roster slot
          // when a team plays a set short-handed — not a real player, and
          // legitimately can recur across several sets in one match (each
          // time a different real player is the one actually missing), so
          // it must never be treated as a real person for lineup-mistake
          // checks (playing both sides, repeating a game type) below.
          const hn = canonicalName(guid, turn.home?.name);
          const an = canonicalName(guid, turn.away?.name);
          if (hn && hn !== "-SHORT-") homePlayers.add(hn);
          if (an && an !== "-SHORT-") awayPlayers.add(an);
        }
      }
      for (const p of homePlayers) matchHomePlayers.add(p);
      for (const p of awayPlayers) matchAwayPlayers.add(p);
      // A forfeited set was never actually played, so it must not count
      // toward "this player played two sets of the same game type".
      if (!isForfeited) {
        if (!gameTypeSetsByPlayer.has(type)) gameTypeSetsByPlayer.set(type, new Map());
        const typeCounts = gameTypeSetsByPlayer.get(type)!;
        for (const p of new Set([...homePlayers, ...awayPlayers])) {
          typeCounts.set(p, (typeCounts.get(p) ?? 0) + 1);
        }
      }

      function awardSet(
        playerSet: Set<string>,
        isWinner: boolean,
        opponentPlayers: Set<string>,
        opponentTeamName: string
      ) {
        for (const pname of playerSet) {
          const acc = accumByName.get(pname);
          if (!acc) continue;
          acc.weeksPlayed.add(weekKey);
          for (const oppName of opponentPlayers) acc.opponentNames.push(oppName);
          if (!acc.weekStats.has(weekKey)) acc.weekStats.set(weekKey, emptyWeek(opponentTeamName));
          const w = acc.weekStats.get(weekKey)!;
          if (isWinner) {
            acc.setWins++; w.setWins++;
            if (type === "crkt") { acc.crktWins++;   w.crktWins++;   }
            else if (type === "601") { acc.col601Wins++; w.col601Wins++; }
            else if (type === "501") { acc.col501Wins++; w.col501Wins++; }
          } else {
            acc.setLosses++; w.setLosses++;
            if (type === "crkt") { acc.crktLosses++;   w.crktLosses++;   }
            else if (type === "601") { acc.col601Losses++; w.col601Losses++; }
            else if (type === "501") { acc.col501Losses++; w.col501Losses++; }
          }
        }
      }

      if (!isForfeited) {
        awardSet(homePlayers, winner === 0, awayPlayers, awayTeamName);
        awardSet(awayPlayers, winner === 1, homePlayers, homeTeamName);
      }

      // Everything below this point is throwing data — marks, darts, points,
      // notables, low-dart games. None of it counts for a forfeited set.
      if (isForfeited) continue;

      for (const leg of legs) {
        const is501Tiebreaker = type === "501" && leg.set_game_number === 3;
        const isCrktG3 = type === "crkt" && leg.set_game_number === 3;

        for (const turn of leg.turns ?? []) {
          for (const side of ["home", "away"] as const) {
            const t = turn[side];
            if (!t?.name) continue;
            const acc = accumByName.get(canonicalName(guid, t.name));
            if (!acc) continue;
            const is01   = type === "601" || type === "501";
            const isCrkt = type === "crkt";
            const score01   = is01 ? (typeof t.turn_score === "number" ? t.turn_score : Number(t.turn_score ?? 0)) : 0;
            const remaining = t.current_score;
            const w = acc.weekStats.get(weekKey);

            if (is01 && score01 >= 100 && (!is501Tiebreaker || g3.include100p || (g3.includePerfect && score01 === 180))) {
              acc.hundredPlus += score01;
              acc.weekHundredPlus.set(weekKey, (acc.weekHundredPlus.get(weekKey) ?? 0) + score01);
              if (w) w.hundredPlus += score01;
            }
            if (is01 && score01 === 180 && (!is501Tiebreaker || g3.include180)) { acc.oneEighty++; if (w) w.oneEighty++; }
            if (is01 && remaining === 0 && score01 > 100 && (!is501Tiebreaker || g3.includeHout)) {
              if (score01 > acc.hOut) acc.hOut = score01;
              if (w && score01 > w.hOut) w.hOut = score01;
            }
            if (isCrkt) {
              const { marks, bulls } = parseCricketNotable(t.notable);
              if (marks >= 6 && (!isCrktG3 || g3.includeRnds || (g3.includePerfect && marks === 9))) {
                acc.cricketRnds += marks;
                if (w) w.rnds += marks;
              }
              if (marks === 9 && (!isCrktG3 || g3.includeRo9)) { acc.ro9++; if (w) w.ro9++; }
              if (bulls >= 4 && (!isCrktG3 || g3.includeBulls)) {
                acc.cricketRnds += bulls;
                if (w) w.rnds += bulls;
              }
              if (bulls >= 6 && (!isCrktG3 || g3.includeRo6b)) { acc.ro6b++; }
            }
          }
        }

        if (type === "501") {
          for (const side of ["home", "away"] as const) {
            const sideIdx = side === "home" ? 0 : 1;
            if (leg.winner_index !== sideIdx) continue;
            const darts = leg[side]?.darts_thrown;
            if (darts == null || darts <= 0) continue;
            const sideNames = side === "home" ? homePlayers : awayPlayers;
            for (const pname of sideNames) {
              const acc = accumByName.get(pname);
              if (!acc) continue;
              const w = acc.weekStats.get(weekKey);
              if (darts < acc.minDarts501) acc.minDarts501 = darts;
              if (w && darts < w.ldg) w.ldg = darts;
            }
          }
        }
      }
    }

    // Evaluated once per match, after all its sets are processed — these
    // checks were previously (wrongly) nested inside the per-set loop above,
    // which meant they ran against a partially-built accumulator on every
    // set and could flip-flop between raising and auto-resolving within a
    // single scrape run.
    const alertMatchId = alertableMatchId(guid, matchDataMap.get(guid)?.matchInfo?.league_match_id ?? null);

    // A player can't legitimately appear for both teams in one match — this
    // is always a DC lineup entry mistake (wrong name assigned to a slot),
    // not a legal play scenario, so we can flag it with full confidence.
    const bothSidesPlayers = [...matchHomePlayers].filter((p) => matchAwayPlayers.has(p));
    if (bothSidesPlayers.length > 0) {
      await raiseAlert(
        targetSeasonId, alertMatchId, "player_both_sides",
        `${homeTeamName} vs ${awayTeamName}: ${bothSidesPlayers.join(", ")} ${bothSidesPlayers.length === 1 ? "is" : "are"} listed playing for both teams — almost certainly a lineup mix-up in DC, not a real result.`,
        guid
      );
    } else {
      await autoResolveAlert(targetSeasonId, alertMatchId, "player_both_sides");
    }

    // A player may play at most one set of a given game type per match
    // (cricket, 601, 501 — 0 or 1 times each, never two separate sets).
    const gameTypeDisplay: Record<string, string> = { crkt: "Cricket", "601": "601", "501": "501" };
    const repeatOffenders: string[] = [];
    for (const [type, playerCounts] of gameTypeSetsByPlayer) {
      for (const [player, count] of playerCounts) {
        if (count > 1) repeatOffenders.push(`${player} (${gameTypeDisplay[type] ?? type} x${count})`);
      }
    }
    if (repeatOffenders.length > 0) {
      // DC's segments feed has been observed corrupting itself around a
      // forfeit — duplicating a *different* set's players into the
      // forfeited set's slot, which looks identical to a real repeat.
      // When this match also has a forfeit note, say so explicitly rather
      // than confidently pointing at a lineup mistake that isn't real.
      const hasForfeitNote = [
        ...(matchDataMap.get(guid)?.matchInfo?.notes?.sets ?? []),
        ...(matchDataMap.get(guid)?.matchInfo?.notes?.games ?? []),
      ].some((n) => n && /forfeit/i.test(n));
      const caveat = hasForfeitNote
        ? " This match also has a forfeit — DC's data has been seen duplicating a different set's players into the forfeited slot, which can look identical to a real repeat. Verify against DC's own match report/box score before assuming a lineup error."
        : " Check the lineup in DC.";
      await raiseAlert(
        targetSeasonId, alertMatchId, "player_repeat_game_type",
        `${homeTeamName} vs ${awayTeamName}: ${repeatOffenders.join(", ")} played more than one set of the same game type — should be 0 or 1 per game type.${caveat}`,
        guid
      );
    } else {
      await autoResolveAlert(targetSeasonId, alertMatchId, "player_repeat_game_type");
    }

    const unknown = [...(unresolvedNames.get(guid) ?? [])];
    if (unknown.length > 0) {
      await raiseAlert(
        targetSeasonId, alertMatchId, "unknown_player",
        `${homeTeamName} vs ${awayTeamName}: ${unknown.join(", ")} ${unknown.length === 1 ? "doesn't match" : "don't match"} ` +
        `any player on the season roster, and DartConnect attached no player id to the set either — so every stat from ` +
        `this match for ${unknown.length === 1 ? "them" : "them"} has been dropped. Usually a spelling difference in DC; check the match's lineup.`,
        guid
      );
    } else {
      await autoResolveAlert(targetSeasonId, alertMatchId, "unknown_player");
    }
  }

  // ── F. Merge per-match player stats (MPR, PPR, season aggregates) ───────────
  const dcNum = (v: unknown): number => {
    const n = parseFloat(String(v ?? 0).replace(/,/g, ""));
    return isNaN(n) ? 0 : n;
  };

  for (const [guid, playerMatchStats] of matchPlayerStatsMap) {
    const meta = matchMeta.get(guid);
    if (!meta) continue;
    const weekKey = meta.weekKey;

    // DC's per-match totals include every set it recorded, forfeits and all.
    // Total the forfeited sets' legs per player so they can be taken back
    // out. Summing perLeg reproduces DC's own aggregates exactly (verified
    // across a full match), so this subtracts cleanly rather than drifting.
    const voided = new Map<string, { pts01: number; darts01: number; marks: number; crktDarts: number }>();
    for (const leg of playerMatchStats.perLeg) {
      if (!isForfeitedSet(guid, leg.set_number)) continue;
      const key = canonicalName(guid, leg.name);
      const v = voided.get(key) ?? { pts01: 0, darts01: 0, marks: 0, crktDarts: 0 };
      const darts = dcNum(leg.darts_thrown);
      if (/cricket/i.test(leg.game_name ?? "")) {
        v.marks += dcNum(leg.marks_scored);
        v.crktDarts += darts;
      } else {
        v.pts01 += dcNum(leg.points_scored);
        v.darts01 += darts;
      }
      voided.set(key, v);
    }

    for (const ps of playerMatchStats.players) {
      const nameKey = canonicalName(guid, ps.name);
      const acc = accumByName.get(nameKey);
      if (!acc) continue;
      const v = voided.get(nameKey);
      const w = acc.weekStats.get(weekKey);

      const pts01     = dcNum(ps.points_scored_01)     - (v?.pts01 ?? 0);
      const dts01     = dcNum(ps.darts_thrown_01)      - (v?.darts01 ?? 0);
      const marks     = dcNum(ps.cricket_marks_scored) - (v?.marks ?? 0);
      const crktDarts = dcNum(ps.cricket_darts_thrown) - (v?.crktDarts ?? 0);
      if (v) acc.hasVoidedThrows = true;

      if (w) {
        // With a set voided, DC's own per-match average still counts it —
        // recompute from what's left. Without one, keep DC's value as before.
        if (v) {
          if (crktDarts > 0) w.mpr = ((marks * 3) / crktDarts).toFixed(2);
          if (dts01 > 0) w.ppr = ((pts01 * 3) / dts01).toFixed(2);
        } else {
          if (ps.cricket_average && parseFloat(ps.cricket_average) > 0) w.mpr = ps.cricket_average;
          const avgPpr = parseFloat(ps.average_01);
          if (!isNaN(avgPpr) && avgPpr > 0) w.ppr = ps.average_01;
        }
      }

      if (dts01 > 0) {
        acc.zeroOnePointsTotal += pts01;
        acc.zeroOneDartsTotal  += dts01;
      }
      if (crktDarts > 0) {
        acc.crktMarksTotal += marks;
        acc.crktDartsTotal += crktDarts;
      }
    }
  }

  // ── F2. Apply manual stat adjustments (e.g. singles forfeits DC doesn't
  //        attribute to a player) — merged before SOS so it factors into
  //        both the adjusted player's own record and opponents' SOS inputs.
  const adjustments = await db
    .select({
      playerName: players.name,
      teamName: playerSeasonTeams.teamName,
      gameType: playerStatAdjustments.gameType,
      winsDelta: playerStatAdjustments.winsDelta,
      lossesDelta: playerStatAdjustments.lossesDelta,
      weekKey: playerStatAdjustments.weekKey,
    })
    .from(playerStatAdjustments)
    .innerJoin(players, eq(players.id, playerStatAdjustments.playerId))
    .leftJoin(playerSeasonTeams, and(
      eq(playerSeasonTeams.playerId, playerStatAdjustments.playerId),
      eq(playerSeasonTeams.seasonId, playerStatAdjustments.seasonId)
    ))
    .where(and(eq(playerStatAdjustments.seasonId, targetSeasonId), eq(playerStatAdjustments.phase, phase)));

  for (const adj of adjustments) {
    if (!accumByName.has(adj.playerName)) {
      accumByName.set(adj.playerName, emptyAccum("", adj.playerName, adj.teamName ?? ""));
    }
    const acc = accumByName.get(adj.playerName)!;
    acc.setWins += adj.winsDelta;
    acc.setLosses += adj.lossesDelta;
    if (adj.gameType === "crkt") { acc.crktWins += adj.winsDelta; acc.crktLosses += adj.lossesDelta; }
    else if (adj.gameType === "601") { acc.col601Wins += adj.winsDelta; acc.col601Losses += adj.lossesDelta; }
    else if (adj.gameType === "501") { acc.col501Wins += adj.winsDelta; acc.col501Losses += adj.lossesDelta; }

    if (adj.weekKey) {
      if (!acc.weekStats.has(adj.weekKey)) acc.weekStats.set(adj.weekKey, emptyWeek("(adjustment)"));
      const w = acc.weekStats.get(adj.weekKey)!;
      w.setWins += adj.winsDelta;
      w.setLosses += adj.lossesDelta;
      if (adj.gameType === "crkt") { w.crktWins += adj.winsDelta; w.crktLosses += adj.lossesDelta; }
      else if (adj.gameType === "601") { w.col601Wins += adj.winsDelta; w.col601Losses += adj.lossesDelta; }
      else if (adj.gameType === "501") { w.col501Wins += adj.winsDelta; w.col501Losses += adj.lossesDelta; }
      acc.weeksPlayed.add(adj.weekKey);
    }
  }

  // ── G. Compute win% for SOS (REG only) ──────────────────────────────────────
  const playerWinPct = new Map<string, number>();
  if (phase === "REG") {
    for (const [name, acc] of accumByName) {
      const total = acc.setWins + acc.setLosses;
      playerWinPct.set(name, total > 0 ? acc.setWins / total : 0);
    }
  }

  // ── I. Upsert matches ────────────────────────────────────────────────────────
  let matchScoresUpdated = 0;
  let forfeitsAwarded = 0;

  // Precompute how many distinct guids claim each real match id (DC's
  // league_match_id) this run. Duplicate detection must be decided from
  // this — not by comparing a guid against whatever's already stored on the
  // row in the DB, which always looks like "not a duplicate" the moment
  // you're looking at the guid that's already adopted, even when a second,
  // still-unresolved guid for the same match exists elsewhere in this same
  // run's matchMeta.
  const guidsByRealMatchId = new Map<number, string[]>();
  for (const [g] of matchMeta) {
    const realId = matchDataMap.get(g)?.matchInfo?.league_match_id;
    if (realId == null) continue;
    if (!guidsByRealMatchId.has(realId)) guidsByRealMatchId.set(realId, []);
    guidsByRealMatchId.get(realId)!.push(g);
  }

  // Which 1-indexed set numbers a given recap actually contains.
  //
  // /games/ is the authority here: it reports the sets of that session only.
  // /matches/ cannot be mixed in, because on a split match it reports the
  // sets of the WHOLE match. The second fragment of K&Q vs Berkeley (1 Sep)
  // holds sets 4-11 and says total_sets: 8, yet its /matches/ segments list
  // all of 1-11 — so unioning the two made the fragment look like it overlaps
  // the first, the disjoint test below failed, and a match that should have
  // merged to 8-3 stayed on the site as the 1-2 first fragment.
  //
  // /games/ can come back thin, and then we genuinely don't know: returning
  // nothing makes the caller decline to merge, which is the safe direction.
  const setNumsForGuid = (g: string): number[] => {
    const nums = new Set<number>();
    for (const legs of segmentsMap.get(g) ?? []) {
      const si = legs[0]?.set_index;
      if (si != null && Number.isFinite(Number(si))) nums.add(Number(si));
    }
    return [...nums].sort((a, b) => a - b);
  };

  // Matches left alone this run because their recap could not be read.
  let matchesSkippedUnread = 0;
  // Matches dropped because a team in them couldn't be mapped to one of our
  // rows. This used to be a bare `continue` and cost two whole divisions a
  // week of results in silence (see H0) — count it and report it.
  const skippedUnknownTeam = new Set<string>();

  // Decide which multi-recap matches are *split* matches that should be
  // combined, versus redos that should stay flagged.
  //
  // When a match is exited and resumed, DC writes a second recap under the same
  // league_match_id and never merges the two. Crucially the second recap
  // *continues* the set numbering instead of restarting it, so the two
  // fragments cover disjoint sets — which is a reliable, general signal that
  // they're two halves of one match, and combining their league points gives
  // the real result. Overlapping set numbers mean the same sets were played
  // twice: we have no way to know which run is the one that counts, so those
  // keep today's behaviour (flag for a human, don't merge).
  //
  // Confirmed against K&Q vs Berkeley 2026-09-01 (league_match_id 10096549):
  // one recap holds sets 1-3 at 1-2, the other sets 4-11 at 7-1 — a match the
  // site was showing as a 1-2 loss that was really an 8-3 win.
  interface SplitMerge { canonicalGuid: string; guids: string[] }
  const splitMerges = new Map<number, SplitMerge>();
  for (const [realId, gs] of guidsByRealMatchId) {
    if (gs.length < 2) continue;
    const setsByGuid = new Map(gs.map((g) => [g, setNumsForGuid(g)] as const));
    // A fragment we can't read set numbers for tells us nothing — don't merge.
    if (gs.some((g) => setsByGuid.get(g)!.length === 0)) continue;
    const seen = new Set<number>();
    let disjoint = true;
    for (const g of gs) {
      for (const n of setsByGuid.get(g)!) {
        if (seen.has(n)) { disjoint = false; break; }
        seen.add(n);
      }
      if (!disjoint) break;
    }
    if (!disjoint) continue;
    // Canonical fragment = the one holding the most sets, so the stored dcGuid
    // (and the "view recap" link built from it) lands on the bulk of the match
    // rather than on a three-set stub. Ties break on earliest set, then guid,
    // so the choice is stable across rescrapes.
    const ordered = [...gs].sort((a, b) =>
      setsByGuid.get(b)!.length - setsByGuid.get(a)!.length ||
      setsByGuid.get(a)![0] - setsByGuid.get(b)![0] ||
      a.localeCompare(b));
    splitMerges.set(realId, { canonicalGuid: ordered[0], guids: ordered });
  }

  for (const [guid, meta] of matchMeta) {
    // This match's own recap has to be in hand before its score is rewritten.
    // The score comes from DC's league points when /matches/ loaded and falls
    // back to the leg-by-leg tally from /games/ when it didn't — and that
    // fallback, computed from segments we only partly read, writes a score
    // that is simply too low. During DartConnect's 525 outage on 2 Dec 2026
    // this put seven matches on the site short of their 11 sets, including
    // Wire Thrashers vs Bulldogs at 4-4, and moved nine teams off DC's
    // standings. Skipping the match leaves the result we already had, which
    // was right; the next run that can read it updates it.
    if (!segmentsMap.has(guid) || !matchDataMap.has(guid)) {
      matchesSkippedUnread++;
      continue;
    }
    const homeSerialId = meta.homeTeamId === "__unknown__"
      ? undefined : dcTeamToSerialId.get(parseInt(meta.homeTeamId));
    const awaySerialId = meta.awayTeamId === "__unknown__"
      ? undefined : dcTeamToSerialId.get(parseInt(meta.awayTeamId));
    if (!homeSerialId || !awaySerialId) {
      // Name the match by whatever DC gave us, so the alert is actionable even
      // though the thing we couldn't resolve is the team itself.
      const label = [meta.homeTeamId, meta.awayTeamId]
        .map((id) => {
          if (id === "__unknown__") return "(unidentified team)";
          const c = teamCompetitors.find((t) => String(t.id) === id);
          return decodeHtmlEntities(String(c?.team_name ?? c?.name ?? "")) || `DC team ${id}`;
        })
        .join(" vs ");
      skippedUnknownTeam.add(`${label}${meta.weekKey ? ` (${meta.weekKey})` : ""}`);
      continue;
    }

    const homeComp = teamCompetitors.find((t) => String(t.id) === meta.homeTeamId);
    const awayComp  = teamCompetitors.find((t) => String(t.id) === meta.awayTeamId);
    // DC's lineups/history API inconsistently HTML-escapes team names (e.g.
    // "Kings &amp; Queens" some calls, "Kings & Queens" others) — decode
    // defensively so stored names and alert text are always clean.
    const homeTeamNameStr = decodeHtmlEntities(String(homeComp?.team_name ?? homeComp?.name ?? "")) ?? "";
    const awayTeamNameStr = decodeHtmlEntities(String(awayComp?.team_name  ?? awayComp?.name  ?? "")) ?? "";

    const matchData = matchDataMap.get(guid);
    const matchInfo = matchData?.matchInfo;
    const realMatchId = matchInfo?.league_match_id ?? null;
    // For alerts only; the real-row logic below still needs realMatchId itself.
    const alertMatchId = alertableMatchId(guid, realMatchId);

    // Split match (see splitMerges above): every fragment folds into the
    // canonical one, which reads scores, forfeits and set tallies across all of
    // them below. Skip the others outright so nothing gets counted twice.
    const splitMerge = realMatchId != null ? splitMerges.get(realMatchId) : undefined;
    if (splitMerge && splitMerge.canonicalGuid !== guid) continue;
    const fragmentGuids = splitMerge ? splitMerge.guids : [guid];

    const parsedDate = matchData?.schedDate ?? weekKeyToISODate(meta.weekKey);
    const roundSeq: number | null =
      meta.roundSeq != null ? meta.roundSeq
      : matchData?.roundSeq != null ? matchData.roundSeq
      : parsedDate != null ? (dateToRoundSeq.get(parsedDate) ?? null)
      : null;

    // Build the canonical forfeit list. /matches/'s segments (DCForfeitSet,
    // via is_forfeit) is the primary, structured signal — richer and more
    // reliable than DC's free-form notes, which have been confirmed absent
    // even for a forfeit the segments schema otherwise fully records (a
    // real match had is_forfeit:true for a set with no matching text in
    // matchInfo.notes at all — relying on notes alone silently missed it
    // for both the score cross-check below and the alert/crediting logic
    // further down). Notes are still used for the alert's display text
    // when present, and as a fallback for a forfeit DC only ever recorded
    // as a note (the reverse gap). setNum is 1-indexed, matching /games/'s
    // set_index and DC's own note text ("Set #N") — DCForfeitSet.setIndex
    // is 0-indexed, so + 1.
    //
    // Everything below reads across `fragmentGuids` — normally just this guid,
    // but every fragment of a split match, since set numbers continue across
    // them and so never collide.
    const forfeits: ForfeitInfo[] = fragmentGuids.flatMap((g) => forfeitsByGuid.get(g) ?? []);

    // Reconstruct the team score from actual per-set leg data — the same
    // thing DC's own "Match Legs" report shows — purely as a cross-check.
    // A forfeit always overrides that set's outcome: DC's own recorded
    // legs for a forfeited set can be partial/misfiled leftovers rather
    // than a real result, so the set is excluded from the leg tally
    // entirely and the point is credited whole to the non-forfeiting team.
    let segHomeScore = 0, segAwayScore = 0;
    for (const g of fragmentGuids) {
      for (const legs of segmentsMap.get(g) ?? []) {
        if (legs.length === 0) continue;
        const si = legs[0]?.set_index;
        if (si != null && forfeits.some((f) => f.setNum === si)) continue;
        const w = setWinner(legs);
        if (w === 0) segHomeScore++;
        else if (w === 1) segAwayScore++;
      }
    }
    for (const { forfeitingTeam } of forfeits) {
      if (forfeitingTeam.toLowerCase() === homeTeamNameStr.toLowerCase()) segAwayScore++;
      else if (forfeitingTeam.toLowerCase() === awayTeamNameStr.toLowerCase()) segHomeScore++;
    }

    // The authoritative team score is matchInfo.opponents[].league_points —
    // DC's official per-team standings-points tally for this match, which
    // (confirmed against real corrected matches) reflects both forfeit
    // credit AND any manual "Team Points/Division Points" correction made
    // in DC's own admin. opponents[].score/set_wins is a *separate* DC
    // aggregate that does NOT get updated by those manual corrections and
    // has been observed to drift/go stale independent of them — do not use
    // it. Fall back to the segments-derived tally only when league_points
    // itself is unavailable. For a split match the fragments each hold the
    // league points for their own sets, so they sum to the real result.
    let homeLP: number | null = null, awayLP: number | null = null;
    for (const g of fragmentGuids) {
      const { homeOpp, awayOpp } = splitOpponents(matchDataMap.get(g)?.matchInfo);
      if (homeOpp?.league_points == null || awayOpp?.league_points == null) { homeLP = awayLP = null; break; }
      homeLP = (homeLP ?? 0) + homeOpp.league_points;
      awayLP = (awayLP ?? 0) + awayOpp.league_points;
    }
    const homeScore = homeLP ?? segHomeScore;
    const awayScore = awayLP ?? segAwayScore;

    if (homeScore + awayScore === 0) continue;

    // Cross-check the independently-reconstructed leg tally against DC's
    // official league_points. Disagreement means either the segments feed
    // is missing/corrupted data we can't see (e.g. a whole set absent with
    // no forfeit note, as seen on real matches), or a manual DC-side
    // correction hasn't been mirrored with a player-level stat correction
    // yet — worth a human look either way, so keep flagging it even though
    // the displayed score above already uses the trustworthy source.
    await autoResolveAlert(targetSeasonId, alertMatchId, "score_mismatch");
    if (homeLP != null && awayLP != null && (segHomeScore !== homeLP || segAwayScore !== awayLP)) {
      await raiseAlert(
        targetSeasonId, alertMatchId, "score_mismatch",
        `${homeTeamNameStr} vs ${awayTeamNameStr}: leg-by-leg tally ${segHomeScore}-${segAwayScore} doesn't match DC's official ` +
        `league points ${homeLP}-${awayLP} — this match's segments data may be incomplete or a ` +
        `manual DC correction may need a matching player-level correction here too. Verify manually.`,
        guid
      );
    }

    // Determine whether this guid is an extra/duplicate recap for a match
    // that's already claimed by a different guid. matches.id here is DC's
    // league_match_id, embedded directly in the recap — the authoritative
    // link, not a team+date guess. This happens two ways we've seen in
    // practice: (1) a match gets exited and restarted, producing two DC
    // recaps DC never auto-merges even after an admin reassigns one onto
    // the correct date; (2) an aborted/restarted game on a second board.
    // Case (1) is handled by splitMerges above when the fragments' set
    // numbers are disjoint. What's left here is the ambiguous remainder —
    // recaps covering the same sets twice, where a second recap's score could
    // equally be a correction or a stray duplicate. Whichever guid is
    // processed first "claims" the row; later guids are flagged, not merged,
    // since guessing would risk silently showing the wrong result.
    let existingRowFound = false;
    let existingDcGuid: string | null = null;
    let existingScore: { home: number; away: number } | null = null;
    if (realMatchId != null && realMatchId !== guidToFakeId(guid)) {
      const [existingRow] = await db
        .select({ dcGuid: matches.dcGuid, homeScore: matches.homeScore, awayScore: matches.awayScore })
        .from(matches)
        .where(eq(matches.id, realMatchId))
        .limit(1);
      if (existingRow) {
        existingRowFound = true;
        existingDcGuid = existingRow.dcGuid;
        existingScore = { home: existingRow.homeScore ?? 0, away: existingRow.awayScore ?? 0 };
      }
    }
    // Canonical guid is decided purely from this run's own data (whichever
    // guid sorts first among all guids claiming this real match id) — not
    // from comparing against the DB's current dcGuid, which is what caused
    // the self-comparison bug above.
    const guidsForThisMatch = realMatchId != null ? guidsByRealMatchId.get(realMatchId) : undefined;
    const canonicalGuid = splitMerge ? splitMerge.canonicalGuid
      : guidsForThisMatch && guidsForThisMatch.length > 0 ? [...guidsForThisMatch].sort()[0]
      : guid;
    const isDuplicateGuid = canonicalGuid !== guid;

    // Flag forfeits for admin review — but only when DC genuinely has no
    // player attributed to the winning side. A forfeit entered "correctly"
    // in DC still has a real winning player recorded (they just had no one
    // to actually play against). When that's the case, credit the winning
    // player(s) here the same as a normal set win (this is exactly what
    // admins were previously doing by hand via a player_stat_adjustment —
    // confirmed against a real forfeit that already had one) and skip the
    // alert entirely. Only raise when DC recorded no player at all (both
    // sides forfeited, or the winning side's slot is genuinely empty) —
    // that's the case DC's UI won't let you fix after the match locks, so
    // a manual player-stat correction is the only way to reflect it.
    // (forfeits computed earlier, alongside score derivation.)
    for (const { fs, message, isNull } of forfeits) {
      // A joint forfeit DC recorded properly is already complete: nobody is
      // credited, nothing counts, and there's nothing for an admin to fix.
      if (isNull) continue;
      // "-SHORT-" is DC's placeholder for an unfilled roster slot, not a person.
      const winningPlayers = fs
        ? (fs.homeWin ? fs.homePlayers : fs.awayWin ? fs.awayPlayers : [])
            .map((p) => ({ ...p, label: normalizeName(p.label) }))
            .filter((p) => p.label !== "-SHORT-")
        : [];

      if (winningPlayers.length > 0) {
        await autoResolveAlert(targetSeasonId, alertMatchId, "forfeit");
        const type = gameType(fs!.gameLabel ?? "");
        if (type === "crkt" || type === "601" || type === "501") {
          const forfeitingTeamName = fs!.homeWin ? awayTeamNameStr : homeTeamNameStr;
          for (const p of winningPlayers) {
            // DC's own player id first; the label is only a fallback for the
            // rare slot it doesn't stamp an id on.
            const acc = (p.dcId ? accumByDcId.get(p.dcId) : undefined) ?? accumByName.get(p.label);
            if (!acc) continue;
            acc.setWins++;
            acc.weeksPlayed.add(meta.weekKey);
            if (type === "crkt") acc.crktWins++;
            else if (type === "601") acc.col601Wins++;
            else acc.col501Wins++;
            if (!acc.weekStats.has(meta.weekKey)) acc.weekStats.set(meta.weekKey, emptyWeek(forfeitingTeamName));
            const w = acc.weekStats.get(meta.weekKey)!;
            w.setWins++;
            if (type === "crkt") w.crktWins++;
            else if (type === "601") w.col601Wins++;
            else w.col501Wins++;
          }
        }
      } else {
        await raiseAlert(targetSeasonId, alertMatchId, "forfeit", `${homeTeamNameStr} vs ${awayTeamNameStr}: ${message}`, guid);
      }
    }
    if (forfeits.length === 0) {
      // DC's own forfeit record cleared (or never had one) — if a forfeit
      // was flagged on a prior scrape and this rescrape doesn't see it
      // anymore, it's been corrected/removed on DC's side.
      await autoResolveAlert(targetSeasonId, alertMatchId, "forfeit");
    }

    if (isDuplicateGuid) {
      // existingScore/existingDcGuid can still be unset here if this is the
      // very first scrape to see this match's canonical guid hasn't been
      // written yet (processing order within this run isn't guaranteed to
      // match canonical order) — fall back to describing it generically
      // rather than printing "undefined-undefined".
      const displayedDesc = existingScore
        ? `${existingScore.home}-${existingScore.away} (currently displayed on the site)`
        : `a result DartConnect hasn't finished saving yet`;
      await raiseAlert(
        targetSeasonId, alertMatchId, "duplicate_history_entry",
        `${homeTeamNameStr} vs ${awayTeamNameStr}: DartConnect has two separate, unmerged recaps for this match — one shows ` +
        `${displayedDesc}, the other shows ${homeScore}-${awayScore}. ` +
        `This usually means the match was exited and resumed as a separate session in DC. Check DartConnect for the real result — ` +
        `the score shown here may not be it until DC merges the recaps.`,
        existingDcGuid ?? canonicalGuid, guid
      );
      continue; // don't touch scores or create a row for the extra recap
    } else {
      // Only one recap claims this match now — if DC merged a previously
      // duplicate pair, this rescrape naturally lands here instead.
      await autoResolveAlert(targetSeasonId, alertMatchId, "duplicate_history_entry");
    }

    // For REG: update scores on lineup-sourced rows (scores only — dcGuid is set
    // below to avoid unique-constraint conflicts when the same two teams appear
    // in both REG and POST, giving two rows with the same team pair).
    //
    // Scoped to the scheduled date as well as the team pair. Without that, one
    // fixture's score was written to EVERY row those two teams share in the
    // season — a regular-season result onto its own playoff rematch, and (seen
    // for real) a completed result onto a stale duplicate of the same fixture,
    // which is what made one match show up twice with identical scores.
    if (phase === "REG" && parsedDate) {
      await db
        .update(matches)
        .set({ homeScore, awayScore, ...(roundSeq != null ? { roundSeq } : {}), status: "C", updatedAt: new Date() })
        .where(and(
          eq(matches.seasonId, targetSeasonId),
          eq(matches.homeTeamId, homeSerialId),
          eq(matches.awayTeamId, awaySerialId),
          eq(matches.schedDate, parsedDate),
        ));
    }

    if (existingRowFound) {
      // Adopt this guid onto the real lineups-sourced row instead of creating
      // a synthetic duplicate (existingDcGuid is null here, or already equal
      // to this guid — either way it's safe to (re)claim it).
      await db.update(matches).set({
        dcGuid: guid, homeScore, awayScore, status: "C",
        schedDate: parsedDate, prettyDate: meta.weekKey || null,
        ...(roundSeq != null ? { roundSeq } : {}),
        updatedAt: new Date(),
      }).where(eq(matches.id, realMatchId!));
    } else {
      // No known real row for this guid (e.g. history-only match, or the
      // guid's own synthetic id already matches the real row) — normal
      // GUID-based upsert.
      await db
        .insert(matches)
        .values({
          id: guidToFakeId(guid),
          seasonId: targetSeasonId,
          homeTeamId: homeSerialId,
          awayTeamId: awaySerialId,
          homeTeamName: homeTeamNameStr,
          awayTeamName: awayTeamNameStr,
          schedDate: parsedDate,
          prettyDate: meta.weekKey || null,
          roundSeq,
          status: "C",
          homeScore,
          awayScore,
          dcGuid: guid,
          seasonStatus: phase,
        })
        .onConflictDoUpdate({
          target: matches.dcGuid,
          set: {
            homeTeamId: homeSerialId,
            awayTeamId: awaySerialId,
            homeTeamName: homeTeamNameStr,
            awayTeamName: awayTeamNameStr,
            schedDate: parsedDate,
            prettyDate: meta.weekKey || null,
            homeScore,
            awayScore,
            ...(roundSeq != null ? { roundSeq } : {}),
            status: "C",
            updatedAt: new Date(),
          },
        });
    }
    matchScoresUpdated++;
  }
  debug[`${phase}_matchScoresUpdated`] = matchScoresUpdated;

  // ── I2. Collapse duplicate fixtures ─────────────────────────────────────────
  // DartConnect can carry the same scheduled fixture twice, under two different
  // league_match_ids. Seen for real: a match exited and restarted left the
  // original record behind at 1-2 while the replay became a new record at 7-4,
  // and DC's schedule still lists both as complete. Both arrive through the
  // lineups feed, so we faithfully store two rows — and the standings then
  // count the fixture twice, handing one team an extra win and seven points.
  //
  // A real match has a recap. When one row for a fixture has a guid and its
  // twins don't, those twins are schedule ghosts and go. If several have guids
  // that's a different animal — two genuine recaps — which splitMerges handles
  // when they share an id, and which is flagged rather than guessed at when
  // they don't. If none have guids they're just pending; leave them be.
  //
  // A forfeited match is the one row that carries a real result without a
  // recap (step I3), so "no guid" doesn't make it a ghost. It is never
  // deleted here; a fixture that has both a forfeit and a recap is a
  // contradiction I3 reports rather than something to quietly tidy away.
  const fixtureRows = await db
    .select({
      id: matches.id, dcGuid: matches.dcGuid, schedDate: matches.schedDate,
      homeTeamId: matches.homeTeamId, awayTeamId: matches.awayTeamId,
      homeTeamName: matches.homeTeamName, awayTeamName: matches.awayTeamName,
      forfeitedByTeamId: matches.forfeitedByTeamId,
    })
    .from(matches)
    .where(and(eq(matches.seasonId, targetSeasonId), eq(matches.seasonStatus, phase)));

  const byFixture = new Map<string, typeof fixtureRows>();
  for (const row of fixtureRows) {
    if (row.homeTeamId == null || row.awayTeamId == null || !row.schedDate) continue;
    const key = `${row.schedDate}|${row.homeTeamId}|${row.awayTeamId}`;
    if (!byFixture.has(key)) byFixture.set(key, []);
    byFixture.get(key)!.push(row);
  }

  const ghostIds: number[] = [];
  for (const rows of byFixture.values()) {
    if (rows.length < 2) continue;
    const withGuid = rows.filter((r) => r.dcGuid);
    if (withGuid.length !== 1) {
      if (withGuid.length > 1) {
        const r = withGuid[0];
        await raiseAlert(
          targetSeasonId, r.id, "duplicate_fixture",
          `${r.homeTeamName} vs ${r.awayTeamName} on ${r.schedDate}: DartConnect has ${withGuid.length} separate match records ` +
          `for this one fixture, each with its own recap. The site is counting it more than once. Check which is the real result.`,
          withGuid[0].dcGuid, withGuid[1].dcGuid
        );
      }
      continue;
    }
    for (const r of rows) if (!r.dcGuid && r.forfeitedByTeamId == null) ghostIds.push(r.id);
  }

  if (ghostIds.length > 0) {
    // Never delete a row something else points at. admin_alerts.matchId and
    // player_stat_adjustments.matchId are both foreign keys, so deleting a
    // referenced row would throw and take the whole scrape down with it — and
    // a correction recorded against a match is exactly the kind of thing that
    // would be pointing here. Those rows are reported instead of removed.
    const referenced = new Set<number>();
    for (const r of await db.select({ id: adminAlerts.matchId }).from(adminAlerts).where(inArray(adminAlerts.matchId, ghostIds))) {
      if (r.id != null) referenced.add(r.id);
    }
    for (const r of await db.select({ id: playerStatAdjustments.matchId }).from(playerStatAdjustments).where(inArray(playerStatAdjustments.matchId, ghostIds))) {
      if (r.id != null) referenced.add(r.id);
    }
    const deletable = ghostIds.filter((id) => !referenced.has(id));
    if (deletable.length > 0) {
      await db.delete(matches).where(inArray(matches.id, deletable));
      debug[`${phase}_ghostFixturesRemoved`] = deletable.length;
    }
    for (const id of referenced) {
      const row = fixtureRows.find((r) => r.id === id);
      await raiseAlert(
        targetSeasonId, id, "duplicate_fixture",
        `${row?.homeTeamName} vs ${row?.awayTeamName} on ${row?.schedDate}: this looks like a stale duplicate of the same ` +
        `fixture — DartConnect has a second record for it that carries the recap — but an alert or a correction is attached ` +
        `to this one, so it hasn't been removed automatically. Move or delete those, then re-run Data Refresh.`
      );
    }
  }

  // ── I3. Award forfeited matches ─────────────────────────────────────────────
  // A forfeited match is never played on the boards, so DC has no recap for it
  // and steps D-I never see it at all. Whoever runs the league types the
  // result into DC's "Edit Non-DC Match" form and assigns the points by hand.
  // DC then drops the fixture from the lineups feed, because it considers it
  // finished, which leaves our row frozen at whatever it was while still
  // pending: 0-0 and "P". That is how a forfeited match shows as unplayed
  // indefinitely.
  //
  // ── The assumption worth knowing about ───────────────────────────────────
  // That form has a Completion dropdown, and "Forfeit" is only one of its
  // values — so a Non-DC match is not *necessarily* a forfeit. Nothing in any
  // payload we can read exposes which value was chosen. We treat every Non-DC
  // match as a forfeit because that is the only thing this league uses the
  // form for, confirmed with the league admin. If that ever changes, this is
  // the line that has to change with it, and the signal to go looking for is
  // Completion.
  //
  // What DC files is a match history row with no recap_url, read by
  // parseNonDcMatch. Every field on it that says *who* did what is derived
  // from opponent_index, which is null here — so it names the same team on
  // both sides and reports the winner as having lost. Only two things on it
  // can be trusted: the pair of team ids, and the pair of point values.
  //
  // The orientation therefore comes from the fixture, not the record. DC's own
  // schedule already told us which team is home, and op0 is the home side.
  // That is confirmed at source: the Non-DC form shows Home HEAT 6, Away
  // Splash 0 for the record whose op0_score is 6. It also holds across the
  // season — `side === "Home"` coincides with `opponent_index === 0` on all
  // 224 played history rows, and op0's points equal the stored home score on
  // every match we hold. The record's own ordering is never relied on; its
  // team ids only identify the fixture.
  //
  // No player stats come from any of this. There is no recap to read, and a
  // forfeited set contributes nothing but a result anyway (see "Forfeited
  // sets" above). Nobody's record changes; only the match does.
  // Clear last run's unplaced forfeits up front so one that has since been
  // fixed in DC stops being reported; any still unplaceable are re-raised
  // below. Gated like the block at the end of this step — the POST pass
  // reads no history in a season with no playoffs yet, and must not resolve
  // what the REG pass just found.
  if (historyRowsSeen > 0) await autoResolveAlert(targetSeasonId, null, "forfeit_unplaced");

  if (nonDcMatches.size > 0) {
    debug[`${phase}_nonDcMatches`] = nonDcMatches.size;

    // Each team's DC standings total. The gap between that and the points it
    // took from played matches is what DC itself believes the forfeit was
    // worth — an independent check on the award below.
    const dcPointsByTeam = new Map<number, number>();
    for (const t of teamCompetitors) {
      const pts = Number((t as Record<string, unknown>).league_points);
      if (Number.isFinite(Number(t.id)) && Number.isFinite(pts)) dcPointsByTeam.set(Number(t.id), pts);
    }

    for (const record of nonDcMatches.values()) {
      const [guidA, guidB] = record.teamGuids;
      const serialA = dcTeamToSerialId.get(guidA);
      const serialB = dcTeamToSerialId.get(guidB);
      const isoDate = weekKeyToISODate(record.date);

      if (!serialA || !serialB || !isoDate) {
        await raiseAlert(
          targetSeasonId, null, "forfeit_unplaced",
          `DartConnect recorded a forfeited match on ${record.date || "an unknown date"} between the teams it identifies ` +
          `as ${guidA} and ${guidB}, but that fixture couldn't be matched to the schedule, so the result isn't on the ` +
          `site. Check that both teams and the date look right in DartConnect.`
        );
        continue;
      }

      // Either team may be the home side; the schedule decides which.
      const [fixture] = await db
        .select({
          id: matches.id, homeTeamId: matches.homeTeamId, awayTeamId: matches.awayTeamId,
          homeTeamName: matches.homeTeamName, awayTeamName: matches.awayTeamName,
          dcGuid: matches.dcGuid,
        })
        .from(matches)
        .where(and(
          eq(matches.seasonId, targetSeasonId),
          eq(matches.seasonStatus, phase),
          eq(matches.schedDate, isoDate),
          or(
            and(eq(matches.homeTeamId, serialA), eq(matches.awayTeamId, serialB)),
            and(eq(matches.homeTeamId, serialB), eq(matches.awayTeamId, serialA)),
          ),
        ));

      if (!fixture) {
        await raiseAlert(
          targetSeasonId, null, "forfeit_unplaced",
          `DartConnect recorded a forfeited match on ${record.date}, but there's no fixture on the schedule for those ` +
          `two teams on that date, so the result isn't on the site. Check the date in DartConnect.`
        );
        continue;
      }

      // A fixture that already carries a recap was played. A forfeit record
      // pointing at it means DC holds two contradictory results for the same
      // night, which isn't something to settle by overwriting one of them.
      if (fixture.dcGuid) {
        await raiseAlert(
          targetSeasonId, fixture.id, "forfeit_unplaced",
          `${fixture.homeTeamName} vs ${fixture.awayTeamName} on ${record.date}: DartConnect has this both as a forfeit ` +
          `(${record.points[0]}-${record.points[1]}) and as a played match with a recap. The played result is the one ` +
          `showing. Check which is right in DartConnect.`,
          fixture.dcGuid
        );
        continue;
      }

      const homeIsA = fixture.homeTeamId === serialA;
      const [homeScore, awayScore] = record.points;
      const homeDcId = homeIsA ? guidA : guidB;
      const awayDcId = homeIsA ? guidB : guidA;

      // The side that forfeited is the one awarded nothing. If the award is
      // level there's no loser to name, so leave it unattributed rather than
      // guess at one.
      const forfeitedByTeamId =
        homeScore > awayScore ? fixture.awayTeamId :
        awayScore > homeScore ? fixture.homeTeamId :
        null;

      await db.update(matches).set({
        homeScore, awayScore, status: "C", forfeitedByTeamId, updatedAt: new Date(),
      }).where(eq(matches.id, fixture.id));
      forfeitsAwarded++;
      await autoResolveAlert(targetSeasonId, fixture.id, "forfeit_unplaced");

      // Cross-check the award against DC's standings. Advisory only: DC's team
      // total has been seen disagreeing with the sum of its own match rows by
      // a point with no forfeit involved at all, so a mismatch here is worth a
      // look but isn't grounds for withholding the result. Skipped for POST,
      // where league_points is still the regular-season total.
      const awards: Array<[string, number, number]> = [
        [fixture.homeTeamName ?? "the home team", homeDcId, homeScore],
        [fixture.awayTeamName ?? "the away team", awayDcId, awayScore],
      ];
      const disagree = phase === "REG"
        ? awards.filter(([, dcId, awarded]) => {
            const total = dcPointsByTeam.get(dcId);
            const played = playedPointsByTeam.get(dcId);
            return total != null && played != null && total - played !== awarded;
          })
        : [];

      if (disagree.length > 0) {
        await raiseAlert(
          targetSeasonId, fixture.id, "forfeit_points_mismatch",
          `${fixture.homeTeamName} vs ${fixture.awayTeamName} on ${record.date} is recorded as a forfeit and has been ` +
          `scored ${homeScore}-${awayScore}. DartConnect's own standings don't add up to that for ` +
          disagree.map(([name, dcId, awarded]) =>
            `${name} (its total implies ${dcPointsByTeam.get(dcId)! - playedPointsByTeam.get(dcId)!}, not ${awarded})`
          ).join(" and ") +
          `. Check the forfeit's points in DartConnect — the two teams may be the wrong way round.`
        );
      } else {
        await autoResolveAlert(targetSeasonId, fixture.id, "forfeit_points_mismatch");
      }
    }
  }
  debug[`${phase}_forfeitsAwarded`] = forfeitsAwarded;

  // Did we find every hand-entered match DC has? Each competitor row carries
  // both `matches` and `dcmatches`, and the gap between them is exactly the
  // number of that team's results DartConnect didn't record itself. So DC
  // tells us how many to expect, independently of whether its match history
  // happened to hand us the row — which is the failure that hid this one.
  // (REG only: those counts are regular-season totals.)
  if (phase === "REG" && historyRowsSeen > 0) {
    const placedByTeam = new Map<number, number>();
    for (const record of nonDcMatches.values()) {
      for (const dcId of record.teamGuids) placedByTeam.set(dcId, (placedByTeam.get(dcId) ?? 0) + 1);
    }
    const missing: string[] = [];
    for (const t of teamCompetitors) {
      const row = t as Record<string, unknown>;
      const total = Number(row.matches);
      const fromDc = Number(row.dcmatches);
      if (!Number.isFinite(total) || !Number.isFinite(fromDc)) continue;
      const expected = total - fromDc;
      const found = placedByTeam.get(Number(t.id)) ?? 0;
      if (expected > found) {
        const name = decodeHtmlEntities(String(row.team_name ?? row.name ?? t.id)) ?? String(t.id);
        missing.push(`${name} (DartConnect counts ${expected}, we found ${found})`);
      }
    }
    if (missing.length > 0) {
      await raiseAlert(
        targetSeasonId, null, "forfeit_unplaced",
        `DartConnect's standings say these teams have a result it didn't record itself — a forfeit entered by hand — ` +
        `that isn't showing on the site: ${missing.join(", ")}. Their points and record here will be short until it is. ` +
        `Check the match in DartConnect's Non-DC Match list.`
      );
    }
  }

  // Do we actually hold every result DartConnect credits a team with? The
  // checks above compare points, and hand-entered match counts; none of them
  // asks the blunt question "does our match table contain as many played
  // matches for this team as DC says it has". That gap is how two whole
  // divisions sat frozen for a week while the run called itself clean: every
  // recap loaded, no fetch failed, and the matches were dropped afterwards for
  // an unrelated reason that nothing counted.
  //
  // This compares two independent things — what we wrote, against DC's own
  // tally — so it catches a write that silently didn't happen, whatever the
  // cause, instead of only the causes already known about.
  //
  // Only an undercount is raised. An overcount happens benignly: DC's
  // standings `matches` can lag its own match history, so in the hours after a
  // match night we legitimately hold a result DC hasn't counted yet. Alerting
  // on that would cry wolf every week. It's recorded in the debug blob instead.
  // (REG only — `matches` is a regular-season total.)
  if (phase === "REG" && historyRowsSeen > 0) {
    const serialToDcId = new Map<number, number>();
    for (const [dcId, serialId] of dcTeamToSerialId) serialToDcId.set(serialId, dcId);

    const heldByDcId = new Map<number, number>();
    const playedRows = await db
      .select({ homeTeamId: matches.homeTeamId, awayTeamId: matches.awayTeamId })
      .from(matches)
      .where(and(
        eq(matches.seasonId, targetSeasonId),
        or(eq(matches.status, "C"), gt(matches.homeScore, 0)),
        or(isNull(matches.seasonStatus), eq(matches.seasonStatus, "REG")),
      ));
    for (const row of playedRows) {
      for (const serial of [row.homeTeamId, row.awayTeamId]) {
        if (serial == null) continue;
        const dcId = serialToDcId.get(serial);
        if (dcId == null) continue;
        heldByDcId.set(dcId, (heldByDcId.get(dcId) ?? 0) + 1);
      }
    }

    const behind: string[] = [];
    const ahead: string[] = [];
    for (const t of teamCompetitors) {
      const row = t as Record<string, unknown>;
      const dcId = Number(row.id);
      const dcCount = Number(row.matches);
      if (!Number.isFinite(dcId) || !Number.isFinite(dcCount)) continue;
      const held = heldByDcId.get(dcId) ?? 0;
      if (held === dcCount) continue;
      const name = decodeHtmlEntities(String(row.team_name ?? row.name ?? dcId)) ?? String(dcId);
      (held < dcCount ? behind : ahead).push(`${name} (DartConnect counts ${dcCount}, we show ${held})`);
    }
    debug[`${phase}_teamsBehindDc`] = behind.length;
    if (ahead.length > 0) debug[`${phase}_teamsAheadOfDc`] = ahead.slice(0, 20);
    if (behind.length > 0) {
      debug[`${phase}_teamsBehindDcSample`] = behind.slice(0, 20);
      await raiseAlert(
        targetSeasonId, null, "results_behind_dc",
        `${behind.length} team${behind.length === 1 ? " is" : "s are"} showing fewer played matches here than ` +
        `DartConnect credits them with, so the site is behind on their results: ` +
        `${behind.slice(0, 8).join(", ")}${behind.length > 8 ? `, and ${behind.length - 8} more` : ""}. ` +
        `Run the Data Refresh again; if it stays, the scrape is dropping these matches rather than failing to read them.`
      );
    } else {
      await autoResolveAlert(targetSeasonId, null, "results_behind_dc");
    }
  }

  // Only report on what this phase actually looked at. An alert raised with a
  // null matchId is resolved by type for the whole season, so a phase that
  // read no history at all (POST, before there are any playoff matches) would
  // otherwise clear what the REG pass had just raised moments earlier.
  if (unreadableHistoryRows.length > 0) {
    debug[`${phase}_unreadableHistoryRows`] = unreadableHistoryRows.slice(0, 3);
    await raiseAlert(
      targetSeasonId, null, "unreadable_history_row",
      `DartConnect returned ${unreadableHistoryRows.length} match history row(s) that are neither a playable recap nor a ` +
      `forfeit, so they've been skipped and whatever they describe isn't on the site. This usually means DC has changed ` +
      `its data again. First one: ${unreadableHistoryRows[0]}`
    );
  } else if (historyRowsSeen > 0) {
    await autoResolveAlert(targetSeasonId, null, "unreadable_history_row");
  }

  // ── K. Upsert player stats + per-week stats ──────────────────────────────────
  let playersUpdated = 0;

  for (const p of roster) {
    const s = p as unknown as Record<string, unknown>;
    const firstName = String(s.player_first_name ?? "").trim();
    const lastName  = String(s.player_last_name  ?? "").trim();
    const playerName = normalizeName([firstName, lastName].filter(Boolean).join(" "));
    if (!playerName) continue;

    const dcId     = s.id != null ? String(s.id) : null;
    // Decode for storage/display — DC hands this back HTML-escaped from some
    // endpoints, and it's shown as-is on the leaderboard's Team column.
    const teamName = decodeHtmlEntities(String(s._teamName ?? "")) ?? "";

    const [player] = await db
      .insert(players)
      .values({ dcGuid: dcId, name: playerName })
      .onConflictDoUpdate({ target: players.dcGuid, set: { name: playerName } })
      .returning({ id: players.id });
    const playerId = player.id;

    // Resolve the team by stable id, never by name (see PlayerWithTeam).
    const teamDcId = s._teamDcId != null ? Number(s._teamDcId) : null;
    const teamId =
      (s._teamSerialId != null ? Number(s._teamSerialId) : null) ??
      (teamDcId != null ? dcTeamToSerialId.get(teamDcId) ?? null : null);
    let teamDivisionId: number | null = null;
    if (teamId != null) {
      const teamRows = await db
        .select({ divisionId: teams.divisionId })
        .from(teams)
        .where(eq(teams.id, teamId))
        .limit(1);
      teamDivisionId = teamRows[0]?.divisionId ?? null;
    }

    // playerSeasonTeams only updated in REG pass — POST players are same people on same teams
    if (phase === "REG") {
      let divisionName: string | null = null;
      if (teamDivisionId != null) {
        const divRows = await db
          .select({ name: divisions.name })
          .from(divisions)
          .where(eq(divisions.id, teamDivisionId))
          .limit(1);
        divisionName = divRows[0]?.name ?? null;
      }
      await db
        .insert(playerSeasonTeams)
        .values({ playerId, seasonId: targetSeasonId, teamId: teamId ?? null, teamName: teamName || null, divisionId: teamDivisionId ?? null, divisionName })
        .onConflictDoUpdate({
          target: [playerSeasonTeams.playerId, playerSeasonTeams.seasonId],
          set: { teamId: teamId ?? null, teamName: teamName || null, divisionId: teamDivisionId ?? null, divisionName },
        });
    }

    const acc = accumByName.get(playerName);
    const setWins_   = acc?.setWins   ?? 0;
    const setLosses_ = acc?.setLosses ?? 0;
    const setTotal   = setWins_ + setLosses_;
    const avgPct     = setTotal > 0 ? setWins_ / setTotal : null;
    const wp         = acc ? String(acc.weeksPlayed.size) : null;
    const crkt  = acc && (acc.crktWins + acc.crktLosses) > 0 ? `${acc.crktWins}-${acc.crktLosses}` : null;
    const col601 = acc && (acc.col601Wins + acc.col601Losses) > 0 ? `${acc.col601Wins}-${acc.col601Losses}` : null;
    const col501 = acc && (acc.col501Wins + acc.col501Losses) > 0 ? `${acc.col501Wins}-${acc.col501Losses}` : null;
    const pos = (s.player_rank ?? null) as number | null;

    let sos: string | null = null;
    if (phase === "REG" && acc && acc.opponentNames.length > 0) {
      const pctSum = acc.opponentNames.reduce(
        (sum: number, oppName: string) => sum + (playerWinPct.get(oppName) ?? 0), 0
      );
      sos = (pctSum / acc.opponentNames.length).toFixed(3);
    }

    let zeroOneHh = 0;
    if (acc) {
      for (const weekTotal of acc.weekHundredPlus.values()) {
        if (weekTotal > 450 && weekTotal > zeroOneHh) zeroOneHh = weekTotal;
      }
    }

    const computedMpr = acc && acc.crktDartsTotal > 0
      ? ((acc.crktMarksTotal * 3) / acc.crktDartsTotal).toFixed(2)
      : null;

    const vals = {
      phase,
      seasonId: targetSeasonId,
      playerId,
      teamId,
      teamName,
      pos,
      wp,
      crkt,
      col601,
      col501,
      sos,
      hundredPlus: acc?.hundredPlus  ?? 0,
      rnds:        acc?.cricketRnds  ?? 0,
      oneEighty:   acc?.oneEighty    ?? 0,
      roHh:        0,
      zeroOneHh,
      ro9:         acc?.ro9          ?? 0,
      hOut:        acc?.hOut         ?? 0,
      ldg:         acc && acc.minDarts501 < 999 ? acc.minDarts501 : null,
      ro6b:        acc?.ro6b         ?? 0,
      // DC's leaderboard MPR can't know about a league forfeit ruling, so for
      // any player whose throwing we voided, our computed figure is the honest one.
      mpr: (phase === "REG" && !acc?.hasVoidedThrows ? leaderboardMprByName.get(playerName) : undefined) ?? computedMpr,
      ppr: acc && acc.zeroOneDartsTotal > 0
        ? (acc.zeroOnePointsTotal * 3 / acc.zeroOneDartsTotal).toFixed(2)
        : null,
      avg:  avgPct != null ? String(avgPct.toFixed(3)) : null,
      pts:  setWins_,
      updatedAt: new Date(),
    };

    // Season and week stats are rebuilt from scratch out of the recaps, and
    // the write is a wholesale replace: the upsert overwrites every column and
    // the block below deletes week rows the accumulators no longer have. That
    // is correct when we read everything, and destructive when we did not.
    //
    // On 2 Dec 2026 DartConnect returned HTTP 525 for 121 of a run's recap
    // fetches. The run finished, reported success, and rewrote 143 players
    // with fewer weeks than they had actually played, because the nights it
    // could not read simply were not in the accumulators. Nothing about the
    // resulting rows looks wrong on its own; the stats were just quietly
    // smaller. A retry during the same outage made it worse again.
    //
    // So a phase that could not read all of its recaps leaves the existing
    // stats alone. Identity and team membership above are written either way:
    // those come from the roster feed, which is a separate request and is not
    // what failed. Stale-but-whole beats fresh-but-partial, and the next
    // complete run rebuilds everything anyway.
    if (!recapsComplete) continue;

    await db
      .insert(playerStats)
      .values(vals)
      .onConflictDoUpdate({ target: [playerStats.seasonId, playerStats.playerId, playerStats.phase], set: { ...vals } });

    if (acc) {
      // Weeks this player now has stats for. Anything else stored against them
      // is stale and must go: a week can legitimately empty out — every set a
      // player threw that night being forfeited does it — and an upsert-only
      // write would leave the old numbers sitting there forever.
      const liveWeekKeys = new Set(acc.weekStats.keys());
      const staleWeeks = await db
        .select({ id: playerWeekStats.id, weekKey: playerWeekStats.weekKey })
        .from(playerWeekStats)
        .where(and(
          eq(playerWeekStats.seasonId, targetSeasonId),
          eq(playerWeekStats.playerId, playerId),
          eq(playerWeekStats.phase, phase),
        ));
      const toDelete = staleWeeks.filter((r) => !liveWeekKeys.has(r.weekKey)).map((r) => r.id);
      if (toDelete.length > 0) {
        await db.delete(playerWeekStats).where(inArray(playerWeekStats.id, toDelete));
      }

      for (const [wk, w] of acc.weekStats) {
        const weekVals = {
          phase,
          seasonId: targetSeasonId,
          playerId,
          weekKey: wk,
          opponentTeam: w.opponentTeam,
          setWins: w.setWins,
          setLosses: w.setLosses,
          crktWins: w.crktWins,
          crktLosses: w.crktLosses,
          col601Wins: w.col601Wins,
          col601Losses: w.col601Losses,
          col501Wins: w.col501Wins,
          col501Losses: w.col501Losses,
          hundredPlus: w.hundredPlus,
          oneEighty: w.oneEighty,
          ro9: w.ro9,
          hOut: w.hOut,
          ldg: w.ldg < 999 ? w.ldg : 0,
          rnds: w.rnds,
          mpr: w.mpr,
          ppr: w.ppr,
        };
        await db
          .insert(playerWeekStats)
          .values(weekVals)
          .onConflictDoUpdate({
            target: [playerWeekStats.seasonId, playerWeekStats.playerId, playerWeekStats.weekKey, playerWeekStats.phase],
            set: weekVals,
          });
      }
    }
    playersUpdated++;
  }

  debug[`${phase}_matchesSkippedUnread`] = matchesSkippedUnread;
  debug[`${phase}_matchesSkippedUnknownTeam`] = skippedUnknownTeam.size;
  if (skippedUnknownTeam.size > 0) {
    debug[`${phase}_skippedUnknownTeamSample`] = [...skippedUnknownTeam].slice(0, 20);
  }
  debug[`${phase}_playersUpdated`] = playersUpdated;
  if (skippedUnknownTeam.size > 0) {
    await raiseAlert(
      targetSeasonId, null, "matches_skipped_unknown_team",
      `${skippedUnknownTeam.size} ${phase === "REG" ? "regular season" : "playoff"} ` +
      `match${skippedUnknownTeam.size === 1 ? "" : "es"} could not be saved because DartConnect didn't give us ` +
      `both teams in a form we could match to this season's teams, so ${skippedUnknownTeam.size === 1 ? "it is" : "they are"} ` +
      `still showing whatever was there before. Affected: ` +
      `${[...skippedUnknownTeam].slice(0, 8).join("; ")}${skippedUnknownTeam.size > 8 ? `; and ${skippedUnknownTeam.size - 8} more` : ""}.`
    );
  } else {
    await autoResolveAlert(targetSeasonId, null, "matches_skipped_unknown_team");
  }
  if (!recapsComplete) {
    await raiseAlert(
      targetSeasonId, null, "stats_write_skipped",
      `${phase === "REG" ? "Regular season" : "Playoff"} player stats were left untouched this run: only ` +
      `${segmentsMap.size} of ${guids.length} match recaps could be read from DartConnect, and rebuilding ` +
      `stats from a partial read would have quietly shrunk players' records. Team standings and results are ` +
      `unaffected. Re-run the scrape once DartConnect is responding again.`
    );
  } else if (guids.length > 0) {
    await autoResolveAlert(targetSeasonId, null, "stats_write_skipped");
  }
  return { playersUpdated, matchScoresUpdated };
}

// ── scrapeSeasonStats ─────────────────────────────────────────────────────────

async function scrapeSeasonStats(
  targetSeasonId: number,
  leagueGuid: string,
  debug: Record<string, unknown>
): Promise<{ playersUpdated: number; matchesUpdated: number }> {

  // ── A. Fetch schedule / lineups (REG + POST) ────────────────────────────────
  let matchList: DCMatch[] = [];
  try {
    const c = await getCSRFCookies();
    const raw = await fetchLineups(targetSeasonId, c);
    matchList = normalizeLineups(raw);
    debug.matchListLength = matchList.length;
  } catch (e) {
    debug.lineupsError = e instanceof Error ? e.message : String(e);
  }
  try {
    const c = await getCSRFCookies();
    const rawPost = await fetchLineups(targetSeasonId, c, "POST");
    const postList = normalizeLineups(rawPost);
    if (postList.length > 0) {
      const existingIds = new Set(matchList.map((m) => m.id));
      matchList = [...matchList, ...postList.filter((m) => !existingIds.has(m.id))];
      debug.postLineupsLength = postList.length;
    }
  } catch (e) {
    debug.postLineupsError = e instanceof Error ? e.message : String(e);
  }

  // ── B. Team loading: try DC standings page → DB fallback ────────────────────
  // DC's standings page may return empty competitors mid-playoffs; fall back to
  // DB teams which are stable after the first successful scrape of the season.
  let teamCompetitors: Competitor[] = [];
  try {
    const props = await fetchStandingsPageProps(targetSeasonId);
    teamCompetitors = (props.competitors ?? []) as Competitor[];
    debug.competitorSample = teamCompetitors[0] ?? null;
  } catch (e) {
    debug.standingsError = e instanceof Error ? e.message : String(e);
  }
  if (teamCompetitors.length === 0) {
    const dbTeams = await db
      .select({ dcId: teams.dcId, name: teams.name })
      .from(teams)
      .where(eq(teams.seasonId, targetSeasonId));
    teamCompetitors = dbTeams.map(t => ({ id: t.dcId, team_name: t.name, name: t.name }));
    debug.teamsSource = "db";
  } else {
    debug.teamsSource = "dc_standings";
  }
  debug.teamsCount = teamCompetitors.length;
  console.log(`[scrape] season=${targetSeasonId} teamsSource=${debug.teamsSource} teamsCount=${teamCompetitors.length} matchListLength=${matchList.length}`);

  // ── E0. Load game-3 / tiebreaker config ─────────────────────────────────────
  const g3CfgRows = await db.select().from(scoringConfig)
    .where(inArray(scoringConfig.scope, ["global", String(targetSeasonId)]));
  const g3CfgMap: Record<string, string> = {};
  for (const r of g3CfgRows.filter(r => r.scope === "global" && !r.division)) g3CfgMap[r.key] = r.value;
  for (const r of g3CfgRows.filter(r => r.scope === String(targetSeasonId) && !r.division)) g3CfgMap[r.key] = r.value;
  const g3: G3Config = {
    include180:     g3CfgMap["g3.include_180"]     !== "false",
    includeRo9:     g3CfgMap["g3.include_ro9"]     !== "false",
    includeHout:    g3CfgMap["g3.include_hout"]    !== "false",
    includeRo6b:    g3CfgMap["g3.include_ro6b"]    !== "false",
    include100p:    g3CfgMap["g3.include_100plus"] === "true",
    includeRnds:    g3CfgMap["g3.include_rnds"]    === "true",
    includeBulls:   g3CfgMap["g3.include_bulls"]   === "true",
    includePerfect: g3CfgMap["g3.include_perfect"] === "true",
  };

  // ── H. Upsert divisions + teams + matches from lineups ──────────────────────
  let matchesUpdated = 0;
  const divSerialIdByDcId = new Map<number, number>();
  const dcTeamToSerialId = new Map<number, number>();
  const dateToRoundSeq = new Map<string, number>();
  const matchUpsertErrors: string[] = [];

  // ── H0. Divisions and teams from the standings, before any lineup row ───────
  // The lineups feed is the schedule, not the roster, and DartConnect has been
  // seen serving only part of the league in it: on 9 Dec 2026 it returned 28
  // rows covering BB and C only, with all 16 A and BA teams absent. Because the
  // DC-id -> our-id map used to be built solely from those rows, A and BA teams
  // were unresolvable, and step I drops any match whose teams don't resolve. It
  // skipped all 112 completed A and BA matches without a word, and the run still
  // reported "clean", because the teams upsert lives in that same loop and so
  // their standings columns went stale too.
  //
  // The standings competitors are the authoritative roster and carried all 30
  // teams throughout. Seed divisions, teams and the id map from there first.
  // The lineups loop below still owns fixtures and captain names; it no longer
  // decides which teams exist.
  for (const comp of teamCompetitors) {
    const dcId = Number(comp.id);
    if (!Number.isFinite(dcId)) continue;

    let divSerialId: number | null = null;
    const divDcId = comp.division_id != null ? Number(comp.division_id) : null;
    if (divDcId != null && Number.isFinite(divDcId)) {
      if (divSerialIdByDcId.has(divDcId)) {
        divSerialId = divSerialIdByDcId.get(divDcId)!;
      } else {
        const divName = comp.division != null ? String(comp.division) : String(divDcId);
        const [divRow] = await db
          .insert(divisions)
          .values({ dcId: divDcId, seasonId: targetSeasonId, name: divName })
          .onConflictDoUpdate({ target: [divisions.dcId, divisions.seasonId], set: { name: divName } })
          .returning({ id: divisions.id });
        divSerialId = divRow?.id ?? null;
        if (divSerialId != null) divSerialIdByDcId.set(divDcId, divSerialId);
      }
    }

    const name = decodeHtmlEntities(String(comp.team_name ?? comp.name ?? "")) ?? "";
    if (!name) continue;
    const standings = {
      dcWins: comp.win != null ? Number(comp.win) : null,
      dcLosses: comp.loss != null ? Number(comp.loss) : null,
      dcLeaguePoints: comp.league_points != null ? Number(comp.league_points) : null,
      dcRank: comp.rank != null ? Number(comp.rank) : null,
    };
    // captainName is deliberately not written here. It only ever comes from the
    // lineups feed, so setting it from standings data would blank it for every
    // team the feed has stopped returning — the exact teams this block exists
    // to rescue. divisionId is only overwritten when we actually resolved one,
    // for the same reason.
    const [teamRow] = await db
      .insert(teams)
      .values({ dcId, seasonId: targetSeasonId, divisionId: divSerialId, name, ...standings })
      .onConflictDoUpdate({
        target: [teams.dcId, teams.seasonId],
        set: { name, ...standings, ...(divSerialId != null ? { divisionId: divSerialId } : {}) },
      })
      .returning({ id: teams.id });
    if (teamRow?.id) dcTeamToSerialId.set(dcId, teamRow.id);
  }
  debug.teamsResolvedFromStandings = dcTeamToSerialId.size;

  // ── H. Upsert matches (and captain names) from the lineups feed ─────────────
  // DC has been observed reusing a league_match_id between an aborted/restarted
  // match and an unrelated future fixture, which leaks a real score onto a game
  // that hasn't been played yet. A match reported complete for a date more than
  // a few days out is untrustworthy — treat it as still pending instead.
  const futureCutoff = new Date();
  futureCutoff.setDate(futureCutoff.getDate() + 3);
  const futureCutoffStr = futureCutoff.toISOString().slice(0, 10);

  for (const m of matchList) {
    // DC leaves `division` null until the season is fully published for export —
    // fall back to a placeholder so unpublished seasons still scrape; self-corrects
    // to the real name once DC publishes it on a later scrape. Bare ID (not prefixed
    // with "Division") since the UI already labels these as "Division {name}".
    const divName = m.division_id != null ? (m.division ?? String(m.division_id)) : m.division;

    let divSerialId: number | null = null;
    if (m.division_id != null) {
      if (divSerialIdByDcId.has(m.division_id)) {
        divSerialId = divSerialIdByDcId.get(m.division_id)!;
      } else {
        const [divRow] = await db
          .insert(divisions)
          .values({ dcId: m.division_id, seasonId: targetSeasonId, name: divName })
          .onConflictDoUpdate({ target: [divisions.dcId, divisions.seasonId], set: { name: divName } })
          .returning({ id: divisions.id });
        divSerialId = divRow?.id ?? null;
        if (divSerialId != null) divSerialIdByDcId.set(m.division_id, divSerialId);
      }
    }

    let homeSerialId: number | null = null;
    let awaySerialId: number | null = null;

    for (const [side, isHome] of [[m.left, true], [m.right, false]] as [typeof m.left, boolean][]) {
      if (!side.id) continue;
      const comp = teamCompetitors.find((c) => Number(c.id) === side.id);
      const dcWins = comp?.win != null ? Number(comp.win) : null;
      const dcLosses = comp?.loss != null ? Number(comp.loss) : null;
      const dcLeaguePoints = comp?.league_points != null ? Number(comp.league_points) : null;
      const dcRank = comp?.rank != null ? Number(comp.rank) : null;
      // Decoded, matching H0 and the match rows below. The lineups feed escapes
      // team names inconsistently ("Kings &amp; Queens" on some calls), so
      // writing it raw here would undo the clean name H0 just stored — the
      // moment a division returns to this feed after being absent from it.
      const sideName = decodeHtmlEntities(side.team_name) ?? side.team_name;
      const [teamRow] = await db
        .insert(teams)
        .values({ dcId: side.id, seasonId: targetSeasonId, divisionId: divSerialId, name: sideName, captainName: side.captain_name ?? null, dcWins, dcLosses, dcLeaguePoints, dcRank })
        .onConflictDoUpdate({
          target: [teams.dcId, teams.seasonId],
          set: {
            name: sideName, dcWins, dcLosses, dcLeaguePoints, dcRank,
            // Only overwrite these when this feed actually supplied them.
            // DC leaves division null until a season is published, and omits
            // captain_name on some rows; writing the nulls through would erase
            // a division link and a captain we already had correct.
            ...(divSerialId != null ? { divisionId: divSerialId } : {}),
            ...(side.captain_name ? { captainName: side.captain_name } : {}),
          },
        })
        .returning({ id: teams.id });
      if (teamRow?.id) {
        dcTeamToSerialId.set(side.id, teamRow.id);
        if (isHome) homeSerialId = teamRow.id;
        else awaySerialId = teamRow.id;
      }
    }

    if (m.round_seq != null) {
      if (m.sched_date) dateToRoundSeq.set(m.sched_date, m.round_seq);
      if (m.pretty_date) dateToRoundSeq.set(m.pretty_date, m.round_seq);
    }

    if (!m.id) { matchesUpdated++; continue; }

    const { dcMatchId } = parseDcMatchId(m.dc_match_id);

    let status = m.status;
    let homeScore = m.home_score ?? 0;
    let awayScore = m.away_score ?? 0;
    if (status !== "P" && m.sched_date && m.sched_date > futureCutoffStr) {
      const msg = `${m.left.team_name} vs ${m.right.team_name}: suspicious result (status=${status}, score=${homeScore}-${awayScore}) for future date ${m.sched_date} — kept pending`;
      matchUpsertErrors.push(`match ${m.id}: ${msg}`);
      await raiseAlert(targetSeasonId, m.id, "suspicious_future_result", msg);
      status = "P";
      homeScore = 0;
      awayScore = 0;
    } else {
      await autoResolveAlert(targetSeasonId, m.id, "suspicious_future_result");
    }

    // NOTE: dcGuid is intentionally NOT set here. It's captured separately by
    // the GUID-based upsert below (ON CONFLICT dc_guid), which can safely
    // resolve a conflict on that column. This insert's conflict target is
    // matches.id, which cannot also absorb a dc_guid collision — attempting
    // to set dcGuid here creates a duplicate row (real id row + synthetic
    // guid row) once that guid is already owned by another row's id.
    try {
      await db
        .insert(matches)
        .values({ id: m.id, seasonId: targetSeasonId, divisionId: divSerialId, divisionName: divName, roundSeq: m.round_seq, homeTeamId: homeSerialId, awayTeamId: awaySerialId, homeTeamName: decodeHtmlEntities(m.left.team_name), awayTeamName: decodeHtmlEntities(m.right.team_name), schedDate: m.sched_date, schedTime: m.sched_time, status, homeScore, awayScore, dcMatchId, seasonStatus: m.season_status, prettyDate: m.pretty_date })
        .onConflictDoUpdate({ target: matches.id, set: { status, homeScore, awayScore, dcMatchId, schedDate: m.sched_date, schedTime: m.sched_time, prettyDate: m.pretty_date, roundSeq: m.round_seq, divisionName: divName, updatedAt: new Date() } });
      matchesUpdated++;
      await autoResolveAlert(targetSeasonId, m.id, "match_upsert_error");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      matchUpsertErrors.push(`match ${m.id}: ${msg}`);
      console.log(`[scrape] match upsert id=${m.id} ERROR: ${msg}`);
      await raiseAlert(targetSeasonId, m.id, "match_upsert_error", `${m.left.team_name} vs ${m.right.team_name}: ${msg}`);
    }
  }
  if (matchUpsertErrors.length > 0) debug.matchUpsertErrors = matchUpsertErrors;

  // Last safety net. Any team we already hold a row for that neither the
  // standings nor the lineups resolved this run still gets into the map, so a
  // match referencing it is written rather than silently dropped. Runs every
  // time, not just when the lineups came back empty: the failure that prompted
  // this was a feed that came back *partial*, which the old condition missed.
  {
    const teamRows = await db
      .select({ id: teams.id, dcId: teams.dcId })
      .from(teams)
      .where(eq(teams.seasonId, targetSeasonId));
    let filled = 0;
    for (const row of teamRows) {
      if (dcTeamToSerialId.has(row.dcId)) continue;
      dcTeamToSerialId.set(row.dcId, row.id);
      filled++;
    }
    if (filled > 0) debug.teamsResolvedFromDb = filled;
  }

  // ── H2. Populate team venues from my.dartconnect.com schedule page ───────────
  const leagueSlug = process.env.DC_LEAGUE_ID;
  if (leagueSlug) {
    try {
      // Keyed by DC team id, matching teams.dcId — a team can be renamed
      // mid-season without its venue silently detaching.
      const venueMap = await fetchTeamVenues(leagueSlug, targetSeasonId);
      debug.venueMapSize = venueMap.size;
      for (const [teamDcId, v] of venueMap) {
        await db
          .update(teams)
          .set({ venueName: v.name, venueAddress: v.address, venuePhone: v.phone })
          .where(and(eq(teams.seasonId, targetSeasonId), eq(teams.dcId, teamDcId)));
      }
    } catch (e) {
      debug.venueError = e instanceof Error ? e.message : String(e);
    }
  }

  // ── J. Fetch season MPR from leaderboard API ────────────────────────────────
  const leaderboardMprByName = new Map<string, string>();
  try {
    const lbStats = await fetchLeaderboard(leagueGuid, targetSeasonId, "cricket", "doubles");
    for (const row of lbStats) {
      if (!row.darts_thrown || row.darts_thrown === 0) continue;
      const mpr = (row.points_scored * 3) / row.darts_thrown;
      const fullName = [row.first_name, row.last_name].filter(Boolean).join(" ");
      if (fullName) leaderboardMprByName.set(fullName, mpr.toFixed(2));
    }
    debug.leaderboardMprCount = leaderboardMprByName.size;
  } catch (e) {
    debug.leaderboardMprError = e instanceof Error ? e.message : String(e);
  }

  // ── REG pass ──────────────────────────────────────────────────────────────────
  const { playersUpdated, matchScoresUpdated: regMatchScores } = await scrapePhase(
    targetSeasonId, "REG", teamCompetitors, dcTeamToSerialId,
    dateToRoundSeq, new Map(), g3, leaderboardMprByName, debug
  );
  matchesUpdated += regMatchScores;

  // ── POST pass ─────────────────────────────────────────────────────────────────
  const postSeedGuids = await loadPostSeedGuids(targetSeasonId, dcTeamToSerialId);
  debug.postDbSeedCount = postSeedGuids.size;
  const { playersUpdated: postPlayersUpdated, matchScoresUpdated: postMatchScores } = await scrapePhase(
    targetSeasonId, "POST", teamCompetitors, dcTeamToSerialId,
    new Map(), postSeedGuids, g3, new Map(), debug
  );
  matchesUpdated += postMatchScores;
  debug.POST_playersUpdated = postPlayersUpdated;

  await db.update(seasons).set({ lastScrapedAt: new Date() }).where(eq(seasons.id, targetSeasonId));

  return { playersUpdated, matchesUpdated };
}

// ── runScrape ─────────────────────────────────────────────────────────────────
// Main entry point called by both the API route (local) and the background
// function (Netlify). Returns the result or throws on fatal error.

export interface ScrapePayload {
  seasonId?: number;
  all?: boolean;
  force?: boolean;
}

export interface ScrapeResult {
  seasonsScraped: number;
  playersUpdated: number;
  matchesUpdated: number;
  debug: Record<string, unknown>;
}

export async function runScrape(
  payload: ScrapePayload,
  triggeredBy = "manual"
): Promise<ScrapeResult> {
  const debug: Record<string, unknown> = {};

  const pageProps = await fetchLeaguePageProps();
  const leagueGuid = pageProps.leagueInfo.guid;
  const allSeasonsList = [...pageProps.activeSeasons, ...pageProps.archivedSeasons];
  const activeSeason = pageProps.activeSeasons[0];

  if (allSeasonsList.length === 0) {
    throw new Error("No seasons found");
  }

  for (const s of allSeasonsList) {
    await db
      .insert(seasons)
      .values({
        id: s.id,
        leagueId: s.league_id,
        name: s.season,
        startDate: s.start_date,
        isActive: pageProps.activeSeasons.some((a) => a.id === s.id),
        // New seasons start hidden from the public site until an admin explicitly
        // publishes them (e.g. once DC's own export is ready) — never overwritten
        // on conflict, so this only applies the first time a season is discovered.
        visible: false,
      })
      .onConflictDoUpdate({
        target: seasons.id,
        set: {
          name: s.season,
          isActive: pageProps.activeSeasons.some((a) => a.id === s.id),
        },
      });
  }

  await backfillArchivedMetadata(pageProps.archivedSeasons, debug);

  let seasonsToScrape: DCSeason[] = [];

  if (payload.all) {
    if (payload.force) {
      seasonsToScrape = allSeasonsList;
    } else {
      const dbRows = await db.select({ id: seasons.id, lastScrapedAt: seasons.lastScrapedAt }).from(seasons);
      const lastScrapedById = new Map(dbRows.map((r) => [r.id, r.lastScrapedAt]));
      seasonsToScrape = allSeasonsList.filter((s) => !lastScrapedById.get(s.id));
    }
  } else if (payload.seasonId) {
    const found = allSeasonsList.find((s) => s.id === payload.seasonId);
    if (!found) throw new Error(`Season ${payload.seasonId} not found`);
    seasonsToScrape = [found];
  } else {
    if (!activeSeason) return { seasonsScraped: 0, playersUpdated: 0, matchesUpdated: 0, debug };
    seasonsToScrape = [activeSeason];
  }

  let totalPlayersUpdated = 0;
  let totalMatchesUpdated = 0;
  const seasonResults: Record<string, unknown> = {};

  for (const s of seasonsToScrape) {
    const seasonDebug: Record<string, unknown> = {};
    try {
      const result = await scrapeSeasonStats(s.id, leagueGuid, seasonDebug);
      totalPlayersUpdated += result.playersUpdated;
      totalMatchesUpdated += result.matchesUpdated;
      seasonResults[`${s.id}_${s.season}`] = { ok: true, ...result, debug: seasonDebug };
    } catch (e) {
      seasonResults[`${s.id}_${s.season}`] = {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        debug: seasonDebug,
      };
    }
  }
  debug.seasonResults = seasonResults;

  // Judge the run now, while it's being written. "success" here only means
  // runScrape reached this line — it has said that through a week of scrapes
  // that read nothing at all. The real verdict goes in beside it.
  const summary = summariseScrapeDebug(debug, "success");

  await db.insert(scrapeLog).values({
    seasonId: activeSeason?.id,
    triggeredBy,
    status: "success",
    playersUpdated: totalPlayersUpdated,
    matchesUpdated: totalMatchesUpdated,
    debugJson: JSON.stringify(debug),
    health: summary.health,
    warnings: JSON.stringify(summary.warnings),
  });

  return {
    seasonsScraped: seasonsToScrape.length,
    playersUpdated: totalPlayersUpdated,
    matchesUpdated: totalMatchesUpdated,
    debug,
  };
}
