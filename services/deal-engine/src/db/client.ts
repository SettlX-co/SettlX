import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const connectionString = process.env.DATABASE_URL ?? 'postgres://settlx:settlx@localhost:5432/settlx';
const queryClient = postgres(connectionString);

export const db = drizzle(queryClient, { schema });
export { schema };
/** The raw client, for bulk loads Drizzle has no shape for (kyc/pep/). */
export const pg = queryClient;
export type Pg = typeof queryClient;


