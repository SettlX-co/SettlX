// Thin client for deal-engine's session-cookie auth. Sessions are NEVER
// persisted across a step boundary — a background scenario can span real
// days, far longer than the 12h session cookie deal-engine issues, so every
// step logs in fresh rather than reusing a stored session.

export class DealEngineSession {
  private cookie: string | null = null;
  public userId!: string;
  public role!: string;
  public party?: string;
  public institution?: string;

  constructor(private apiUrl: string) {}

  static async login(apiUrl: string, email: string, password: string): Promise<DealEngineSession> {
    const s = new DealEngineSession(apiUrl);
    const res = await fetch(`${apiUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const setCookie = res.headers.get('set-cookie');
    if (!res.ok || !setCookie) {
      const text = await res.text().catch(() => '');
      throw new Error(`login failed for ${email}: ${res.status} ${text}`);
    }
    s.cookie = setCookie.split(';')[0];
    const body = await res.json();
    if (body.mfaRequired) {
      throw new Error(`login for ${email} requires MFA, which the simulation cannot complete`);
    }
    s.userId = body.userId ?? body.sub;
    s.role = body.role;
    s.party = body.party;
    s.institution = body.institution;
    return s;
  }

  async call(method: string, path: string, body?: any): Promise<any> {
    const res = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
    }
    return text ? JSON.parse(text) : {};
  }

  async callMultipart(path: string, fields: Record<string, string>, file: { filename: string; content: Buffer; contentType: string }): Promise<any> {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    fd.append('file', new Blob([new Uint8Array(file.content)], { type: file.contentType }), file.filename);
    const res = await fetch(`${this.apiUrl}${path}`, {
      method: 'POST',
      headers: { ...(this.cookie ? { Cookie: this.cookie } : {}) },
      body: fd,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`POST ${path} -> ${res.status}: ${text}`);
    }
    return text ? JSON.parse(text) : {};
  }
}

export function reqEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set (see services/simulation-engine/.env)`);
  return v;
}

/** Logs in as buyer, seller and both operators — used at the start of nearly
 * every step that needs one of these four identities. Cheap (a few hundred
 * ms), and safe to call from any step regardless of how long ago the
 * scenario started. */
export async function loginBuyer(apiUrl: string) { return DealEngineSession.login(apiUrl, reqEnv('SIM_BUYER_EMAIL'), reqEnv('SIM_BUYER_PASSWORD')); }
export async function loginSeller(apiUrl: string) { return DealEngineSession.login(apiUrl, reqEnv('SIM_SELLER_EMAIL'), reqEnv('SIM_SELLER_PASSWORD')); }
export async function loginSettlxOp(apiUrl: string) { return DealEngineSession.login(apiUrl, reqEnv('SIM_SETTLX_OPERATOR_EMAIL'), reqEnv('SIM_SETTLX_OPERATOR_PASSWORD')); }
export async function loginDelubacOp(apiUrl: string) { return DealEngineSession.login(apiUrl, reqEnv('SIM_DELUBAC_OPERATOR_EMAIL'), reqEnv('SIM_DELUBAC_OPERATOR_PASSWORD')); }

/** The three field-controller demo accounts seeded by seed-controllers.ts. */
const KNOWN_INSPECTORS = [
  { email: 'controle.dakar@demo.settlx', password: 'demo1234' },
  { email: 'controle.mangalore@demo.settlx', password: 'demo1234' },
  { email: 'controle.lehavre@demo.settlx', password: 'demo1234' },
];

/** Logs in as whichever known demo inspector matches the given controllerId
 * (auto-assigned by deal-engine's scoring — the simulation doesn't get to
 * pick which one). */
export async function loginInspectorById(apiUrl: string, controllerId: string): Promise<DealEngineSession> {
  for (const c of KNOWN_INSPECTORS) {
    const s = await DealEngineSession.login(apiUrl, c.email, c.password);
    if (s.userId === controllerId) return s;
  }
  throw new Error(`assigned controller ${controllerId} is not one of the known demo inspector accounts`);
}

export function evenSplitMilestones(n: number): Array<{ seq: number; title: string; pct: number }> {
  const base = Math.floor(100 / n);
  const milestones = Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    title: n === 1 ? 'Full delivery' : `Tranche ${i + 1}/${n}`,
    pct: base,
  }));
  milestones[milestones.length - 1].pct += 100 - base * n; // absorb rounding remainder
  return milestones;
}

// A 1x1 transparent PNG — just needs to be a real, hashable file for the
// inspector "photo" upload; its content is never inspected by deal-engine.
export const STUB_PHOTO_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
