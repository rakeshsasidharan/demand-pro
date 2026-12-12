import { Diamond } from 'lucide-react';
import { Fragment, useEffect } from 'react';
import { Link } from 'react-router';
import { CONTACT_EMAIL, LEGAL_DOCUMENTS, type LegalKind } from '../legal/legal_content';
import type { Block, Inline } from '../legal/markdown';
import { Separator } from '@/components/ui/separator';

function InlineContent({ content }: { content: Inline[] }) {
  return (
    <>
      {content.map((part, index) => {
        switch (part.kind) {
          case 'strong':
            return <strong key={index}>{part.text}</strong>;
          case 'code':
            return (
              <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">
                {part.text}
              </code>
            );
          case 'link':
            return part.href.startsWith('/') ? (
              <Link key={index} to={part.href}>
                {part.text}
              </Link>
            ) : (
              <a key={index} href={part.href}>
                {part.text}
              </a>
            );
          case 'text':
            return <Fragment key={index}>{part.text}</Fragment>;
        }
      })}
    </>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case 'heading':
      // The page title is the single h1 above; document headings start at h2.
      return block.level === 1 ? null : block.level === 2 ? (
        <h2 id={block.id} className="mt-8 mb-2 scroll-mt-4 text-xl font-semibold tracking-tight">
          {block.text}
        </h2>
      ) : (
        <h3 id={block.id} className="mt-6 mb-2 scroll-mt-4 text-base font-semibold">
          {block.text}
        </h3>
      );
    case 'paragraph':
      return (
        <p className="my-3 leading-7">
          <InlineContent content={block.content} />
        </p>
      );
    case 'list':
      return (
        <ul className="my-3 list-disc space-y-1 pl-6 leading-7">
          {block.items.map((item, index) => (
            <li key={index}>
              <InlineContent content={item} />
            </li>
          ))}
        </ul>
      );
  }
}

/**
 * `/terms` and `/privacy`: public reading pages outside the app shell and the health and session
 * gates, so they work signed out and while the database is asleep (UI spec 3.5).
 */
export function LegalPage({ kind }: { kind: LegalKind }) {
  const document_ = LEGAL_DOCUMENTS[kind];
  const other = kind === 'terms' ? LEGAL_DOCUMENTS.privacy : LEGAL_DOCUMENTS.terms;
  useEffect(() => {
    const previous = window.document.title;
    window.document.title = `${document_.title} · DemandPro`;
    return () => {
      window.document.title = previous;
    };
  }, [document_.title]);
  return (
    <div className="min-h-svh bg-background text-foreground">
      <div className="mx-auto max-w-3xl px-4 py-6">
        <header className="mb-8">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-lg font-semibold no-underline"
            aria-label="DemandPro home"
          >
            <Diamond aria-hidden="true" className="size-5 text-primary" />
            DemandPro
          </Link>
        </header>
        <main aria-labelledby="legal-title">
          <h1 id="legal-title" className="text-3xl font-semibold tracking-tight">
            {document_.title}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Last updated: <time dateTime={document_.lastUpdated}>{document_.lastUpdated}</time>
          </p>
          {document_.sections.length >= 4 ? (
            <nav aria-label="Contents" className="my-6 rounded-lg border bg-card p-4">
              <h2 className="mb-2 text-sm font-semibold">Contents</h2>
              <ol className="list-decimal space-y-1 pl-5 text-sm">
                {document_.sections.map((section) => (
                  <li key={section.id}>
                    <a href={`#${section.id}`} className="underline underline-offset-4">
                      {section.text}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          ) : null}
          <article>
            {document_.blocks.map((block, index) => (
              <BlockView key={index} block={block} />
            ))}
          </article>
        </main>
        <Separator className="my-8" />
        <footer className="flex flex-wrap items-center justify-between gap-2 pb-8 text-sm text-muted-foreground">
          <Link to={`/${other.kind}`} className="underline underline-offset-4">
            {other.title}
          </Link>
          <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-4">
            {CONTACT_EMAIL}
          </a>
        </footer>
      </div>
    </div>
  );
}
