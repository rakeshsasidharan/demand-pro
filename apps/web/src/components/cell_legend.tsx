import { AlertCircle, Lock, Shapes } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { HoldGlyph, OverrideGlyph } from './cell_glyphs';

const LABEL = 'Cell legend';

interface LegendEntry {
  readonly name: string;
  readonly meaning: string;
  readonly glyph: ReactNode;
}

/** Every glyph a cell can show (UI spec §4.4), in the order of that table. */
const ENTRIES: readonly LegendEntry[] = [
  {
    name: 'Overridden',
    meaning: 'The value was typed over the baseline. Every cell below it is overridden too.',
    glyph: <OverrideGlyph coverage="all" className="size-3" />,
  },
  {
    name: 'Partly overridden',
    meaning: 'Some of the cells that make up this total are overridden.',
    glyph: <OverrideGlyph coverage="some" className="size-3" />,
  },
  {
    name: 'Held',
    meaning: 'Excluded from spreads: a value typed above it leaves this cell as it is.',
    glyph: <HoldGlyph coverage="all" className="size-4" />,
  },
  {
    name: 'Partly held',
    meaning: 'Some of the cells that make up this total are held.',
    glyph: <HoldGlyph coverage="some" className="size-4" />,
  },
  {
    name: 'Locked',
    meaning: 'Read-only, or in a closed period. Hover the cell for the reason.',
    glyph: <Lock aria-hidden="true" className="size-4 text-muted-foreground" />,
  },
  {
    name: 'Rejected',
    meaning: 'The last save of this cell was refused; its old value shows.',
    glyph: <AlertCircle aria-hidden="true" className="size-4 text-destructive" />,
  },
];

/**
 * The legend popover in the worksheet toolbar (UI spec §4.4): every glyph a cell can show and what
 * it means. Colour is never the only signal, so each entry is a shape as well.
 */
export function CellLegend() {
  const id = useId();
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="outline" size="icon-sm" aria-label={LABEL}>
              <Shapes aria-hidden="true" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{LABEL}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-96 gap-3" aria-labelledby={`${id}-title`}>
        <PopoverHeader>
          <PopoverTitle id={`${id}-title`}>{LABEL}</PopoverTitle>
          <PopoverDescription>What the marks in a cell mean.</PopoverDescription>
        </PopoverHeader>
        <ItemGroup aria-label="Glyphs">
          {ENTRIES.map((entry) => (
            <Item key={entry.name} role="listitem" size="sm">
              <ItemMedia variant="icon">{entry.glyph}</ItemMedia>
              <ItemContent>
                <ItemTitle>{entry.name}</ItemTitle>
                <ItemDescription>{entry.meaning}</ItemDescription>
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      </PopoverContent>
    </Popover>
  );
}
