import { Keyboard } from 'lucide-react';
import { Fragment, useId } from 'react';
import { Button } from '@/components/ui/button';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { KEYBOARD_MAP, type KeyboardHelpSection } from '../worksheet/keyboard_navigation';

const LABEL = 'Keyboard shortcuts';

/**
 * The worksheet's keyboard map (tech spec §10.7), opened from the toolbar. It lists the same
 * table the grid's key handling is documented by, so the help and the keys cannot drift apart.
 */
export function KeyboardHelp({
  sections = KEYBOARD_MAP,
}: {
  sections?: readonly KeyboardHelpSection[];
}) {
  const id = useId();
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="outline" size="icon-sm" aria-label={LABEL}>
              <Keyboard aria-hidden="true" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{LABEL}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-96 gap-4" aria-labelledby={`${id}-title`}>
        <PopoverHeader>
          <PopoverTitle id={`${id}-title`}>{LABEL}</PopoverTitle>
          <PopoverDescription>
            Keys that work while the worksheet grid has focus.
          </PopoverDescription>
        </PopoverHeader>
        {sections.map((section, index) => (
          <section key={section.title} aria-labelledby={`${id}-section-${index}`}>
            <h3
              id={`${id}-section-${index}`}
              className="mb-1 text-xs font-medium text-muted-foreground"
            >
              {section.title}
            </h3>
            <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1.5 text-sm">
              {section.entries.map((entry) => (
                <Fragment key={entry.action}>
                  <dt className="flex flex-wrap items-center gap-1">
                    {entry.keys.map((combo, i) => (
                      <Fragment key={combo.join('+')}>
                        {i > 0 ? (
                          <span aria-hidden="true" className="text-muted-foreground">
                            /
                          </span>
                        ) : null}
                        <KbdGroup>
                          {combo.map((key) => (
                            <Kbd key={key}>{key}</Kbd>
                          ))}
                        </KbdGroup>
                      </Fragment>
                    ))}
                  </dt>
                  <dd>{entry.action}</dd>
                </Fragment>
              ))}
            </dl>
          </section>
        ))}
      </PopoverContent>
    </Popover>
  );
}
