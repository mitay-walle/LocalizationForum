import postgres from 'postgres';
import { env } from './env.js';

let client: postgres.Sql | undefined;

/** Share a pool per function instance. Disable prepared statements for transaction pooling. */
export function db(): postgres.Sql {
  if (!client) {
    client = postgres(env('DATABASE_URL'), {
      max: Number(process.env.DB_POOL_MAX ?? 3),
      prepare: false,
      idle_timeout: 20,
      onnotice: () => {},
      // Return bigint IDs and counts as numbers within the safe integer range.
      types: { bigint: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) } },
    });
  }
  return client;
}

export async function closeDb() {
  await client?.end({ timeout: 5 });
  client = undefined;
}
