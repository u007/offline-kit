/* The offline setup for a todo list. Everything an app writes is here: one collection, one mutation, one kit.
 *
 * Steps, in order:
 * 1. defineCollection: the row type, its key, the server read that refreshes it, and its version (`versionOf`).
 * 2. defineMutation: the server call for one kind of offline change, and its status-page text. It is versioned (`true`),
 *    so a change the server refuses for a conflict is held for a person instead of being discarded.
 * 3. createOfflineKit: the one object the app holds. Its names are the only place these strings appear.
 * 4. Reads use the collections (useLiveQuery). Writes use queueChange, never a server call from a screen. */
import { QueryClient } from "@tanstack/react-query";
import { createOfflineKit, defineCollection, defineMutation } from "../../src/index";
import { loadTodos, saveTodo } from "./server-stub";

export type Todo = { id: string; title: string; done: boolean; updatedAt: string };

export const queryClient = new QueryClient();

const collections = {
  todos: defineCollection<Todo>({
    id: "todos",
    getKey: (todo) => todo.id,
    versionOf: (todo) => todo.updatedAt,
    load: () => loadTodos(),
  }),
};

export const kit = createOfflineKit({
  appId: "todo-demo",
  schemaVersion: 1,
  queryClient,
  collections,
  mutations: {
    "todo.setDone": defineMutation<"todos", Todo, true>({
      collection: "todos",
      describe: (m) => `${m.modified.done ? "done" : "reopened"}: ${m.modified.title}`,
      send: ({ mutation, idempotencyKey, deviceAt, expectedVersion }) =>
        saveTodo({ id: String(mutation.key), done: mutation.modified.done, idempotencyKey, deviceAt, expectedVersion }),
    }),
  },
  isSessionExpired: (err) => err instanceof Error && err.message === "Not signed in.",
  // The kit pauses sends and keeps the change. Sign in again, then the app calls kit.resume().
  onSessionExpired: () => window.location.assign("/login"),
  onEvent: (event) => {
    // The kit reports; the app shows. A real app passes these to its toast library.
    console.info("offline event", event);
  },
});

/** Marks a todo done or open, offline or online. The optimistic change is applied inside queueChange. */
export function toggleTodo(todo: Todo): void {
  kit.queueChange("todo.setDone", () => {
    const todos = kit.collections?.todos;
    if (todos === undefined || todos === null) return;
    todos.update(todo.id, (draft) => {
      draft.done = !draft.done;
      draft.updatedAt = new Date().toISOString();
    });
  });
}
