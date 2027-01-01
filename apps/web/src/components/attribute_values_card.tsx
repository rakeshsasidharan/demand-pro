import type { AttributeDimension } from '@demandpro/domain';
import { DownloadIcon, ListIcon, PlusIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useEndpoints } from '../api/api_context';
import { valueRows, valuesCsv, valuesFileName, type ValueRow } from '../admin/attribute_values';
import { blockingData, MutationError } from '../admin/blocking_errors';
import { plural } from '../admin/dimension_dialogs';
import type { AttributeColumn, MainItems } from '../admin/main_items';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { ConfirmDialog } from './confirm_dialog';
import { DataTable } from './data_table';
import { EditAttributeValueDialog } from './edit_attribute_value_dialog';
import { NewAttributeValueDialog } from './new_attribute_value_dialog';
import { RowActions } from './row_actions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

export interface AttributeValuesCardProps {
  readonly dimension: AttributeDimension;
  readonly attribute: AttributeColumn;
  readonly mainItems: MainItems;
}

type Pending =
  | {
      readonly kind: 'edit' | 'delete';
      readonly value: ValueRow;
      readonly trigger: HTMLElement | null;
    }
  | undefined;

/**
 * The value list of one attribute (UI spec §10.10): a `DataTable` of Code, Description and the
 * number of main items that use each value, "Add value" and "Export CSV" in the header, and
 * `RowActions` (Edit description, Delete) per row. The blank value `-` is listed but fixed. A
 * value that main items use cannot be deleted: the server refuses and names them (D16).
 */
export function AttributeValuesCard({ dimension, attribute, mainItems }: AttributeValuesCardProps) {
  const endpoints = useEndpoints();
  const [adding, setAdding] = useState<HTMLElement | null | undefined>();
  const [pending, setPending] = useState<Pending>();
  const rows = useMemo(() => valueRows(mainItems, attribute), [mainItems, attribute]);
  const remove = useAdminMutation(
    (valueId: string) => endpoints.admin.deleteAttributeValue(dimension.id, attribute.id, valueId),
    {
      dimensionId: dimension.id,
      onSuccess: () => {
        setPending(undefined);
        toast.success('Value deleted');
      },
    },
  );
  const csvHref = `data:text/csv;charset=utf-8,${encodeURIComponent(valuesCsv(attribute))}`;
  const itemNoun = dimension.mainItem.name.toLowerCase();
  const deleting = pending?.kind === 'delete' ? pending.value : undefined;
  const blocked = blockingData(remove.error).length > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Values
        </CardTitle>
        <CardDescription>
          {plural(rows.length, 'value')}. Codes never change; the description is what pickers and
          worksheets show. Each {itemNoun} has exactly one {attribute.name} value.
        </CardDescription>
        <CardAction className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <a href={csvHref} download={valuesFileName(dimension.code, attribute.code)}>
              <DownloadIcon aria-hidden="true" />
              Export CSV
            </a>
          </Button>
          <Button type="button" size="sm" onClick={(event) => setAdding(event.currentTarget)}>
            <PlusIcon aria-hidden="true" />
            Add value
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <DataTable
          label={`${attribute.name} values`}
          filterLabel="Filter values"
          data={rows}
          getRowId={(row) => row.id}
          name={{ header: 'Code', value: (row) => row.code }}
          columns={[
            {
              id: 'description',
              header: 'Description',
              value: (row) => row.description,
              cell: (row) =>
                row.blank ? (
                  <span className="flex items-center gap-2 text-muted-foreground">
                    Blank <Badge variant="secondary">Fixed</Badge>
                  </span>
                ) : (
                  <span className="block max-w-96 truncate">{row.description}</span>
                ),
            },
            {
              id: 'uses',
              header: `Used by (${itemNoun})`,
              value: (row) => row.uses,
              cell: (row) => row.uses.toLocaleString(),
              align: 'end',
            },
          ]}
          actions={(row) =>
            row.blank ? (
              // No menu for the fixed value; the spacer keeps its row as tall as the others.
              <span aria-hidden="true" className="inline-block size-8 align-middle" />
            ) : (
              <RowActions
                name={row.code}
                actions={[
                  {
                    label: 'Edit description',
                    onSelect: (trigger) => setPending({ kind: 'edit', value: row, trigger }),
                  },
                  {
                    label: 'Delete',
                    destructive: true,
                    onSelect: (trigger) => {
                      remove.reset();
                      setPending({ kind: 'delete', value: row, trigger });
                    },
                  },
                ]}
              />
            )
          }
          empty={{
            icon: <ListIcon aria-hidden="true" />,
            title: 'No values yet',
            description: 'Add values here, or import a value file below.',
          }}
        />
      </CardContent>
      <NewAttributeValueDialog
        dimension={dimension}
        attribute={attribute}
        open={adding !== undefined}
        returnFocus={adding}
        onOpenChange={(open) => setAdding(open ? adding : undefined)}
      />
      {pending?.kind === 'edit' ? (
        <EditAttributeValueDialog
          dimension={dimension}
          attribute={attribute}
          value={pending.value}
          open
          returnFocus={pending.trigger}
          onOpenChange={(open) => setPending(open ? pending : undefined)}
        />
      ) : null}
      {deleting === undefined ? null : (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              remove.reset();
              setPending(undefined);
            }
          }}
          title={`Delete value ${deleting.code}?`}
          description={
            deleting.uses > 0
              ? `${plural(deleting.uses, itemNoun)} use it, so the delete is refused. Move them to another value first.`
              : `${deleting.code} is removed from the ${attribute.name} list. This cannot be undone.`
          }
          confirmLabel="Delete value"
          returnFocus={pending?.trigger ?? null}
          pending={remove.isPending}
          blocked={blocked}
          alert={<MutationError error={remove.error} />}
          onConfirm={() => remove.mutate(deleting.id)}
        />
      )}
    </Card>
  );
}
