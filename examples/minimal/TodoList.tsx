/* A list that reads offline. The outer component waits for the kit to start; the inner one reads the collection. Rows
 * with a change waiting in the outbox are marked "queued"; rows with an open conflict are marked "conflict". */
import { useLiveQuery } from "@tanstack/react-db";
import type { OfflineCollection } from "../../src/index";
import { useConflictRows, useOfflineCollections, useOfflineStatus, usePendingRows } from "../../src/react/index";
import { kit, toggleTodo, type Todo } from "./offline";

export function TodoList() {
  const collections = useOfflineCollections(kit);
  if (collections === null) return <p>Loading saved todos.</p>;
  return <TodoRows todos={collections.todos} />;
}

function TodoRows({ todos }: { todos: OfflineCollection<Todo> }) {
  const status = useOfflineStatus(kit);
  const pending = usePendingRows(kit);
  const conflicts = useConflictRows(kit);
  const { data } = useLiveQuery((q) => q.from({ todo: todos }).select(({ todo }) => ({ ...todo })));

  return (
    <section>
      {!status.serverReachable && <p>Offline. Changes are saved on this device and sent when the server answers.</p>}
      <ul>
        {data.map((todo) => (
          <li key={todo.id}>
            <button type="button" onClick={() => toggleTodo(todo)}>
              {todo.done ? "Reopen" : "Done"}
            </button>{" "}
            {todo.title}
            {pending.todos.has(todo.id) && <em> (queued)</em>}
            {conflicts.todos.has(todo.id) && <em> (conflict)</em>}
          </li>
        ))}
      </ul>
    </section>
  );
}
