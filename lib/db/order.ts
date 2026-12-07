import { sql } from "drizzle-orm";
import { seasons } from "./schema";

/** Seasons newest first, with undated seasons last.
 *
 *  Every section picks the active season and falls back to the first row of
 *  this ordering, so where a NULL start_date sorts decides what the whole site
 *  shows between seasons. Postgres sorts NULLs FIRST on DESC, which would put
 *  a season that has no start date yet ahead of the one that just finished.
 *
 *  `seasons.start_date` is nullable and is written straight from DartConnect's
 *  `start_date`, so nothing in our code guarantees it's set. Both current
 *  seasons have one, which is why this has never shown up. */
export const seasonsNewestFirst = sql`${seasons.startDate} desc nulls last`;
