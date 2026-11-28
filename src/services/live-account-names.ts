import { getPrismaClient } from '../prisma-client';

/**
 * What the user currently calls each account, keyed the way snapshot accounts
 * are (`accountId` in finances-overview-service).
 *
 * Renaming an account writes the Account or ManualAccount row and only reaches
 * the snapshot on the next rebuild, which re-reads every provider. Pages that
 * name accounts read these live so a rename shows up at once. Connected accounts
 * are keyed by `plaidAccountId` (SnapTrade rows use `snaptrade-{id}`); manual
 * accounts have no Account row and appear in the snapshot as `manual-{id}`.
 */
export async function loadLiveAccountNames(userId: string): Promise<Map<string, string>> {
  const prisma = getPrismaClient();
  const [connectedAccounts, manualAccounts] = await Promise.all([
    prisma.account.findMany({ where: { userId }, select: { plaidAccountId: true, name: true } }),
    prisma.manualAccount.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  return liveAccountNameMap(connectedAccounts, manualAccounts);
}

export function liveAccountNameMap(
  connectedAccounts: ReadonlyArray<{ plaidAccountId: string | null; name: string }>,
  manualAccounts: ReadonlyArray<{ id: string; name: string }>
): Map<string, string> {
  const names = new Map<string, string>();
  for (const account of connectedAccounts) {
    if (account.plaidAccountId) names.set(account.plaidAccountId, account.name);
  }
  for (const account of manualAccounts) {
    names.set(`manual-${account.id}`, account.name);
  }
  return names;
}
