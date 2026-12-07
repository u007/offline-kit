/* Lists the changes the server refused because the row moved on, and lets the person keep theirs or keep mine. The kit
 * never resolves a conflict itself: this screen is the only place it is resolved. */
import type { ConflictResolution } from "../../src/index";
import { useConflicts } from "../../src/react/index";
import { kit } from "./offline";

export function ConflictList() {
  const conflicts = useConflicts(kit);
  if (conflicts.length === 0) return null;
  return (
    <section aria-label="Conflicts">
      <h2>Changes held for you to decide</h2>
      <ul>
        {conflicts.map((conflict) => (
          <li key={conflict.id}>
            <p>
              {conflict.description}: {conflict.reason === "deleted" ? "the todo was deleted on the server" : "the todo changed on the server"}
            </p>
            <button type="button" onClick={() => resolve(conflict.id, { keep: "mine" })}>
              Keep mine
            </button>{" "}
            <button type="button" onClick={() => resolve(conflict.id, { keep: "theirs" })}>
              Keep theirs
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function resolve(id: string, resolution: ConflictResolution): void {
  kit.conflicts.resolve(id, resolution).catch((err: unknown) => {
    console.error("could not resolve the conflict", { conflict: id, error: err instanceof Error ? err.message : String(err) });
  });
}
