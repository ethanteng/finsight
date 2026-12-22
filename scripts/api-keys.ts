import * as dotenv from 'dotenv';

// A DATABASE_URL already in the environment wins, so a production run is explicit.
dotenv.config({ path: '.env.local' });

import { getPrismaClient } from '../src/prisma-client';
import { createApiKey, listApiKeys, revokeApiKey } from '../src/services/api-keys';

/**
 * Create, list and revoke keys for the read-only API (docs/READ_ONLY_API.md).
 *
 *   npm run api-keys -- create --user you@x.com --name "Home dashboard"
 *   npm run api-keys -- list --user you@x.com
 *   npm run api-keys -- revoke --user you@x.com --id <key id>
 *
 * `--user` takes an email or a user id. A new key is printed once and cannot be
 * shown again. Needs the add_api_keys migration deployed.
 */

const USAGE = 'Usage: npm run api-keys -- <create|list|revoke> --user <email or id> [--name <name>] [--id <key id>]';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function databaseHost(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').host;
  } catch {
    return 'an unknown host';
  }
}

async function main() {
  const command = process.argv[2];
  const who = argument('--user');
  if (!who || !['create', 'list', 'revoke'].includes(command)) throw new Error(USAGE);
  console.log(`Database: ${databaseHost()}`);

  const user = await getPrismaClient().user.findFirst({
    where: { OR: [{ id: who }, { email: { equals: who, mode: 'insensitive' } }] },
    select: { id: true, email: true },
  });
  if (!user) throw new Error(`No user ${who}`);

  if (command === 'create') {
    const { key, summary } = await createApiKey(user.id, argument('--name') ?? '');
    console.log(`Created "${summary.name}" (${summary.id}) for ${user.email}. Copy the key now; it cannot be shown again:\n\n${key}\n`);
  } else if (command === 'list') {
    const keys = await listApiKeys(user.id);
    if (keys.length === 0) console.log(`${user.email} has no API keys.`);
    for (const key of keys) {
      const state = key.revokedAt ? `revoked ${key.revokedAt.toISOString()}` : 'live';
      console.log(`${key.id}  ${key.prefix}…  ${state}  last used ${key.lastUsedAt?.toISOString() ?? 'never'}  ${key.name}`);
    }
  } else {
    const id = argument('--id');
    if (!id) throw new Error(USAGE);
    if (!await revokeApiKey(user.id, id)) throw new Error(`${user.email} has no live key ${id}`);
    console.log(`Revoked ${id}.`);
  }
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => getPrismaClient().$disconnect());
