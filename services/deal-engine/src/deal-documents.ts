import type { FastifyInstance } from 'fastify';
import type { DealRepository } from './deal.repository';
import { UUID_RE } from './modes-guards';

type Guard = (req: any, reply: any) => Promise<any>;

/** What the supporting-document routes take from server.ts. Tests hand in fakes (deal-documents.test.ts). */
export interface DealDocumentDeps {
  repo: Pick<DealRepository, 'addDocument' | 'listDocuments'>;
  requireAuth: Guard;
  /** server.ts loadDealForCaller: the deal, or null once it answered 404 to someone who may not see it. */
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  /** server.ts isDealParty. */
  isDealParty: (u: any, deal: any) => boolean;
}

/**
 * A deal's supporting documents, hash-anchored: only the filename (sealed) and its SHA-256 are stored, and anchoring
 * one writes DOCUMENT_ANCHORED into the deal's audit chain. These routes carried only `requireAuth`, so anyone signed
 * in who had a deal id could list its documents and anchor one into its chain; on a back-to-back pair that included
 * the purchase's, which may name the supplier. Now as every deal-scoped route: the deal is read through
 * loadDealForCaller (404 to anyone else), and only its buyer or seller anchors a document.
 */
export function registerDealDocumentRoutes(app: FastifyInstance, d: DealDocumentDeps): void {
  app.post('/v1/deals/:id/documents', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id } = req.params as any;
    if (!UUID_RE.test(String(id))) return reply.code(404).send({ error: 'not_found' });
    const deal = await d.loadDealForCaller(req, reply, String(id));
    if (!deal) return;
    // The parties' own papers: an operator or an inspector who may read the deal anchors none.
    if (u?.role !== 'CUSTOMER' || !d.isDealParty(u, deal)) {
      return reply.code(403).send({ error: 'only the buyer or the seller of this deal can add a document' });
    }
    if (deal.erasedAt) return reply.code(409).send({ error: 'this deal was erased' });
    const { filename, sha256 } = (req.body as any) ?? {};
    if (!filename || !sha256) return reply.code(400).send({ error: 'filename and sha256 required' });
    const row = await d.repo.addDocument(deal.id, { filename, sha256, uploadedBy: u.userId ?? u.sub });
    return reply.code(201).send(row);
  });

  app.get('/v1/deals/:id/documents', { preHandler: d.requireAuth }, async (req, reply) => {
    const { id } = req.params as any;
    if (!UUID_RE.test(String(id))) return reply.code(404).send({ error: 'not_found' });
    const deal = await d.loadDealForCaller(req, reply, String(id));
    if (!deal) return;
    return d.repo.listDocuments(deal.id);
  });
}
