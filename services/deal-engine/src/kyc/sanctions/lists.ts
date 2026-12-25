import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SanctionsIndex, type Hit, type Subject } from './screen';
import { SOURCES, parseEu, parseOfac, parseUk, parseUn, type SanctionEntry, type SourceId } from './sources';

/**
 * The four official lists, downloaded, kept on disk, and held in memory as
 * one screening index.
 *
 * ## Failure is per list, and never silent
 *
 * Each list refreshes on its own. A publisher being unreachable leaves that
 * list at its last good copy rather than emptying it -- a screen against
 * yesterday's list beats a screen against nothing -- and its age is reported
 * with every screening, so a reviewer can see when a "clear" rests on stale
 * data. A list that has never loaded makes every screening `unavailable`,
 * not `clear`: absence of a list is not absence of a match.
 *
 * ## Files stay bytes
 *
 * The UK file is 50 MB, and as one text on the heap about 97: more than the
 * engine has left. A file is compared by the digest of its bytes, and its
 * bytes are read a piece at a time (sources.ts) only when that has changed.
 */

export const REFRESH_EVERY_MS = 12 * 60 * 60_000;
/** Older than this, a list is reported as stale. */
export const STALE_AFTER_MS = 72 * 60 * 60_000;

export interface ListStatus {
  source: SourceId;
  label: string;
  fetchedAt: string | null;
  entries: number;
  sha256: string | null;
  lastError: string | null;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

function parse(source: SourceId, files: Buffer[]): SanctionEntry[] {
  switch (source) {
    case 'OFAC': return parseOfac([files[0], files[2]], [files[1], files[3]]);
    case 'UN': return parseUn(files[0].toString('utf8')); // 2 MB
    case 'EU': return parseEu(files[0]);
    case 'UK': return parseUk(files[0]);
  }
}

/** The files' digest, joined by a NUL so that moving bytes from one to the next changes it. */
function digestOf(files: Buffer[]): string {
  const h = createHash('sha256');
  files.forEach((f, i) => { if (i) h.update('\u0000'); h.update(f); });
  return h.digest('hex');
}

export class SanctionsLists {
  private index: SanctionsIndex | null = null;
  private readonly entries = new Map<SourceId, SanctionEntry[]>();
  private readonly status = new Map<SourceId, ListStatus>();

  constructor(
    /** Where downloaded lists are kept between restarts; null keeps them in memory only. */
    private readonly dir: string | null,
    private readonly fetchImpl: Fetch = fetch,
    private readonly log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void } = console as any,
    /** Fewer entries than this from a download means a broken file, not a short list. */
    private readonly minEntries = 50,
  ) {
    for (const id of Object.keys(SOURCES) as SourceId[]) {
      this.status.set(id, { source: id, label: SOURCES[id].label, fetchedAt: null, entries: 0, sha256: null, lastError: null });
    }
  }

  /** True once every list has loaded at least once. */
  get ready(): boolean {
    return [...this.status.values()].every((s) => s.entries > 0);
  }

  lists(): ListStatus[] {
    return [...this.status.values()].map((s) => ({ ...s }));
  }

  screen(subject: Subject): Hit[] {
    return this.index ? this.index.screen(subject) : [];
  }

  /** The lists as they were saved by the last successful refresh. */
  async loadFromDisk(): Promise<void> {
    if (!this.dir) return;
    let meta: Record<string, { fetchedAt: string; sha256: string }> = {};
    try { meta = JSON.parse(await readFile(join(this.dir, 'meta.json'), 'utf8')); } catch { return; }
    for (const id of Object.keys(SOURCES) as SourceId[]) {
      const m = meta[id];
      if (!m) continue;
      try {
        const files = await Promise.all(SOURCES[id].urls.map((_, i) => readFile(join(this.dir!, `${id}.${i}`))));
        this.accept(id, files, m.fetchedAt, m.sha256);
      } catch (e: any) {
        this.log.warn({ err: e, source: id }, 'saved sanctions list could not be loaded');
      }
    }
    this.rebuild();
  }

  /**
   * Downloads every list. Returns the sources whose content changed, which is
   * what tells the caller to screen everyone again.
   */
  async refresh(): Promise<SourceId[]> {
    const changed: SourceId[] = [];
    for (const id of Object.keys(SOURCES) as SourceId[]) {
      const st = this.status.get(id)!;
      try {
        const files: Buffer[] = [];
        for (const url of SOURCES[id].urls) {
          const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(180_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
          files.push(Buffer.from(await res.arrayBuffer()));
        }
        const sha256 = digestOf(files);
        const fetchedAt = new Date().toISOString();
        if (sha256 === st.sha256) {
          st.fetchedAt = fetchedAt;
          st.lastError = null;
        } else {
          this.accept(id, files, fetchedAt, sha256);
          changed.push(id);
          // Keeping a copy on disk is for the next restart. Failing to is
          // worth a warning, not worth refusing a list that loaded fine.
          await this.save(id, files).catch((e) =>
            this.log.warn({ err: e, source: id }, 'sanctions list could not be saved to disk'));
        }
      } catch (e: any) {
        st.lastError = String(e?.message ?? e);
        this.log.warn({ err: e, source: id }, 'sanctions list refresh failed; keeping the previous copy');
      }
    }
    if (changed.length) this.rebuild();
    await this.saveMeta().catch((e) => this.log.warn({ err: e }, 'sanctions list metadata could not be saved'));
    this.log.info({ lists: this.lists().map((s) => ({ s: s.source, n: s.entries, at: s.fetchedAt, err: s.lastError })) }, 'sanctions lists refreshed');
    return changed;
  }

  private accept(id: SourceId, files: Buffer[], fetchedAt: string, sha256: string) {
    const parsed = parse(id, files);
    // A download that parses to almost nothing is a changed format or an
    // error page, not a list that emptied overnight.
    if (parsed.length < this.minEntries) throw new Error(`${id} list parsed to ${parsed.length} entries; refusing it`);
    this.entries.set(id, parsed);
    Object.assign(this.status.get(id)!, { fetchedAt, sha256, entries: parsed.length, lastError: null });
  }

  private rebuild() {
    this.index = new SanctionsIndex([...this.entries.values()].flat());
  }

  private async save(id: SourceId, files: Buffer[]) {
    if (!this.dir) return;
    await mkdir(this.dir, { recursive: true });
    for (let i = 0; i < files.length; i++) {
      const path = join(this.dir, `${id}.${i}`);
      await writeFile(path + '.tmp', files[i]);
      await rename(path + '.tmp', path);
    }
  }

  private async saveMeta() {
    if (!this.dir) return;
    const meta: Record<string, { fetchedAt: string; sha256: string }> = {};
    for (const s of this.status.values()) {
      if (s.fetchedAt && s.sha256) meta[s.source] = { fetchedAt: s.fetchedAt, sha256: s.sha256 };
    }
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, 'meta.json.tmp'), JSON.stringify(meta, null, 2), 'utf8');
    await rename(join(this.dir, 'meta.json.tmp'), join(this.dir, 'meta.json'));
  }

  /** True when the oldest successful download is older than `ms`. */
  olderThan(ms: number, now = Date.now()): boolean {
    return [...this.status.values()].some((s) => !s.fetchedAt || now - Date.parse(s.fetchedAt) > ms);
  }
}
