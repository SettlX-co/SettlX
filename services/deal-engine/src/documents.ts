import PDFDocument from 'pdfkit';
import { createHash } from 'node:crypto';
import { insuredSuggestion } from './deal-amount';
import { countryName, governingLawLabel, governingLawCaution } from './jurisdictions';

export type DocType =
  | 'PURCHASE_CONTRACT' | 'LETTER_OF_CREDIT' | 'DEPOSIT_CERTIFICATE'   // buyer-issued
  | 'PROFORMA_INVOICE' | 'COMMERCIAL_INVOICE' | 'DELIVERY_NOTE' | 'PACKING_LIST' // seller-issued
  | 'CERTIFICATE_OF_ORIGIN' | 'INSURANCE_CERTIFICATE' // seller-issued
  | 'CONTRACT_AMENDMENT'; // bilateral (buyer or seller may generate once accepted)
export type Lang = 'en' | 'fr';

export interface MilestoneLine { seq: number; title: string; pct: number; amount: string }

export interface DocContext {
  lang: Lang;
  reference: string;
  createdAt: Date;
  applicantName: string;   // buyer
  beneficiaryName: string; // seller
  assetDescription?: string;
  productType?: string;
  destinationPort?: string;
  totalAmount: string;
  fundingCurrency: string;
  payoutCurrency: string;
  /** The whole fee the escrow takes: on a back-to-back sale, the base fee and the back-to-back fee together. */
  feeAmount?: string;
  /** The back-to-back part of `feeAmount`, on a back-to-back sale (b2b/purchase.ts feeLines). */
  b2bFeeAmount?: string;
  milestones: MilestoneLine[];
  refundDeadline?: Date | null;
  timelockWindowDays: number;
  escrowContractId?: string;
  fundTxHash?: string;
  fundedAmount?: string;
  buyerCountry?: string;
  sellerCountry?: string;
  governingLawCountry?: string;
  incoterm?: string;
  // Seller-issued documents: optional scope to a single milestone/shipment
  // (a multi-tranche deal ships in parts, each with its own paperwork).
  // Undefined = the document covers the whole deal.
  milestoneScope?: MilestoneLine | null;
  hsCode?: string;             // customs tariff classification, seller-declared per document
  logisticsDetails?: string;   // free text: packages, weights, container/vessel — seller-declared per document
  // Certificate of origin
  originCountry?: string;      // ISO2; defaults to sellerCountry if unset
  tradeAgreement?: string;     // e.g. "OHADA", "AfCFTA", "GSP" — free text, optional
  // Insurance certificate — the seller's own real policy reference; SettlX
  // never certifies coverage exists, only formats what the seller declares.
  insurer?: string;
  policyNumber?: string;
  insuredValue?: string;       // decimal string; if unset, computed as 110% of the scoped value (CIF/CIP convention)
  coverageType?: string;       // e.g. "All Risks (Institute Cargo Clauses A)"
  // Contract amendment
  amendmentSeq?: number;
  amendmentDescription?: string;
  amendmentDate?: Date;
  amendmentProposedBy?: string; // 'BUYER' | 'SELLER'
  // Country-specific template override, maintained by SettlX operators for a
  // given docType (+ seller's country, or a docType-wide default). Lets the
  // platform adapt to a new jurisdiction's requirements without a code change.
  templateExtraClause?: string;
  templateExtraFields?: Array<{ label: string; value: string }>;
}

const PAGE_MARGIN = 56;

function renderToBuffer(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: PAGE_MARGIN, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      build(doc);
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

function fmtDate(d: Date, lang: Lang): string {
  return d.toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'en-GB', { year: 'numeric', month: 'long', day: 'numeric' });
}

function letterhead(doc: PDFKit.PDFDocument, title: string) {
  doc.font('Times-Bold').fontSize(10).fillColor('#333').text('SettlX', PAGE_MARGIN, PAGE_MARGIN - 10, { continued: false });
  doc.font('Times-Roman').fontSize(8).fillColor('#777')
    .text('Trust infrastructure for global trade', PAGE_MARGIN, doc.y);
  doc.moveDown(1.2);
  doc.strokeColor('#c9a44c').lineWidth(1)
    .moveTo(PAGE_MARGIN, doc.y).lineTo(doc.page.width - PAGE_MARGIN, doc.y).stroke();
  doc.moveDown(1);
  doc.font('Times-Bold').fontSize(16).fillColor('#111').text(title, { align: 'center' });
  doc.moveDown(1.2);
}

function footer(doc: PDFKit.PDFDocument, lang: Lang, note: string) {
  const range = doc.bufferedPageRange();
  const total = range.count;
  for (let i = range.start; i < range.start + total; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.height - PAGE_MARGIN + 12;
    // Writing below the content margin would otherwise make pdfkit think the
    // text overflows and silently start a new page — lift the constraint just
    // for these two lines, then restore it.
    const realBottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Times-Roman').fontSize(7).fillColor('#999')
      .text(note, PAGE_MARGIN, bottom, { width: doc.page.width - PAGE_MARGIN * 2, align: 'center', lineBreak: true });
    doc.text(
      lang === 'fr' ? `Page ${i + 1} sur ${total}` : `Page ${i + 1} of ${total}`,
      PAGE_MARGIN, bottom + 18, { width: doc.page.width - PAGE_MARGIN * 2, align: 'center' },
    );
    doc.page.margins.bottom = realBottomMargin;
  }
}

function labelValue(doc: PDFKit.PDFDocument, label: string, value: string) {
  doc.font('Times-Bold').fontSize(9).fillColor('#555').text(label.toUpperCase());
  doc.font('Times-Roman').fontSize(11).fillColor('#111').text(value || '—');
  doc.moveDown(0.6);
}

/**
 * The fee lines a document shows, as [label, value]: the whole fee the escrow takes from the guaranty fund, and on a
 * back-to-back sale the back-to-back part of it, which its end buyer is told of (the deal page's own fee line). None
 * without a fee.
 */
export function feeRows(c: Pick<DocContext, 'lang' | 'feeAmount' | 'b2bFeeAmount' | 'fundingCurrency'>): Array<[string, string]> {
  if (!c.feeAmount) return [];
  const fr = c.lang === 'fr';
  const rows: Array<[string, string]> = [[fr ? 'Frais de plateforme (à la charge de l\'acheteur)' : 'Platform fee (borne by the buyer)', `${c.feeAmount} ${c.fundingCurrency}`]];
  if (c.b2bFeeAmount && /[1-9]/.test(c.b2bFeeAmount)) rows.push([fr ? 'dont frais adossés' : 'of which back-to-back fee', `${c.b2bFeeAmount} ${c.fundingCurrency}`]);
  return rows;
}

function partyLine(name: string, iso2: string | undefined, lang: Lang): string {
  if (!iso2) return name;
  // Avoid a redundant "(Country) (Country)" when the display name already
  // ends with its own parenthetical (e.g. demo contacts named "X (Senegal)").
  if (/\([^()]+\)\s*$/.test(name.trim())) return name;
  return `${name} (${countryName(iso2, lang)})`;
}

function twoCol(doc: PDFKit.PDFDocument, left: [string, string], right: [string, string]) {
  const colW = (doc.page.width - PAGE_MARGIN * 2) / 2 - 10;
  const y = doc.y;
  doc.font('Times-Bold').fontSize(9).fillColor('#555').text(left[0].toUpperCase(), PAGE_MARGIN, y, { width: colW });
  doc.font('Times-Roman').fontSize(11).fillColor('#111').text(left[1] || '—', PAGE_MARGIN, doc.y, { width: colW });
  const leftBottom = doc.y;
  doc.font('Times-Bold').fontSize(9).fillColor('#555').text(right[0].toUpperCase(), PAGE_MARGIN + colW + 20, y, { width: colW });
  doc.font('Times-Roman').fontSize(11).fillColor('#111').text(right[1] || '—', PAGE_MARGIN + colW + 20, doc.y, { width: colW });
  doc.y = Math.max(leftBottom, doc.y);
  doc.moveDown(0.6);
}

const INCOTERM_LABEL: Record<string, { en: string; fr: string }> = {
  EXW: { en: 'Ex Works', fr: 'À l\'usine' },
  FCA: { en: 'Free Carrier', fr: 'Franco transporteur' },
  FAS: { en: 'Free Alongside Ship', fr: 'Franco le long du navire' },
  FOB: { en: 'Free On Board', fr: 'Franco à bord' },
  CFR: { en: 'Cost and Freight', fr: 'Coût et fret' },
  CIF: { en: 'Cost, Insurance and Freight', fr: 'Coût, assurance et fret' },
  CPT: { en: 'Carriage Paid To', fr: 'Port payé jusqu\'à' },
  CIP: { en: 'Carriage and Insurance Paid To', fr: 'Port payé, assurance comprise, jusqu\'à' },
  DAP: { en: 'Delivered At Place', fr: 'Rendu au lieu de destination' },
  DPU: { en: 'Delivered at Place Unloaded', fr: 'Rendu au lieu de destination déchargé' },
  DDP: { en: 'Delivered Duty Paid', fr: 'Rendu droits acquittés' },
};

/**
 * Governing-law / jurisdiction clause. Defaults to the seller's country per
 * the standard private-international-law rule for sales of goods (the law
 * of the party performing the sale's characteristic obligation — see e.g.
 * Rome I Regulation Art. 4). Always paired with a caution note reminding the
 * parties this is a platform-structured selection, not legal advice.
 */
function governingLawClause(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const lawCountry = c.governingLawCountry;
  const lawLabel = governingLawLabel(lawCountry, c.lang);
  const forumName = lawCountry ? countryName(lawCountry, c.lang) : (fr ? 'non spécifié' : 'not specified');
  const caution = governingLawCaution(lawCountry, c.lang);

  doc.font('Times-Bold').fontSize(12).fillColor('#111').text(fr ? 'Droit applicable et juridiction' : 'Governing law and jurisdiction');
  doc.moveDown(0.4);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Le présent document est régi par ${lawLabel}${lawCountry ? ` (droit du vendeur, sauf choix contraire des parties)` : ''}. Les litiges sont réglés en priorité par le mécanisme d'arbitrage à seuil de SettlX (2 signatures sur 3) ; à défaut, les juridictions compétentes sont celles de ${forumName}.`
      : `This document is governed by ${lawLabel}${lawCountry ? ' (seller\'s law, unless the parties agree otherwise)' : ''}. Disputes are resolved primarily through SettlX\'s threshold-signature arbitration mechanism (2-of-3); absent that, the competent courts are those of ${forumName}.`,
  );
  if (caution) {
    doc.moveDown(0.3);
    const label = fr ? 'Remarque : ' : 'Note: ';
    doc.font('Times-Bold').fontSize(9).fillColor('#a8710f').text(label, { continued: true });
    doc.font('Times-Roman').fontSize(9).fillColor('#a8710f').text(caution);
  }
  if (c.incoterm) {
    doc.moveDown(0.3);
    const label = INCOTERM_LABEL[c.incoterm]?.[c.lang] ?? c.incoterm;
    doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
      fr
        ? `Conditions de livraison : ${c.incoterm} — ${label} (Incoterms® 2020).`
        : `Delivery terms: ${c.incoterm} — ${label} (Incoterms® 2020).`,
    );
  }
  doc.moveDown(0.3);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Cette désignation résulte d'un choix structuré des parties sur la plateforme SettlX. Elle ne constitue pas un conseil juridique ; les parties sont invitées à faire confirmer son applicabilité par un conseil indépendant dans la ou les juridictions concernées."
      : 'This designation results from a structured choice made by the parties on the SettlX platform. It does not constitute legal advice; the parties should have its enforceability confirmed by independent counsel in the relevant jurisdiction(s).',
  );
  doc.moveDown(1);
}

function signatureBlocks(
  doc: PDFKit.PDFDocument, lang: Lang, a: string, b: string,
  labels?: [string, string],
) {
  doc.moveDown(2);
  const colW = (doc.page.width - PAGE_MARGIN * 2) / 2 - 20;
  const y = doc.y;
  const line = (x: number, label: string, name: string) => {
    doc.strokeColor('#999').lineWidth(0.5).moveTo(x, y).lineTo(x + colW, y).stroke();
    doc.font('Times-Roman').fontSize(9).fillColor('#555').text(label, x, y + 4, { width: colW });
    doc.font('Times-Bold').fontSize(10).fillColor('#111').text(name, x, doc.y, { width: colW });
    doc.font('Times-Roman').fontSize(9).fillColor('#777')
      .text(`${lang === 'fr' ? 'Date' : 'Date'}: _______________`, x, doc.y + 6, { width: colW });
  };
  const [labelA, labelB] = labels ?? [
    lang === 'fr' ? "Donneur d'ordre (Acheteur)" : 'Applicant (Buyer)',
    lang === 'fr' ? 'Bénéficiaire (Vendeur)' : 'Beneficiary (Seller)',
  ];
  line(PAGE_MARGIN, labelA, a);
  line(PAGE_MARGIN + colW + 40, labelB, b);
}

// ---------------------------------------------------------------------------
// 1. Purchase contract — sales & purchase agreement between buyer and seller.
// ---------------------------------------------------------------------------
function renderPurchaseContract(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  letterhead(doc, fr ? 'CONTRAT DE VENTE INTERNATIONALE' : 'INTERNATIONAL SALE AND PURCHASE AGREEMENT');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Contrat n° ${c.reference}, conclu le ${fmtDate(c.createdAt, c.lang)} entre les parties désignées ci-après, régi par les conditions structurées enregistrées sur la plateforme SettlX.`
      : `Agreement No. ${c.reference}, entered into on ${fmtDate(c.createdAt, c.lang)} between the parties named below, governed by the structured terms recorded on the SettlX platform.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Acheteur' : 'Buyer', partyLine(c.applicantName, c.buyerCountry, c.lang)],
    [fr ? 'Vendeur' : 'Seller', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)]);
  twoCol(doc,
    [fr ? 'Type de produit' : 'Product type', c.productType ?? '—'],
    [fr ? 'Port de destination' : 'Destination port', c.destinationPort ?? '—']);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');

  twoCol(doc,
    [fr ? 'Prix total' : 'Total price', `${c.totalAmount} ${c.fundingCurrency}`],
    [fr ? 'Devise de paiement au vendeur' : 'Seller payout currency', c.payoutCurrency]);

  for (const [label, value] of feeRows(c)) labelValue(doc, label, value);

  doc.moveDown(0.4);
  doc.font('Times-Bold').fontSize(12).fillColor('#111').text(fr ? 'Échéancier de livraison et de paiement' : 'Delivery and payment schedule');
  doc.moveDown(0.4);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? 'Le prix est réglé par tranches, débloquées depuis un entiercement non-custodial (2 signatures sur 3) après validation de chaque jalon :'
      : 'The price is settled in tranches, released from a non-custodial escrow (2-of-3 multisig) upon validation of each milestone:',
  );
  doc.moveDown(0.3);
  c.milestones.forEach((m) => {
    doc.font('Times-Roman').fontSize(10).fillColor('#111')
      .text(`${m.seq}. ${m.title} — ${m.pct}% (${m.amount} ${c.fundingCurrency})`);
  });
  doc.moveDown(1);

  governingLawClause(doc, c);

  doc.font('Times-Bold').fontSize(12).fillColor('#111').text(fr ? 'Règlement des différends et remboursement' : 'Dispute resolution and refund');
  doc.moveDown(0.4);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Tout litige est réglé par un mécanisme de signature à seuil (2 sur 3) entre l'acheteur, le vendeur et SettlX : deux signatures quelconques débloquent les fonds, aucune partie ne pouvant agir seule. L'acheteur et le vendeur peuvent donc régler entre eux, et SettlX ne peut que dénouer un blocage. À défaut de déblocage, les fonds non distribués sont automatiquement remboursés à l'acheteur après une fenêtre glissante de ${c.timelockWindowDays} jours sans activité validée.`
      : `Any dispute is resolved through a 2-of-3 threshold-signature mechanism between the buyer, the seller and SettlX: any two signatures release the funds and no party can act alone. Buyer and seller may therefore settle between themselves, and SettlX can only break a deadlock. Absent a release, undistributed funds are automatically refunded to the buyer after a rolling ${c.timelockWindowDays}-day window with no validated activity.`,
  );

  doc.moveDown(1.2);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Ce document est une représentation structurée générée par SettlX à partir des conditions enregistrées sur la plateforme. Il ne constitue pas en lui-même un contrat juridiquement contraignant tant qu'il n'est pas contresigné par les deux parties."
      : 'This document is a structured representation generated by SettlX from the terms recorded on the platform. It is not by itself legally binding until countersigned by both parties.',
  );

  renderTemplateExtras(doc, c);

  signatureBlocks(doc, c.lang, c.applicantName, c.beneficiaryName);
}

// ---------------------------------------------------------------------------
// 2. Letter of credit — same content model as the on-screen LC in DealDetail.
// ---------------------------------------------------------------------------
function renderLetterOfCredit(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  letterhead(doc, fr ? 'CRÉDIT DOCUMENTAIRE IRRÉVOCABLE' : 'IRREVOCABLE DOCUMENTARY CREDIT');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Nous émettons par la présente ce crédit documentaire irrévocable n° ${c.reference}, daté du ${fmtDate(c.createdAt, c.lang)}, soumis aux conditions structurées enregistrées sur la plateforme SettlX.`
      : `We hereby issue this irrevocable documentary credit No. ${c.reference}, dated ${fmtDate(c.createdAt, c.lang)}, subject to the structured terms recorded on the SettlX platform.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? "Donneur d'ordre (Acheteur)" : 'Applicant (Buyer)', partyLine(c.applicantName, c.buyerCountry, c.lang)],
    [fr ? 'Bénéficiaire (Vendeur)' : 'Beneficiary (Seller)', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)]);

  labelValue(doc,
    fr ? 'Montant et devise' : 'Amount and currency',
    fr
      ? `Ce crédit est disponible pour un montant de ${c.totalAmount} ${c.fundingCurrency}, réglé au bénéficiaire en ${c.payoutCurrency}.`
      : `This credit is available for an amount of ${c.totalAmount} ${c.fundingCurrency}, to be settled to the beneficiary in ${c.payoutCurrency}.`);

  if (c.assetDescription) {
    labelValue(doc, fr ? 'Marchandise couverte' : 'Goods covered', c.assetDescription);
  }

  doc.font('Times-Bold').fontSize(10).fillColor('#555').text((fr ? 'Tirages / jalons requis' : 'Documents required / drawings').toUpperCase());
  doc.moveDown(0.3);
  c.milestones.forEach((m, i) => {
    doc.font('Times-Roman').fontSize(10).fillColor('#111')
      .text(`${i + 1}. ${m.title} — ${m.pct}% (${m.amount} ${c.fundingCurrency})`);
  });
  doc.moveDown(0.8);

  labelValue(doc,
    fr ? 'Expiration' : 'Expiry',
    fr
      ? `Ce crédit expire au plus tard le ${c.refundDeadline ? fmtDate(c.refundDeadline, c.lang) : 'non défini'}, date après laquelle les fonds non libérés font l\'objet d\'un remboursement automatique.`
      : `This credit expires no later than ${c.refundDeadline ? fmtDate(c.refundDeadline, c.lang) : 'not set'}, after which undistributed funds are automatically refunded.`);

  doc.moveDown(0.6);
  governingLawClause(doc, c);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Ce document est une représentation structurée générée par SettlX et ne constitue pas en soi un engagement bancaire sauf contresignature de l'institution émettrice."
      : 'This document is a structured representation generated by SettlX and does not by itself constitute a bank undertaking unless countersigned by the issuing institution.',
  );

  renderTemplateExtras(doc, c);

  signatureBlocks(doc, c.lang, c.applicantName, c.beneficiaryName);
}

// ---------------------------------------------------------------------------
// 3. Escrow deposit certificate — proof the funds landed in the multisig escrow.
// ---------------------------------------------------------------------------
function renderDepositCertificate(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  letterhead(doc, fr ? "ATTESTATION DE DÉPÔT EN ENTIERCEMENT" : 'ESCROW DEPOSIT CERTIFICATE');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `SettlX certifie que les fonds relatifs à la transaction n° ${c.reference} ont été déposés sur le compte d'entiercement dédié, gouverné par un mécanisme natif de signature à seuil 2 sur 3 (acheteur, vendeur, SettlX), le maître de compte étant désactivé.`
      : `SettlX certifies that the funds relating to transaction No. ${c.reference} have been deposited into the dedicated escrow account, governed by a native 2-of-3 threshold-signature mechanism (buyer, seller, SettlX), with the master key disabled.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Acheteur' : 'Buyer', partyLine(c.applicantName, c.buyerCountry, c.lang)],
    [fr ? 'Vendeur' : 'Seller', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)]);
  twoCol(doc,
    [fr ? 'Montant déposé' : 'Amount deposited', `${c.fundedAmount ?? c.totalAmount} ${c.payoutCurrency}`],
    [fr ? "Compte d'entiercement (Soroban)" : 'Escrow account (Soroban)', c.escrowContractId ?? '—']);

  if (c.fundTxHash) {
    labelValue(doc, fr ? 'Référence de transaction on-chain' : 'On-chain transaction reference', c.fundTxHash);
    doc.font('Times-Roman').fontSize(9).fillColor('#8a6d1f')
      .text(`https://stellar.expert/explorer/testnet/tx/${c.fundTxHash}`);
    doc.moveDown(0.6);
  }

  labelValue(doc,
    fr ? 'Gouvernance de la libération' : 'Release governance',
    fr
      ? "La libération de chaque jalon requiert deux approbations parmi trois : l’acheteur, le vendeur et SettlX. L’acheteur et le vendeur peuvent donc libérer entre eux, et SettlX seule ne peut jamais mouvementer les fonds. Banque Delubac intervient comme dépositaire des fonds fiat et n’approuve pas les libérations."
      : "Release of each milestone requires two approvals out of three: the buyer, the seller and SettlX. Buyer and seller can therefore release between themselves, and SettlX alone can never move the funds. Banque Delubac acts as custodian for fiat funds and does not approve releases.");

  labelValue(doc,
    fr ? 'Remboursement automatique' : 'Automatic refund',
    fr
      ? `À défaut de libération, un remboursement automatique à l'acheteur est disponible après une fenêtre glissante de ${c.timelockWindowDays} jours sans activité validée.`
      : `Absent a release, an automatic refund to the buyer becomes available after a rolling ${c.timelockWindowDays}-day window with no validated activity.`);

  doc.moveDown(1);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Cette attestation reflète l'état de l'entiercement au moment de sa génération. Le solde et les signataires peuvent être vérifiés indépendamment sur le registre Stellar public."
      : 'This certificate reflects the escrow state at the time of generation. The balance and signers can be independently verified on the public Stellar ledger.',
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  doc.font('Times-Bold').fontSize(10).fillColor('#111').text('SettlX', PAGE_MARGIN, doc.y);
  doc.font('Times-Roman').fontSize(9).fillColor('#777').text(fr ? 'Émis automatiquement' : 'Issued automatically');
}

// --- shared helpers for seller-issued, shipment-scoped documents ---

/** "3 Livraison" style ref suffix + the value/pct this document covers. */
function scopeLine(c: DocContext, fr: boolean): { label: string; amount: string; pctNote: string } {
  if (c.milestoneScope) {
    const m = c.milestoneScope;
    return {
      label: `${c.reference}-${m.seq}`,
      amount: `${m.amount} ${c.fundingCurrency}`,
      pctNote: fr
        ? `Jalon ${m.seq} — ${m.title} (${m.pct}% du contrat)`
        : `Milestone ${m.seq} — ${m.title} (${m.pct}% of the contract)`,
    };
  }
  return {
    label: c.reference,
    amount: `${c.totalAmount} ${c.fundingCurrency}`,
    pctNote: fr ? 'Totalité de la transaction' : 'Full deal',
  };
}

function originDestinationLine(doc: PDFKit.PDFDocument, c: DocContext, fr: boolean) {
  twoCol(doc,
    [fr ? 'Pays d\'origine' : 'Country of origin', c.sellerCountry ? countryName(c.sellerCountry, c.lang) : '—'],
    [fr ? 'Pays de destination' : 'Country of destination', c.buyerCountry ? countryName(c.buyerCountry, c.lang) : '—']);
}

// ---------------------------------------------------------------------------
// 4. Proforma invoice — pre-shipment, indicative, seller-issued.
// ---------------------------------------------------------------------------
function renderProformaInvoice(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const scope = scopeLine(c, fr);
  letterhead(doc, fr ? 'FACTURE PROFORMA' : 'PROFORMA INVOICE');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Facture proforma n° ${scope.label}, émise le ${fmtDate(c.createdAt, c.lang)} par le vendeur pour la transaction ${c.reference}.`
      : `Proforma invoice No. ${scope.label}, issued on ${fmtDate(c.createdAt, c.lang)} by the seller for deal ${c.reference}.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Vendeur (exportateur)' : 'Seller (exporter)', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)],
    [fr ? 'Acheteur (importateur)' : 'Buyer (importer)', partyLine(c.applicantName, c.buyerCountry, c.lang)]);
  originDestinationLine(doc, c, fr);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');
  if (c.hsCode) labelValue(doc, fr ? 'Code SH (classification douanière)' : 'HS code (tariff classification)', c.hsCode);

  twoCol(doc,
    [fr ? 'Portée de ce document' : 'Scope of this document', scope.pctNote],
    [fr ? 'Montant indicatif' : 'Indicative amount', scope.amount]);

  if (c.incoterm) {
    const label = INCOTERM_LABEL[c.incoterm]?.[c.lang] ?? c.incoterm;
    labelValue(doc, fr ? 'Conditions de livraison' : 'Delivery terms', `${c.incoterm} — ${label} (Incoterms® 2020)`);
  }
  if (c.destinationPort) labelValue(doc, fr ? 'Port de destination' : 'Destination port', c.destinationPort);

  if (!c.milestoneScope && c.milestones.length > 0) {
    doc.moveDown(0.3);
    doc.font('Times-Bold').fontSize(10).fillColor('#555').text((fr ? 'Échéancier indicatif' : 'Indicative schedule').toUpperCase());
    doc.moveDown(0.3);
    c.milestones.forEach((m) => {
      doc.font('Times-Roman').fontSize(10).fillColor('#111')
        .text(`${m.seq}. ${m.title} — ${m.pct}% (${m.amount} ${c.fundingCurrency})`);
    });
  }

  doc.moveDown(1);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Cette facture proforma est indicative et ne constitue ni une facture définitive ni une demande de paiement. Les conditions définitives figurent dans le contrat d'achat et, le cas échéant, la lettre de crédit."
      : 'This proforma invoice is indicative and constitutes neither a final invoice nor a demand for payment. Final terms are set out in the purchase contract and, where applicable, the letter of credit.',
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  sellerSignature(doc, c.lang, c.beneficiaryName);
}

// ---------------------------------------------------------------------------
// 5. Commercial invoice ("certificat de vente") — the customs valuation
// document: shows the actual price paid, used to assess duties and taxes.
// ---------------------------------------------------------------------------
function renderCommercialInvoice(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const scope = scopeLine(c, fr);
  letterhead(doc, fr ? 'FACTURE COMMERCIALE — CERTIFICAT DE VENTE' : 'COMMERCIAL INVOICE — CERTIFICATE OF SALE');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Facture commerciale n° ${scope.label}, émise le ${fmtDate(c.createdAt, c.lang)} par le vendeur pour la transaction ${c.reference}. Ce document atteste le prix effectivement payé, à des fins douanières et fiscales.`
      : `Commercial invoice No. ${scope.label}, issued on ${fmtDate(c.createdAt, c.lang)} by the seller for deal ${c.reference}. This document certifies the actual price paid, for customs and tax purposes.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Vendeur (exportateur)' : 'Seller (exporter)', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)],
    [fr ? 'Acheteur (importateur)' : 'Buyer (importer)', partyLine(c.applicantName, c.buyerCountry, c.lang)]);
  originDestinationLine(doc, c, fr);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');
  if (c.hsCode) labelValue(doc, fr ? 'Code SH (classification douanière)' : 'HS code (tariff classification)', c.hsCode);
  if (c.logisticsDetails) labelValue(doc, fr ? 'Détail (colis, poids)' : 'Detail (packages, weight)', c.logisticsDetails);

  twoCol(doc,
    [fr ? 'Portée de cette facture' : 'Scope of this invoice', scope.pctNote],
    [fr ? 'Valeur facturée' : 'Invoiced value', scope.amount]);

  if (c.incoterm) {
    const label = INCOTERM_LABEL[c.incoterm]?.[c.lang] ?? c.incoterm;
    labelValue(doc, fr ? 'Conditions de livraison' : 'Delivery terms', `${c.incoterm} — ${label} (Incoterms® 2020)`);
  }

  doc.moveDown(0.6);
  doc.font('Times-Bold').fontSize(10).fillColor('#111').text(fr ? 'Déclaration' : 'Declaration');
  doc.moveDown(0.3);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? "Le vendeur certifie que la présente facture indique le prix réel de la marchandise décrite, qu'aucune autre facture n'a été ou ne sera émise pour cette vente, et que le montant indiqué correspond au prix effectivement payé ou à payer pour cette marchandise."
      : 'The seller certifies that this invoice shows the actual price of the goods described, that no other invoice has been or will be issued for this sale, and that the amount stated is the price actually paid or payable for these goods.',
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  sellerSignature(doc, c.lang, c.beneficiaryName);
}

// ---------------------------------------------------------------------------
// 6. Delivery note ("bon de livraison") — the seller's dispatch declaration;
// this is the document the field controller cross-checks against the
// physical container contents.
// ---------------------------------------------------------------------------
function renderDeliveryNote(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const scope = scopeLine(c, fr);
  letterhead(doc, fr ? 'BON DE LIVRAISON' : 'DELIVERY NOTE');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Bon de livraison n° ${scope.label}, émis le ${fmtDate(c.createdAt, c.lang)} par le vendeur pour la transaction ${c.reference}.`
      : `Delivery note No. ${scope.label}, issued on ${fmtDate(c.createdAt, c.lang)} by the seller for deal ${c.reference}.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Vendeur (expéditeur)' : 'Seller (shipper)', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)],
    [fr ? 'Acheteur (destinataire)' : 'Buyer (consignee)', partyLine(c.applicantName, c.buyerCountry, c.lang)]);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');
  labelValue(doc, fr ? 'Jalon concerné' : 'Milestone covered', scope.pctNote);
  if (c.destinationPort) labelValue(doc, fr ? 'Port de destination' : 'Destination port', c.destinationPort);
  if (c.logisticsDetails) labelValue(doc, fr ? 'Détail de l\'expédition (colis, poids)' : 'Shipment detail (packages, weight)', c.logisticsDetails);

  doc.moveDown(0.6);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Le vendeur certifie que la marchandise décrite ci-dessus, relative au jalon susmentionné de la transaction ${c.reference}, a été expédiée / livrée conformément aux conditions convenues. Ce document sert de référence au contrôle physique effectué avant déblocage des fonds.`
      : `The seller certifies that the goods described above, relating to the above milestone of deal ${c.reference}, have been dispatched / delivered in accordance with the agreed terms. This document serves as the reference for the physical control performed prior to fund release.`,
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  signatureBlocks(
    doc, c.lang,
    c.beneficiaryName,
    fr ? '(à faire signer à la réception)' : '(to be signed upon receipt)',
    [
      fr ? 'Expédié par (Vendeur)' : 'Dispatched by (Seller)',
      fr ? 'Réceptionné par (Acheteur / représentant / inspecteur)' : 'Received by (Buyer / representative / inspector)',
    ],
  );
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Colonne de gauche : expédié par le vendeur. Colonne de droite : à faire signer par l'acheteur, son représentant ou l'inspecteur assigné, en confirmation de la réception en bon état."
      : 'Left column: dispatched by the seller. Right column: to be signed by the buyer, their representative, or the assigned inspector, confirming receipt in good order.',
  );
}

// ---------------------------------------------------------------------------
// 7. Packing list ("informations logistiques") — shipment logistics detail.
// ---------------------------------------------------------------------------
function renderPackingList(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const scope = scopeLine(c, fr);
  letterhead(doc, fr ? 'LISTE DE COLISAGE — INFORMATIONS LOGISTIQUES' : 'PACKING LIST — LOGISTICS INFORMATION');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Liste de colisage n° ${scope.label}, émise le ${fmtDate(c.createdAt, c.lang)} par le vendeur pour la transaction ${c.reference}.`
      : `Packing list No. ${scope.label}, issued on ${fmtDate(c.createdAt, c.lang)} by the seller for deal ${c.reference}.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Vendeur (expéditeur)' : 'Seller (shipper)', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)],
    [fr ? 'Acheteur (destinataire)' : 'Buyer (consignee)', partyLine(c.applicantName, c.buyerCountry, c.lang)]);
  if (c.destinationPort) labelValue(doc, fr ? 'Port de destination' : 'Destination port', c.destinationPort);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');
  labelValue(doc, fr ? 'Jalon concerné' : 'Milestone covered', scope.pctNote);

  doc.moveDown(0.3);
  doc.font('Times-Bold').fontSize(10).fillColor('#555').text((fr ? 'Détail logistique' : 'Logistics detail').toUpperCase());
  doc.moveDown(0.3);
  doc.font('Times-Roman').fontSize(10).fillColor('#111').text(
    c.logisticsDetails
      ? c.logisticsDetails
      : (fr ? 'Non renseigné — à compléter par le vendeur (nombre de colis, poids brut/net, conteneur, navire…).'
             : 'Not specified — to be completed by the seller (package count, gross/net weight, container, vessel…).'),
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  sellerSignature(doc, c.lang, c.beneficiaryName);
}

function sellerSignature(doc: PDFKit.PDFDocument, lang: Lang, sellerName: string) {
  const fr = lang === 'fr';
  const colW = (doc.page.width - PAGE_MARGIN * 2) / 2 - 20;
  const y = doc.y;
  doc.strokeColor('#999').lineWidth(0.5).moveTo(PAGE_MARGIN, y).lineTo(PAGE_MARGIN + colW, y).stroke();
  doc.font('Times-Roman').fontSize(9).fillColor('#555').text(fr ? 'Émis par le vendeur' : 'Issued by the seller', PAGE_MARGIN, y + 4, { width: colW });
  doc.font('Times-Bold').fontSize(10).fillColor('#111').text(sellerName, PAGE_MARGIN, doc.y, { width: colW });
  doc.font('Times-Roman').fontSize(9).fillColor('#777').text(`${fr ? 'Date' : 'Date'}: _______________`, PAGE_MARGIN, doc.y + 6, { width: colW });
}

// ---------------------------------------------------------------------------
// 8. Certificate of origin — customs declaration of where the goods
// originate, for preferential-tariff or standard customs clearance.
// ---------------------------------------------------------------------------
function renderCertificateOfOrigin(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const scope = scopeLine(c, fr);
  const origin = c.originCountry ?? c.sellerCountry;
  letterhead(doc, fr ? "CERTIFICAT D'ORIGINE" : 'CERTIFICATE OF ORIGIN');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Certificat d'origine n° ${scope.label}, émis le ${fmtDate(c.createdAt, c.lang)} par l'exportateur pour la transaction ${c.reference}.`
      : `Certificate of origin No. ${scope.label}, issued on ${fmtDate(c.createdAt, c.lang)} by the exporter for deal ${c.reference}.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Exportateur' : 'Exporter', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)],
    [fr ? 'Destinataire' : 'Consignee', partyLine(c.applicantName, c.buyerCountry, c.lang)]);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');
  if (c.hsCode) labelValue(doc, fr ? 'Code SH (classification douanière)' : 'HS code (tariff classification)', c.hsCode);

  twoCol(doc,
    [fr ? "Pays d'origine des marchandises" : 'Country of origin of the goods', origin ? countryName(origin, c.lang) : '—'],
    [fr ? 'Portée de ce certificat' : 'Scope of this certificate', scope.pctNote]);

  if (c.tradeAgreement) {
    labelValue(doc, fr ? 'Accord commercial invoqué' : 'Trade agreement invoked', c.tradeAgreement);
  }

  doc.moveDown(0.6);
  doc.font('Times-Bold').fontSize(10).fillColor('#111').text(fr ? 'Déclaration' : 'Declaration');
  doc.moveDown(0.3);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `L'exportateur soussigné certifie que les marchandises décrites ci-dessus sont originaires de ${origin ? countryName(origin, c.lang) : '—'}, au sens des règles d'origine applicables${c.tradeAgreement ? ` dans le cadre de ${c.tradeAgreement}` : ''}.`
      : `The undersigned exporter certifies that the goods described above originate from ${origin ? countryName(origin, c.lang) : '—'}, within the meaning of the applicable rules of origin${c.tradeAgreement ? ` under ${c.tradeAgreement}` : ''}.`,
  );

  doc.moveDown(0.6);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Ce certificat est une déclaration structurée de l'exportateur. Selon la juridiction de destination, une certification par une chambre de commerce ou une autorité douanière peut être requise en complément."
      : "This certificate is a structured declaration by the exporter. Depending on the destination jurisdiction, certification by a chamber of commerce or customs authority may additionally be required.",
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  sellerSignature(doc, c.lang, c.beneficiaryName);
}

// ---------------------------------------------------------------------------
// 9. Insurance certificate — formats the seller's OWN declared policy detail.
// SettlX never certifies that coverage exists; it only renders what the
// seller states about their real, independently-placed insurance.
// ---------------------------------------------------------------------------
function renderInsuranceCertificate(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  const scope = scopeLine(c, fr);
  letterhead(doc, fr ? "CERTIFICAT D'ASSURANCE" : 'INSURANCE CERTIFICATE');

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Certificat n° ${scope.label}, émis le ${fmtDate(c.createdAt, c.lang)} par le vendeur, résumant la couverture d'assurance qu'il déclare avoir souscrite pour la transaction ${c.reference}.`
      : `Certificate No. ${scope.label}, issued on ${fmtDate(c.createdAt, c.lang)} by the seller, summarizing the insurance coverage it declares to have placed for deal ${c.reference}.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Assuré / Vendeur' : 'Insured / Seller', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)],
    [fr ? 'Bénéficiaire / Acheteur' : 'Beneficiary / Buyer', partyLine(c.applicantName, c.buyerCountry, c.lang)]);

  twoCol(doc,
    [fr ? 'Assureur' : 'Insurer', c.insurer ?? '—'],
    [fr ? 'N° de police / certificat' : 'Policy / certificate number', c.policyNumber ?? '—']);

  labelValue(doc, fr ? 'Marchandise / description' : 'Goods / description', c.assetDescription ?? '—');

  const suggestedInsured = c.insuredValue ?? insuredSuggestion(scope.amount.split(' ')[0], c.fundingCurrency);
  twoCol(doc,
    [fr ? 'Montant assuré' : 'Insured value', `${suggestedInsured} ${c.fundingCurrency}`],
    [fr ? 'Type de couverture' : 'Coverage type', c.coverageType || (fr ? 'Non précisé' : 'Not specified')]);

  if (!c.insuredValue) {
    doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
      fr
        ? "Montant assuré suggéré : 110% de la valeur facturée (convention CIF/CIP usuelle, cf. RUU 600 art. 28). À confirmer par le vendeur au regard de sa police réelle."
        : 'Suggested insured value: 110% of the invoiced value (standard CIF/CIP convention, cf. UCP 600 Art. 28). To be confirmed by the seller against the actual policy.',
    );
    doc.moveDown(0.4);
  }

  doc.moveDown(0.4);
  doc.font('Times-Bold').fontSize(10).fillColor('#111').text(fr ? 'Portée' : 'Scope');
  doc.moveDown(0.2);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(scope.pctNote);

  doc.moveDown(0.6);
  doc.font('Times-Roman').fontSize(9).fillColor('#a8710f').text(
    fr
      ? "Ce document résume une couverture déclarée par le vendeur ; SettlX ne vérifie pas et ne garantit pas l'existence ou la validité de cette police. Il ne constitue pas en lui-même une police d'assurance. Le certificat original délivré par l'assureur fait seul foi."
      : 'This document summarizes coverage as declared by the seller; SettlX does not verify or guarantee the existence or validity of this policy. It does not itself constitute an insurance policy. The original certificate issued by the insurer remains the governing document.',
  );

  renderTemplateExtras(doc, c);

  doc.moveDown(2);
  sellerSignature(doc, c.lang, c.beneficiaryName);
}

// ---------------------------------------------------------------------------
// 10. Contract amendment — bilateral change to an already-accepted deal.
// ---------------------------------------------------------------------------
function renderContractAmendment(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  letterhead(doc, fr ? `AVENANT N° ${c.amendmentSeq ?? ''} AU CONTRAT` : `AMENDMENT No. ${c.amendmentSeq ?? ''} TO AGREEMENT`);

  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Avenant n° ${c.amendmentSeq ?? '—'} à la transaction ${c.reference}, convenu le ${c.amendmentDate ? fmtDate(c.amendmentDate, c.lang) : fmtDate(c.createdAt, c.lang)} entre les parties désignées ci-après.`
      : `Amendment No. ${c.amendmentSeq ?? '—'} to deal ${c.reference}, agreed on ${c.amendmentDate ? fmtDate(c.amendmentDate, c.lang) : fmtDate(c.createdAt, c.lang)} between the parties named below.`,
  );
  doc.moveDown(1);

  twoCol(doc,
    [fr ? 'Acheteur' : 'Buyer', partyLine(c.applicantName, c.buyerCountry, c.lang)],
    [fr ? 'Vendeur' : 'Seller', partyLine(c.beneficiaryName, c.sellerCountry, c.lang)]);

  doc.moveDown(0.4);
  doc.font('Times-Bold').fontSize(12).fillColor('#111').text(fr ? 'Objet de l\'avenant' : 'Subject of the amendment');
  doc.moveDown(0.3);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(c.amendmentDescription ?? '—');

  doc.moveDown(0.8);
  doc.font('Times-Roman').fontSize(10).fillColor('#333').text(
    fr
      ? `Le présent avenant fait partie intégrante du contrat initial relatif à la transaction ${c.reference} et prévaut sur toute clause contraire de ce dernier, dans la seule mesure du changement décrit ci-dessus. Toutes les autres conditions du contrat initial demeurent inchangées et pleinement applicables.`
      : `This amendment forms an integral part of the original agreement relating to deal ${c.reference} and prevails over any conflicting term therein, solely to the extent of the change described above. All other terms of the original agreement remain unchanged and in full force and effect.`,
  );
  doc.moveDown(1);

  governingLawClause(doc, c);

  doc.moveDown(0.6);
  doc.font('Times-Roman').fontSize(8).fillColor('#999').text(
    fr
      ? "Ce document est une représentation structurée générée par SettlX. Il ne constitue un avenant juridiquement opposable qu'une fois signé par les deux parties."
      : 'This document is a structured representation generated by SettlX. It only constitutes a legally binding amendment once signed by both parties.',
  );

  renderTemplateExtras(doc, c);

  signatureBlocks(doc, c.lang, c.applicantName, c.beneficiaryName);
}

const RENDERERS: Record<DocType, (doc: PDFKit.PDFDocument, c: DocContext) => void> = {
  PURCHASE_CONTRACT: renderPurchaseContract,
  LETTER_OF_CREDIT: renderLetterOfCredit,
  DEPOSIT_CERTIFICATE: renderDepositCertificate,
  PROFORMA_INVOICE: renderProformaInvoice,
  COMMERCIAL_INVOICE: renderCommercialInvoice,
  DELIVERY_NOTE: renderDeliveryNote,
  PACKING_LIST: renderPackingList,
  CERTIFICATE_OF_ORIGIN: renderCertificateOfOrigin,
  INSURANCE_CERTIFICATE: renderInsuranceCertificate,
  CONTRACT_AMENDMENT: renderContractAmendment,
};

const FOOTER_NOTE: Record<Lang, string> = {
  en: 'SettlX — non-custodial escrow settling on Stellar. This is a system-generated document; its content hash is anchored in the deal\'s audit trail.',
  fr: "SettlX — escrow non-custodial réglé sur Stellar. Document généré automatiquement ; son empreinte est ancrée dans la piste d'audit de la transaction.",
};

/** Country/docType-specific fields and mentions, maintained by SettlX operators
 * (see document_templates table) — rendered identically across every document
 * type so a new jurisdiction's requirements never need a code change. */
function renderTemplateExtras(doc: PDFKit.PDFDocument, c: DocContext) {
  const fr = c.lang === 'fr';
  if (c.templateExtraFields && c.templateExtraFields.length > 0) {
    doc.moveDown(0.8);
    doc.font('Times-Bold').fontSize(10).fillColor('#555').text((fr ? 'Mentions complémentaires' : 'Additional fields').toUpperCase());
    doc.moveDown(0.2);
    for (const f of c.templateExtraFields) {
      doc.font('Times-Bold').fontSize(9).fillColor('#555').text(`${f.label}: `, { continued: true });
      doc.font('Times-Roman').fontSize(9).fillColor('#111').text(f.value);
    }
  }
  if (c.templateExtraClause) {
    doc.moveDown(0.6);
    doc.font('Times-Bold').fontSize(10).fillColor('#111').text(fr ? 'Mentions spécifiques au pays' : 'Country-specific mentions');
    doc.moveDown(0.2);
    doc.font('Times-Roman').fontSize(9).fillColor('#333').text(c.templateExtraClause);
  }
}

// Milestone-scoped doc types, duplicated from server.ts's MILESTONE_SCOPED
// (kept as a plain literal here to avoid a server->documents import cycle).
const PREVIEW_MILESTONE_SCOPED: Partial<Record<DocType, 'required' | 'optional'>> = {
  DELIVERY_NOTE: 'required', PACKING_LIST: 'required', COMMERCIAL_INVOICE: 'optional', CERTIFICATE_OF_ORIGIN: 'optional',
};

/**
 * Builds a fully-populated, clearly-labelled placeholder DocContext so a
 * SettlX operator can see what a template's extra clause/fields will look
 * like rendered into an actual document, without needing a real deal to
 * exist. Every value is a made-up sample — never persisted, never audited.
 */
export function buildPreviewContext(docType: DocType, lang: Lang, countryCode?: string | null): DocContext {
  const fr = lang === 'fr';
  const today = new Date();
  const inFuture = (days: number) => new Date(today.getTime() + days * 86400_000);
  const sellerCountry = countryCode ?? undefined;
  const buyerCountry = sellerCountry === 'FR' ? 'DE' : 'FR';

  const milestones: MilestoneLine[] = [
    { seq: 1, title: fr ? 'Acompte à la commande' : 'Deposit on order', pct: 30, amount: '37500.00' },
    { seq: 2, title: fr ? 'Expédition' : 'Shipment', pct: 40, amount: '50000.00' },
    { seq: 3, title: fr ? 'Réception conforme' : 'Confirmed receipt', pct: 30, amount: '37500.00' },
  ];

  const ctx: DocContext = {
    lang,
    reference: 'SAMPLE-0001',
    createdAt: today,
    applicantName: fr ? 'Acheteur Exemple SARL' : 'Sample Buyer Ltd.',
    beneficiaryName: fr ? 'Vendeur Exemple SA' : 'Sample Seller Inc.',
    assetDescription: fr ? '[Description de la marchandise — exemple]' : '[Sample goods description]',
    productType: 'OTHER',
    destinationPort: 'FRLEH',
    totalAmount: '125000.00',
    fundingCurrency: 'USDC',
    payoutCurrency: 'EURC',
    feeAmount: '625.00',
    milestones,
    refundDeadline: inFuture(45),
    timelockWindowDays: 14,
    escrowContractId: 'C' + 'SAMPLE'.repeat(9).slice(0, 55),
    fundTxHash: 'sample0tx0hash0' + '0'.repeat(49),
    fundedAmount: '125000.00',
    buyerCountry,
    sellerCountry,
    governingLawCountry: sellerCountry,
    incoterm: 'CIF',
    hsCode: '8471.30',
    logisticsDetails: fr ? '[Détails logistiques — exemple : 4 palettes, 1200 kg, conteneur 20\']' : '[Sample logistics details: 4 pallets, 1200 kg, 20\' container]',
    originCountry: sellerCountry,
    tradeAgreement: fr ? '[Accord commercial invoqué — exemple]' : '[Sample trade agreement invoked]',
    insurer: fr ? '[Assureur — exemple]' : '[Sample insurer]',
    policyNumber: 'POL-SAMPLE-0001',
    insuredValue: '137500.00',
    coverageType: 'All Risks (Institute Cargo Clauses A)',
    amendmentSeq: 1,
    amendmentDescription: fr ? '[Description de l\'avenant — exemple]' : '[Sample amendment description]',
    amendmentDate: today,
    amendmentProposedBy: 'BUYER',
  };

  const scoping = PREVIEW_MILESTONE_SCOPED[docType];
  if (scoping) {
    ctx.milestoneScope = { seq: 2, title: milestones[1].title, pct: milestones[1].pct, amount: milestones[1].amount };
  }

  return ctx;
}

export async function generateDocumentPdf(docType: DocType, ctx: DocContext): Promise<{ buffer: Buffer; sha256: string }> {
  const buffer = await renderToBuffer((doc) => {
    RENDERERS[docType](doc, ctx);
    footer(doc, ctx.lang, FOOTER_NOTE[ctx.lang]);
  });
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { buffer, sha256 };
}
