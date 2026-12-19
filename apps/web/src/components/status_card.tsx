import { Diamond } from 'lucide-react';
import type * as React from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/** The product mark: the diamond of the sidebar header. Decorative. */
export function ProductMark({ className }: { className?: string }) {
  return <Diamond aria-hidden="true" className={cn('size-8 text-primary', className)} />;
}

/**
 * The legal links under a centred card (UI spec §10.10): `text-xs text-muted-foreground`. They
 * are plain links, so they work with no session, while the database is asleep (UI spec §3.5) and
 * on the error page that shows when the router itself has failed.
 */
export function LegalLinks({ agreement = false }: { agreement?: boolean }) {
  const link = 'underline underline-offset-4 hover:text-foreground';
  return (
    <p className="max-w-sm text-center text-xs text-muted-foreground">
      {agreement ? 'By signing in you agree to the ' : null}
      <a href="/terms" className={link}>
        Terms of Service
      </a>
      {agreement ? ' and the ' : ' · '}
      <a href="/privacy" className={link}>
        Privacy Policy
      </a>
      .
    </p>
  );
}

export interface CenteredPageProps {
  /** Fills the browser window, for pages outside the shell (sign-in, waking up, errors). */
  readonly fullScreen?: boolean;
  readonly children: React.ReactNode;
}

/**
 * Centres a `StatusCard` (UI spec §10.10). Full screen outside the app shell; inside it, the
 * card sits in the page body with the shell's own padding around it.
 */
export function CenteredPage({ fullScreen = false, children }: CenteredPageProps) {
  return (
    <div
      data-slot="centered-page"
      className={cn(
        'flex w-full flex-col items-center justify-center gap-4 p-4',
        fullScreen ? 'min-h-svh bg-background text-foreground' : 'py-12',
      )}
    >
      {children}
    </div>
  );
}

export interface StatusCardProps extends Omit<React.ComponentProps<typeof Card>, 'title'> {
  /** The product mark, or an icon for the state. Decorative. */
  readonly mark?: React.ReactNode;
  /** The page title: the page's only `h1`. */
  readonly title: React.ReactNode;
  /** One sentence. */
  readonly description?: React.ReactNode;
  /** The action: a `Button`, an `Alert` and a `Button`. */
  readonly children?: React.ReactNode;
}

/**
 * The card of the sign-in, not-found, error and waking-up pages (UI spec §10.10): `max-w-sm`,
 * the mark, a title, one sentence and the action, all centred.
 */
export function StatusCard({
  mark = <ProductMark />,
  title,
  description,
  children,
  className,
  ...props
}: StatusCardProps) {
  return (
    <Card className={cn('w-full max-w-sm', className)} {...props}>
      <CardHeader className="justify-items-center text-center">
        {mark}
        <CardTitle role="heading" aria-level={1} className="text-xl leading-normal">
          {title}
        </CardTitle>
        {description === undefined ? null : <CardDescription>{description}</CardDescription>}
      </CardHeader>
      {children === undefined ? null : (
        <CardContent className="flex flex-col gap-4">{children}</CardContent>
      )}
    </Card>
  );
}
