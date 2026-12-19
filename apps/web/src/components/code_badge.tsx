import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/**
 * A code or id (UI spec §10.3): `font-mono text-xs` in an `outline` `Badge`. A long code
 * truncates at `max-w-40` and shows the whole of it in a tooltip, so it never widens a row.
 */
export function CodeBadge({ code }: { code: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className="max-w-40 shrink font-mono text-xs">
          <span className="truncate">{code}</span>
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{code}</TooltipContent>
    </Tooltip>
  );
}
