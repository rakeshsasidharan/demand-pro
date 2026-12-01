import { parseIsoDate } from './dates';
import type { TimeIssue, TimeIssueCode, TimeMember } from './types';

/**
 * Checks the structural invariants of a time dimension (tech spec §4.4):
 * each week has exactly one parent chain up to a year, siblings are
 * contiguous with no overlaps, sort order is monotonic, and every child's
 * dates lie inside its parent's.
 *
 * Returns one issue per defect, each naming the offending period. An empty
 * list means the calendar is valid.
 */
export function validateTime(members: readonly TimeMember[]): TimeIssue[] {
  const issues: TimeIssue[] = [];
  const report = (code: TimeIssueCode, periodId: string, message: string): void => {
    issues.push({ code, periodId, message });
  };

  const byId = new Map<string, TimeMember>();
  for (const member of members) {
    if (byId.has(member.id)) {
      report('duplicate_id', member.id, `period id "${member.id}" is used more than once`);
    } else {
      byId.set(member.id, member);
    }
  }

  const days = new Map<string, { start: number; end: number }>();
  for (const member of byId.values()) {
    const start = parseIsoDate(member.startDate);
    const end = parseIsoDate(member.endDate);
    if (start === undefined || end === undefined || start > end) {
      report(
        'invalid_dates',
        member.id,
        `"${member.id}" has invalid dates ${member.startDate} – ${member.endDate}`,
      );
    } else {
      days.set(member.id, { start, end });
    }
  }

  const children = new Map<string, TimeMember[]>();
  const roots: TimeMember[] = [];
  for (const member of byId.values()) {
    if (member.levelIndex === 0) {
      roots.push(member);
      if (member.parentId !== undefined) {
        report('year_has_parent', member.id, `year "${member.id}" must not have a parent`);
      }
      continue;
    }
    if (member.parentId === undefined) {
      report('orphan', member.id, `"${member.id}" has no parent`);
      continue;
    }
    const parent = byId.get(member.parentId);
    if (!parent) {
      report('orphan', member.id, `parent "${member.parentId}" of "${member.id}" does not exist`);
      continue;
    }
    if (parent.levelIndex !== member.levelIndex - 1) {
      report(
        'wrong_parent_level',
        member.id,
        `"${member.id}" (${member.level}) has parent "${parent.id}" at level ${parent.level}`,
      );
      continue;
    }
    const list = children.get(parent.id) ?? [];
    list.push(member);
    children.set(parent.id, list);
  }

  for (const member of byId.values()) {
    const isLeafLevel = member.levelIndex === 3;
    if (member.isLeaf !== isLeafLevel) {
      report(
        'leaf_flag_mismatch',
        member.id,
        `"${member.id}" is a ${member.level} but isLeaf is ${member.isLeaf}`,
      );
    }
    if (!isLeafLevel && !(children.get(member.id)?.length ?? 0) && member.levelIndex < 3) {
      report('childless_period', member.id, `${member.level} "${member.id}" has no children`);
    }
  }

  const checkGroup = (siblings: TimeMember[], parent: TimeMember | undefined): void => {
    const dated = siblings
      .filter((m) => days.has(m.id))
      .sort((a, b) => (days.get(a.id)?.start ?? 0) - (days.get(b.id)?.start ?? 0));

    for (let i = 0; i < dated.length; i++) {
      const current = dated[i];
      const range = current && days.get(current.id);
      if (!current || !range) continue;
      const previous = dated[i - 1];
      const previousRange = previous && days.get(previous.id);
      if (previous && previousRange) {
        if (range.start <= previousRange.end) {
          report('sibling_overlap', current.id, `"${current.id}" overlaps "${previous.id}"`);
        } else if (range.start !== previousRange.end + 1) {
          report(
            'sibling_gap',
            current.id,
            `gap of ${range.start - previousRange.end - 1} day(s) between "${previous.id}" and "${current.id}"`,
          );
        }
        if (current.sortOrder <= previous.sortOrder) {
          report(
            'sort_order_not_monotonic',
            current.id,
            `sortOrder ${current.sortOrder} of "${current.id}" does not exceed ${previous.sortOrder} of "${previous.id}"`,
          );
        }
      }
    }

    const parentRange = parent && days.get(parent.id);
    if (!parent || !parentRange) return;
    for (const child of dated) {
      const range = days.get(child.id);
      if (range && (range.start < parentRange.start || range.end > parentRange.end)) {
        report(
          'child_out_of_range',
          child.id,
          `"${child.id}" (${child.startDate} – ${child.endDate}) lies outside "${parent.id}" (${parent.startDate} – ${parent.endDate})`,
        );
      }
    }
    const first = dated[0];
    const last = dated[dated.length - 1];
    const firstRange = first && days.get(first.id);
    const lastRange = last && days.get(last.id);
    if (
      firstRange &&
      lastRange &&
      (firstRange.start !== parentRange.start || lastRange.end !== parentRange.end)
    ) {
      report(
        'parent_not_covered',
        parent.id,
        `children of "${parent.id}" do not cover ${parent.startDate} – ${parent.endDate}`,
      );
    }
  };

  checkGroup(roots, undefined);
  for (const [parentId, siblings] of children) {
    checkGroup(siblings, byId.get(parentId));
  }
  return issues;
}
