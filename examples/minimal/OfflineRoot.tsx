/* Mounted once in the signed-in shell. It starts the kit and polls the outbox. Renders its children unchanged. */
import type { ReactNode } from "react";
import { OfflineProvider } from "../../src/react/index";
import { kit } from "./offline";

export function OfflineRoot({ account, children }: { account: { id: number; name: string }; children: ReactNode }) {
  return (
    <>
      <OfflineProvider kit={kit} ownerId={`user-${account.id}`} account={account} />
      {children}
    </>
  );
}
