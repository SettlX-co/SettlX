/// <reference types="node" />
import 'dotenv/config';
import type { Config } from 'drizzle-kit';
import { secretOrUndefined } from './src/secrets';

export default {
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  // Through the secret provider: under SECRET_PROVIDER=command the connection string lives in the key manager.
  dbCredentials: { url: secretOrUndefined('DATABASE_URL') ?? 'postgres://settlx:settlx@localhost:5432/settlx' },
} satisfies Config;