import privacySource from './privacy.md?raw';
import termsSource from './terms.md?raw';
import { parseMarkdown, type Block } from './markdown';

/**
 * Where access and deletion requests go. Shown in both documents and the page footer.
 * The repository owner must confirm this address before the Google consent screen links here.
 */
export const CONTACT_EMAIL = 'privacy@rpillai.dev';

export type LegalKind = 'terms' | 'privacy';

export interface LegalDocument {
  kind: LegalKind;
  title: string;
  /** ISO date from the `Last updated:` line of the Markdown. */
  lastUpdated: string;
  blocks: Block[];
  /** Level-2 headings, for the table of contents. */
  sections: Array<{ id: string; text: string }>;
}

const LAST_UPDATED = /^Last updated:\s*(\d{4}-\d{2}-\d{2})\s*$/m;

/** Builds a document from Markdown source. The bundler inlines the source, so nothing is fetched. */
export function buildLegalDocument(kind: LegalKind, source: string): LegalDocument {
  const text = source.replaceAll('{{contact}}', CONTACT_EMAIL);
  const lastUpdated = LAST_UPDATED.exec(text)?.[1];
  if (lastUpdated === undefined) {
    throw new Error(`The ${kind} document has no "Last updated: YYYY-MM-DD" line`);
  }
  const blocks = parseMarkdown(text.replace(LAST_UPDATED, ''));
  const title = blocks.find((block) => block.kind === 'heading' && block.level === 1);
  return {
    kind,
    title: title?.kind === 'heading' ? title.text : kind,
    lastUpdated,
    blocks,
    sections: blocks.flatMap((block) =>
      block.kind === 'heading' && block.level === 2 ? [{ id: block.id, text: block.text }] : [],
    ),
  };
}

export const LEGAL_DOCUMENTS: Record<LegalKind, LegalDocument> = {
  terms: buildLegalDocument('terms', termsSource),
  privacy: buildLegalDocument('privacy', privacySource),
};
