/* Stand-in for the app's server functions. In a real app these are server functions that call the database, check
 * the session, and run the change under applyIdempotent (see docs/SERVER_CONTRACT.md). The shape of their inputs is
 * the part the kit relies on: every change takes idempotencyKey and deviceAt, and a versioned change takes the version
 * it was based on. The version check here is the one the server runs in its own UPDATE. */
import { assertExpectedVersion } from "../../src/server/index";
import type { Todo } from "./offline";

/** The rows this stub holds. A real server keeps them in its database. */
const rows = new Map<string, Todo>([
  ["t1", { id: "t1", title: "Buy milk", done: false, updatedAt: "2026-11-04T00:00:00.000Z" }],
  ["t2", { id: "t2", title: "Renew insurance", done: true, updatedAt: "2026-11-04T00:00:00.000Z" }],
]);

export async function loadTodos(): Promise<Todo[]> {
  return [...rows.values()];
}

export type SaveTodoInput = {
  id: string;
  done: boolean;
  idempotencyKey: string;
  deviceAt: string;
  /** The row version the device was based on. Undefined for an insert. */
  expectedVersion: string | number | undefined;
};

/** Saves one todo. Throws a ConflictError when the row moved on since the device loaded it. */
export async function saveTodo(input: SaveTodoInput): Promise<{ version: string }> {
  const current = rows.get(input.id);
  assertExpectedVersion(current?.updatedAt, input.expectedVersion, current);
  if (current === undefined) throw new Error(`no todo ${input.id}`);
  const version = new Date().toISOString();
  rows.set(input.id, { ...current, done: input.done, updatedAt: version });
  return { version };
}
