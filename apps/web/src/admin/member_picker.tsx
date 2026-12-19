import { SearchIcon } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { TreeMember, MemberTree } from './member_tree';
import { pathOf } from './member_tree';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button_group';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldDescription, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input_group';
import { ItemGroup } from '@/components/ui/item';

/** At most this many matches are drawn; refine the search to see others. */
export const PICKER_LIMIT = 100;

/**
 * Multi-select of members for one dimension: a search `InputGroup`, a capped list of matches as
 * `Checkbox` fields, and "select all matching". A non-leaf member stands for all of its leaves.
 */
export function MemberPicker({
  label,
  tree,
  selected,
  onChange,
}: {
  label: string;
  tree: MemberTree;
  selected: readonly string[];
  onChange: (selected: string[]) => void;
}) {
  const id = useId();
  const [search, setSearch] = useState('');
  const members = useMemo(
    () => [...tree.byId.values()].sort((a, b) => Number(a.id) - Number(b.id)),
    [tree],
  );
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle === ''
      ? members
      : members.filter(
          (member) =>
            member.name.toLowerCase().includes(needle) ||
            member.code.toLowerCase().includes(needle),
        );
  }, [members, search]);
  const shown = matches.slice(0, PICKER_LIMIT);
  const chosen = useMemo(() => new Set(selected), [selected]);

  function toggle(member: TreeMember): void {
    onChange(
      chosen.has(member.id) ? selected.filter((id) => id !== member.id) : [...selected, member.id],
    );
  }

  return (
    <FieldSet className="gap-3">
      <FieldLegend variant="label" className="mb-0">
        {label}
      </FieldLegend>
      <div className="flex flex-wrap items-center gap-2">
        <Field className="w-auto min-w-0 flex-1">
          <FieldLabel htmlFor={`${id}-search`} className="sr-only">
            Search {label}
          </FieldLabel>
          <InputGroup className="max-w-sm">
            <InputGroupAddon>
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              id={`${id}-search`}
              type="search"
              placeholder="Search members"
              autoComplete="off"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </InputGroup>
        </Field>
        <ButtonGroup>
          <Button
            variant="outline"
            size="sm"
            type="button"
            aria-label={`Select all matching (${matches.length}) in ${label}`}
            onClick={() =>
              onChange([...new Set([...selected, ...matches.map((member) => member.id)])])
            }
            disabled={matches.length === 0}
          >
            Select all matching ({matches.length.toLocaleString()})
          </Button>
          <Button
            variant="outline"
            size="sm"
            type="button"
            aria-label={`Clear ${label}`}
            onClick={() => onChange([])}
            disabled={selected.length === 0}
          >
            Clear
          </Button>
        </ButtonGroup>
        <span role="status" className="text-xs whitespace-nowrap text-muted-foreground">
          {selected.length.toLocaleString()} selected<span className="sr-only"> in {label}</span>
        </span>
      </div>
      <ItemGroup
        aria-label={`${label} members`}
        className="max-h-56 overflow-y-auto rounded-md border px-3 py-1"
      >
        {shown.map((member) => (
          <Field
            key={member.id}
            role="listitem"
            orientation="horizontal"
            className="h-8 items-center"
          >
            <Checkbox
              id={`${id}-member-${member.id}`}
              checked={chosen.has(member.id)}
              onCheckedChange={() => toggle(member)}
            />
            <FieldLabel htmlFor={`${id}-member-${member.id}`} className="min-w-0 font-normal">
              <span className="truncate">{pathOf(tree, member.id)}</span>
              <span className="font-mono text-xs text-muted-foreground">{member.code}</span>
            </FieldLabel>
          </Field>
        ))}
      </ItemGroup>
      {matches.length > shown.length ? (
        <FieldDescription>
          Showing the first {shown.length.toLocaleString()} of {matches.length.toLocaleString()}.
          Type in the search box to narrow it.
        </FieldDescription>
      ) : null}
    </FieldSet>
  );
}
