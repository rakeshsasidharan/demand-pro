import { useState } from 'react';
import { useEndpoints } from '../api/api_context';
import { MutationError } from './blocking_errors';
import type { TreeMember } from './member_tree';
import { useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native_select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type AttributeType = 'text' | 'number' | 'yes_no';
type Attributes = TreeMember['attributes'];

interface Row {
  key: number;
  name: string;
  type: AttributeType;
  value: string;
}

function typeOf(value: Attributes[string]): AttributeType {
  return typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'yes_no' : 'text';
}

function toRows(attributes: Attributes): Row[] {
  return Object.entries(attributes).map(([name, value], key) => ({
    key,
    name,
    type: typeOf(value),
    value: String(value ?? ''),
  }));
}

/** Converts the rows to the API's attribute object, or the first problem found. */
export function rowsToAttributes(rows: readonly Row[]): { value: Attributes } | { error: string } {
  const value: Attributes = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (name === '') {
      return { error: 'Every attribute needs a name.' };
    }
    if (name in value) {
      return { error: `The attribute “${name}” is listed more than once.` };
    }
    if (row.type === 'number') {
      const number = Number(row.value);
      if (row.value.trim() === '' || !Number.isFinite(number)) {
        return { error: `The attribute “${name}” must be a number.` };
      }
      value[name] = number;
    } else if (row.type === 'yes_no') {
      value[name] = row.value === 'yes';
    } else {
      value[name] = row.value;
    }
  }
  return { value };
}

/** Editable name/value table for one member's attributes. */
export function AttributeGrid({
  dimensionId,
  member,
}: {
  dimensionId: string;
  member: TreeMember;
}) {
  const endpoints = useEndpoints();
  const [rows, setRows] = useState<Row[]>(() => toRows(member.attributes));
  const [problem, setProblem] = useState<string | undefined>();
  const [nextKey, setNextKey] = useState(rows.length);
  const save = useAdminMutation(
    (attributes: Attributes | null) =>
      endpoints.admin.updateMember(dimensionId, member.id, { attributes }),
    { dimensionId },
  );

  function update(key: number, patch: Partial<Row>): void {
    setRows(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function submit(): void {
    const result = rowsToAttributes(rows);
    if ('error' in result) {
      setProblem(result.error);
      return;
    }
    setProblem(undefined);
    save.mutate(Object.keys(result.value).length === 0 ? null : result.value);
  }

  return (
    <section aria-label={`Attributes of ${member.name}`}>
      <h3>Attributes of {member.name}</h3>
      {rows.length === 0 ? <p>No attributes yet.</p> : null}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Name</TableHead>
            <TableHead scope="col">Type</TableHead>
            <TableHead scope="col">Value</TableHead>
            <TableHead scope="col">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key}>
              <TableCell>
                <Input
                  aria-label="Attribute name"
                  value={row.name}
                  onChange={(event) => update(row.key, { name: event.target.value })}
                />
              </TableCell>
              <TableCell>
                <NativeSelect
                  aria-label={`Type of ${row.name || 'attribute'}`}
                  value={row.type}
                  onChange={(event) =>
                    update(row.key, { type: event.target.value as AttributeType, value: '' })
                  }
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="yes_no">Yes / no</option>
                </NativeSelect>
              </TableCell>
              <TableCell>
                {row.type === 'yes_no' ? (
                  <NativeSelect
                    aria-label={`Value of ${row.name || 'attribute'}`}
                    value={row.value === 'yes' ? 'yes' : 'no'}
                    onChange={(event) => update(row.key, { value: event.target.value })}
                  >
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                  </NativeSelect>
                ) : (
                  <Input
                    aria-label={`Value of ${row.name || 'attribute'}`}
                    value={row.value}
                    onChange={(event) => update(row.key, { value: event.target.value })}
                  />
                )}
              </TableCell>
              <TableCell>
                <Button
                  variant="destructive"
                  type="button"
                  onClick={() => setRows(rows.filter((r) => r.key !== row.key))}
                >
                  Remove {row.name || 'attribute'}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <div className="row-inline">
        <Button
          variant="outline"
          type="button"
          onClick={() => {
            setRows([...rows, { key: nextKey, name: '', type: 'text', value: '' }]);
            setNextKey(nextKey + 1);
          }}
        >
          Add attribute
        </Button>
        <Button type="button" onClick={submit} disabled={save.isPending}>
          Save attributes
        </Button>
      </div>
      {problem === undefined ? null : <p role="alert">{problem}</p>}
      <MutationError error={save.error} />
    </section>
  );
}
