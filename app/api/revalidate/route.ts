import { NextRequest, NextResponse } from "next/server";
import { revalidatePath, revalidateTag } from "next/cache";
import { PUBLIC_DATA_TAG } from "@/lib/cache";

export const runtime = "nodejs";

// Called by the scrape background function after a successful scrape to bust
// the ISR cache so users see fresh data immediately.
export async function POST(req: NextRequest) {
  const secret = process.env.SCRAPE_SECRET;
  const authHeader = req.headers.get("authorization");
  if (secret && authHeader !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  revalidatePath("/", "layout"); // busts all pages that share the root layout

  // `{ expire: 0 }` is the only value here that actually purges. A named
  // profile does the opposite of what it sounds like: Netlify's cache handler
  // turns the profile's `expire` into `expireAt = now + expire`, and only
  // treats an entry as a miss once `expireAt <= Date.now()`. With "max"
  // (expire: 365 days) nothing under the tag could ever expire, so entries
  // came back merely "stale" -- and a stale entry is still served. Worse, that
  // stale read triggers a background re-render which reads the equally stale
  // data cache and stores its output as a fresh entry, locking the old numbers
  // in for the whole 24h revalidate window. A scrape would write the right
  // scores and the site would go on showing the old ones.
  //
  // Zero makes `expireAt = now`, so the next read is a real miss. The
  // single-argument form means the same thing but is deprecated, and
  // `updateTag` throws outside a Server Action.
  revalidateTag(PUBLIC_DATA_TAG, { expire: 0 });

  return NextResponse.json({ ok: true, revalidated: true });
}
