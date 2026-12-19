import type * as React from 'react';

export interface PageHeaderProps {
  /** The page title, rendered as the page's only `h1`. */
  readonly title: React.ReactNode;
  /** One muted line under the title. */
  readonly description?: React.ReactNode;
  /** `Badge`s shown next to the title, such as a code or a kind. */
  readonly badges?: React.ReactNode;
  /** Right-aligned actions: at most one primary and one secondary `Button`, then `RowActions`. */
  readonly actions?: React.ReactNode;
}

/**
 * The header of every page (UI spec §10.2): title, optional badges and description, and the
 * page actions on the right. The actions wrap under the title only on narrow screens.
 */
export function PageHeader({ title, description, badges, actions }: PageHeaderProps) {
  return (
    <header data-slot="page-header" className="flex flex-wrap items-start justify-between gap-4">
      {/* Basis, not content width, decides wrapping: a long title truncates before it pushes the
          actions onto their own line. */}
      <div className="flex min-w-0 flex-1 basis-xs flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{title}</h1>
          {badges}
        </div>
        {description === undefined ? null : (
          <p className="truncate text-sm text-muted-foreground">{description}</p>
        )}
      </div>
      {actions === undefined ? null : (
        <div className="flex shrink-0 items-center gap-2">{actions}</div>
      )}
    </header>
  );
}
