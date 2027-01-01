import type { CompactMembers } from '@demandpro/domain';
import { TIME_LEVEL_NAMES } from '../admin/attribute_worksheet_rules';
import { plural } from '../admin/dialog_helpers';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';

/** The number of time members at each level, Year first; levels are 1 (Year) to 4 (Week). */
export function timeLevelCounts(members: CompactMembers | undefined): number[] {
  const counts = TIME_LEVEL_NAMES.map(() => 0);
  for (const level of members?.levelIndex ?? []) {
    if (level >= 1 && level <= counts.length) {
      counts[level - 1] = (counts[level - 1] ?? 0) + 1;
    }
  }
  return counts;
}

export interface TimeLevelsCardProps {
  /** The time dimension's members; undefined while they load. */
  readonly members: CompactMembers | undefined;
}

/**
 * The read-only tree of the time dimension (tech spec D3): Year › Quarter › Month › Week, each
 * level with its number of periods, as an `ItemGroup` with ordinals (UI spec §10.4).
 */
export function TimeLevelsCard({ members }: TimeLevelsCardProps) {
  const counts = timeLevelCounts(members);
  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Levels
        </CardTitle>
        <CardDescription>
          Each period belongs to exactly one period of the level above.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ItemGroup aria-label="Time levels" className="gap-2">
          {TIME_LEVEL_NAMES.map((name, index) => (
            <Item key={name} role="listitem" variant="outline" size="sm">
              <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                {index + 1}
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle>{name}</ItemTitle>
                <ItemDescription>
                  {members === undefined
                    ? 'Counting periods…'
                    : plural(counts[index] ?? 0, 'period')}
                </ItemDescription>
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
    </Card>
  );
}
