import { useMemo, useState } from 'react';
import type { TreeMember, MemberTree } from './member_tree';
import { pathOf } from './member_tree';
import { Button } from '@/components/ui/button';
import { FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

/** At most this many matches are drawn; refine the search to see others. */
export const PICKER_LIMIT = 100;

/**
 * Multi-select of members for one dimension: a search box, a capped list of matches with
 * checkboxes, and "select all matching". A non-leaf member stands for all of its leaves.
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
    <FieldSet className="my-2">
      <FieldLegend>{label}</FieldLegend>
      <label>
        Search {label}
        <Input value={search} onChange={(event) => setSearch(event.target.value)} />
      </label>
      <div className="row-inline">
        <Button
          variant="outline"
          type="button"
          onClick={() =>
            onChange([...new Set([...selected, ...matches.map((member) => member.id)])])
          }
          disabled={matches.length === 0}
        >
          Select all matching ({matches.length}) in {label}
        </Button>
        <Button
          variant="outline"
          type="button"
          onClick={() => onChange([])}
          disabled={selected.length === 0}
        >
          Clear {label}
        </Button>
        <span role="status">
          {selected.length} selected in {label}
        </span>
      </div>
      <ul
        aria-label={`${label} members`}
        className="my-2 max-h-56 list-none overflow-y-auto rounded-md border px-2 py-1"
      >
        {shown.map((member) => (
          <li key={member.id}>
            <label>
              <input
                type="checkbox"
                checked={chosen.has(member.id)}
                onChange={() => toggle(member)}
              />
              {pathOf(tree, member.id)}
              <span className="text-xs text-muted-foreground"> {member.code}</span>
            </label>
          </li>
        ))}
      </ul>
      {matches.length > shown.length ? (
        <p>
          Showing the first {shown.length} of {matches.length}. Type in the search box to narrow it.
        </p>
      ) : null}
    </FieldSet>
  );
}
