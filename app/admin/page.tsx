import { db, seasons, seasonsNewestFirst } from "@/lib/db";
import { logInvocation } from "@/lib/telemetry";
import AdminPanel from "./AdminPanel";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  logInvocation("/admin");
  const allSeasons = await db
    .select({ id: seasons.id, name: seasons.name, isActive: seasons.isActive, visible: seasons.visible, lastScrapedAt: seasons.lastScrapedAt })
    .from(seasons)
    .orderBy(seasonsNewestFirst);

  // Pass secret to client so it can authenticate API calls from the admin UI.
  // The admin page itself has no auth for now — add page-level auth when needed.
  const secret = process.env.SCRAPE_SECRET ?? "";

  return (
    <div className="max-w-2xl mx-auto">
      <h1 className="text-xl font-semibold text-slate-100 mb-6">Admin</h1>
      <AdminPanel seasons={allSeasons} secret={secret} />
    </div>
  );
}
