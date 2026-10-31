/** Marks a match that was awarded rather than played. A forfeited match has no
 *  DartConnect recap, so this sits where the recap link would otherwise be.
 *  `compact` is for the fixed-width slot on the homepage, where the full word
 *  would push the row out of line. */
export function ForfeitBadge({
  teamName,
  compact = false,
}: {
  teamName?: string | null;
  compact?: boolean;
}) {
  return (
    <span
      title={teamName ? `${teamName} forfeited` : "Forfeited"}
      className="text-[0.6rem] uppercase tracking-wider text-amber-600 font-semibold shrink-0"
    >
      {compact ? "F" : "Forfeit"}
    </span>
  );
}
