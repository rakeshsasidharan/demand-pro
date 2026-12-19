import type * as React from 'react';
import { cn } from '@/lib/utils';

/** The page widths of UI spec §10.2. */
export type PageWidth = 'default' | 'narrow' | 'wide' | 'full';

const WIDTHS: Readonly<Record<PageWidth, string>> = {
  default: 'max-w-5xl',
  narrow: 'max-w-3xl',
  wide: 'max-w-7xl',
  full: '',
};

export interface PageContainerProps extends React.ComponentProps<'div'> {
  /** The page's maximum width: lists `default`, single-column forms `narrow`, editors `wide`. */
  readonly width?: PageWidth;
}

/**
 * The body of a page (UI spec §10.2): left-aligned in the shell so it lines up with the
 * breadcrumb, `px-6 py-6` padding (`px-4` below 768 px) and `gap-6` between its sections.
 */
export function PageContainer({ width = 'default', className, ...props }: PageContainerProps) {
  return (
    <div
      data-slot="page-container"
      data-width={width}
      className={cn('flex w-full flex-col gap-6 px-4 py-6 md:px-6', WIDTHS[width], className)}
      {...props}
    />
  );
}
