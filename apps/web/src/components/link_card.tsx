import { useState } from 'react';
import type * as React from 'react';
import { Link } from 'react-router';
import {
  Card,
  CardAction,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTruncated } from '@/hooks/use_truncated';

export interface LinkCardProps {
  /** Where the card leads. The title is the link; it stretches over the whole card. */
  readonly to: string;
  readonly title: string;
  /** One muted line under the title. */
  readonly description?: React.ReactNode;
  /** An icon before the title. Decorative. */
  readonly icon?: React.ReactNode;
  /** A `Badge` at the end of the header, such as a count. */
  readonly badge?: React.ReactNode;
  /** Caption text along the bottom, such as when the worksheet was last opened. */
  readonly footer?: React.ReactNode;
}

/**
 * A card that navigates (UI spec §10.4, §10.10): the worksheet list and the admin overview. The
 * title is the one link, stretched over the whole card, so the card is a single tab stop and one
 * link for assistive technology. A long title truncates and shows in full in a tooltip (only then), and the
 * description takes at most two lines. Put it
 * in an `ItemGroup`, whose list role it takes part in.
 */
export function LinkCard({ to, title, description, icon, badge, footer }: LinkCardProps) {
  const [titleRef, truncated] = useTruncated<HTMLAnchorElement>();
  const [hovering, setHovering] = useState(false);
  return (
    <Card
      role="listitem"
      className="relative min-w-0 transition-colors hover:bg-accent/50 has-focus-visible:ring-3 has-focus-visible:ring-ring/50"
    >
      <CardHeader>
        <CardTitle className="flex min-w-0 items-center gap-2">
          {icon}
          {/* The tooltip only opens when the title is cut off. */}
          <Tooltip open={hovering && truncated} onOpenChange={setHovering}>
            <TooltipTrigger asChild>
              <Link
                ref={titleRef}
                to={to}
                className="min-w-0 truncate outline-none after:absolute after:inset-0 after:rounded-xl"
              >
                {title}
              </Link>
            </TooltipTrigger>
            <TooltipContent>{title}</TooltipContent>
          </Tooltip>
        </CardTitle>
        {description === undefined ? null : (
          <CardDescription className="line-clamp-2">{description}</CardDescription>
        )}
        {badge === undefined ? null : <CardAction>{badge}</CardAction>}
      </CardHeader>
      {footer === undefined ? null : (
        <CardFooter className="text-xs text-muted-foreground">{footer}</CardFooter>
      )}
    </Card>
  );
}
