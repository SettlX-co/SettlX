import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Pg } from '../../db/client';
import type { Hit, Subject } from '../sanctions/screen';
import { csvRecords, entryOf, PEP_URL, queryKeys, scoreCandidates, type PepEntry } from './pep';

/**
 * The PEP collection, kept in Postgres (pep_entries) and refreshed daily.
 *
 * A refresh streams the file into a staging table, indexes it, and swaps it
 * in within one transaction: a screening during a refresh reads the previous
 * day's data, never a half-loaded table. A download that fails, or brings
 * far fewer people than expected, leaves the current table as it is and is
 * reported -- the same rule as the sanctions lists.
 */

export const PEP_REFRESH_EVERY_MS = 24 * 60 * 60_000;
/** Older than this, the data is reported as stale. */
export const PEP_STALE_AFTER_MS = 72 * 60 * 60_000;
/** Fewer people than this from a download means a broken file. */
const MIN_ENTRIES = 100_000;
const BATCH = 2000;
/** Candidates read back for one name, at most. */
const MAX_CANDIDATES = 3000;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

export interface PepStatus {
  fetchedAt: string | null;
  entries: number;
  lastError: string | null;
}

export class PepStore {
  private fetchedAt: string | null = null;
  private etag: string | null = null;
  private entries = 0;
  private lastError: string | null = null;
  private loading = false;

  constructor(
    private readonly pg: Pg,
    private readonly fetchImpl: Fetch = fetch,
    private readonly log: Log = console as any,
    private readonly url = PEP_URL,
    private readonly minEntries = MIN_ENTRIES,
  ) {}

  get ready(): boolean { return this.entries > 0; }

  status(): PepStatus {
    return { fetchedAt: this.fetchedAt, entries: this.entries, lastError: this.lastError };
  }

  stale(now = new Date()): boolean {
    return !this.fetchedAt || now.getTime() - Date.parse(this.fetchedAt) > PEP_STALE_AFTER_MS;
  }

  /** What the last load left behind, from the database. */
  async init(): Promise<void> {
    const [m] = await this.pg`select fetched_at, etag, entries from pep_meta where id = 1`;
    if (m) {
      this.fetchedAt = m.fetched_at ? new Date(m.fetched_at).toISOString() : null;
      this.etag = m.etag ?? null;
      this.entries = Number(m.entries ?? 0);
    }
  }

  /** Download and load the collection if it changed. True when new data was loaded. */
  async refresh(): Promise<boolean> {
    if (this.loading) return false;
    this.loading = true;
    try {
      const res = await this.fetchImpl(this.url, { headers: this.etag && this.entries ? { 'If-None-Match': this.etag } : {} });
      if (res.status === 304) {
        await this.saveMeta(new Date(), this.etag, this.entries);
        this.lastError = null;
        return false;
      }
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const count = await this.load(res.body as unknown as WebReadableStream);
      await this.saveMeta(new Date(), res.headers.get('etag'), count);
      this.lastError = null;
      this.log.info({ entries: count }, 'PEP collection loaded');
      return true;
    } catch (e) {
      this.lastError = String((e as Error)?.message ?? e);
      this.log.warn({ err: this.lastError }, 'PEP collection refresh failed; keeping the current data');
      await this.pg`drop table if exists pep_entries_next`.catch(() => undefined);
      return false;
    } finally {
      this.loading = false;
    }
  }

  private async load(body: WebReadableStream): Promise<number> {
    const pg = this.pg;
    await pg`drop table if exists pep_entries_next`;
    // No index while loading: building one at the end is several times faster
    // than keeping it up to date row by row.
    await pg`create table pep_entries_next (like pep_entries including defaults)`;

    const text = Readable.fromWeb(body).setEncoding('utf8') as AsyncIterable<string>;
    let header: string[] | null = null;
    const seen = new Set<string>();
    let batch: PepEntry[] = [];
    let count = 0;
    const flush = async () => {
      if (!batch.length) return;
      const json = JSON.stringify(batch.map((e) => ({
        ref: e.ref, names: e.names, birth_years: e.birthYears, countries: e.countries, positions: e.positions, keys: e.keys,
      })));
      await pg`
        insert into pep_entries_next (ref, names, birth_years, countries, positions, keys)
        select x.ref,
               array(select jsonb_array_elements_text(x.names)),
               array(select jsonb_array_elements_text(x.birth_years)::int),
               array(select jsonb_array_elements_text(x.countries)),
               x.positions,
               array(select jsonb_array_elements_text(x.keys))
        from jsonb_to_recordset(${json}::jsonb)
          as x(ref text, names jsonb, birth_years jsonb, countries jsonb, positions text, keys jsonb)`;
      count += batch.length;
      batch = [];
    };
    for await (const row of csvRecords(text)) {
      if (!header) { header = row; continue; }
      const e = entryOf(header, row);
      if (!e || seen.has(e.ref)) continue;
      seen.add(e.ref);
      batch.push(e);
      if (batch.length >= BATCH) await flush();
    }
    await flush();
    if (count < this.minEntries) throw new Error(`only ${count} people in the download; expected at least ${this.minEntries}`);

    await pg`alter table pep_entries_next add primary key (ref)`;
    await pg`create index on pep_entries_next using gin (keys)`;
    await pg.begin(async (tx) => {
      await tx`alter table pep_entries rename to pep_entries_old`;
      await tx`alter table pep_entries_next rename to pep_entries`;
      await tx`drop table pep_entries_old`;
    });
    return count;
  }

  private async saveMeta(at: Date, etag: string | null, entries: number) {
    await this.pg`
      insert into pep_meta (id, fetched_at, etag, entries) values (1, ${at.toISOString()}::timestamptz, ${etag}, ${entries})
      on conflict (id) do update set fetched_at = excluded.fetched_at, etag = excluded.etag, entries = excluded.entries`;
    this.fetchedAt = at.toISOString();
    this.etag = etag;
    this.entries = entries;
  }

  /** The PEPs a person's name resembles; empty when the collection is not loaded. */
  async screen(subject: Subject): Promise<Hit[]> {
    if (!this.ready || subject.kind !== 'person') return [];
    const q = queryKeys(subject);
    if (!q) return [];
    const rows = await this.pg`
      select ref, names, birth_years, countries, positions from pep_entries
      where keys && ${q.keys}::text[]
        and (select count(distinct u.t) from unnest(${q.tokenOf}::int[], ${q.keys}::text[]) as u(t, k)
             where u.k = any(pep_entries.keys)) >= ${q.need}
      limit ${MAX_CANDIDATES}`;
    return scoreCandidates(subject, rows.map((r: any) => ({
      ref: r.ref, names: r.names, birthYears: (r.birth_years ?? []).map(Number), countries: r.countries ?? [], positions: r.positions ?? '',
    })));
  }
}
