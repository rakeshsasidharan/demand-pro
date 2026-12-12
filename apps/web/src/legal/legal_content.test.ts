import { describe, expect, it } from 'vitest';
import { buildLegalDocument, CONTACT_EMAIL, LEGAL_DOCUMENTS } from './legal_content';
import { parseInline, parseMarkdown, slugify } from './markdown';

describe('markdown subset', () => {
  it('parses headings, paragraphs and lists', () => {
    const blocks = parseMarkdown(
      '# Title\n\nSome text\nover two lines.\n\n## Part one\n\n- a\n- b\n',
    );
    expect(blocks).toEqual([
      { kind: 'heading', level: 1, id: 'title', text: 'Title' },
      { kind: 'paragraph', content: [{ kind: 'text', text: 'Some text over two lines.' }] },
      { kind: 'heading', level: 2, id: 'part-one', text: 'Part one' },
      {
        kind: 'list',
        items: [[{ kind: 'text', text: 'a' }], [{ kind: 'text', text: 'b' }]],
      },
    ]);
  });

  it('parses links, bold and code inline', () => {
    expect(parseInline('see [terms](/terms), **bold** and `code`.')).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'link', text: 'terms', href: '/terms' },
      { kind: 'text', text: ', ' },
      { kind: 'strong', text: 'bold' },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'code' },
      { kind: 'text', text: '.' },
    ]);
  });

  it('makes anchor ids', () => {
    expect(slugify('Access and deletion')).toBe('access-and-deletion');
  });
});

describe('legal documents', () => {
  it('require a Last updated date', () => {
    expect(() => buildLegalDocument('terms', '# Terms\n\nText')).toThrow(/Last updated/);
  });

  it.each(['terms', 'privacy'] as const)(
    '%s has a title, a date, sections and the contact',
    (kind) => {
      const document = LEGAL_DOCUMENTS[kind];
      expect(document.lastUpdated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(document.sections.length).toBeGreaterThanOrEqual(5);
      const text = JSON.stringify(document.blocks);
      expect(text).toContain(CONTACT_EMAIL);
      expect(text).not.toContain('{{contact}}');
      expect(text).not.toContain('Last updated');
    },
  );

  it('terms cover every required topic', () => {
    const headings = LEGAL_DOCUMENTS.terms.sections.map((section) => section.text.toLowerCase());
    for (const topic of [
      'acceptable use',
      'account access',
      'no warranty',
      'limitation of liability',
      'data ownership',
      'termination',
      'changes',
      'contact',
    ]) {
      expect(headings.some((heading) => heading.includes(topic))).toBe(true);
    }
  });

  it('the privacy policy covers every item of UI spec 3.5', () => {
    const text = JSON.stringify(LEGAL_DOCUMENTS.privacy.blocks).toLowerCase();
    for (const required of [
      'google account email',
      'role',
      'strictly necessary',
      'no tracking',
      'edit history',
      'logs',
      'retention',
      'us-west-2',
      'us-east-1',
      'do not sell',
      'deletion',
    ]) {
      expect(text, required).toContain(required);
    }
  });
});
