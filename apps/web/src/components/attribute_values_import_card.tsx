import type { AttributeDimension } from '@demandpro/domain';
import { UploadIcon } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useEndpoints } from '../api/api_context';
import type { ImportReport } from '../api/import_contracts';
import { MutationError } from '../admin/blocking_errors';
import { ImportReportView } from '../admin/import_panel';
import { useAdminMutation } from '../admin/use_admin_mutation';
import type { AttributeColumn } from '../admin/main_items';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';

export interface AttributeValuesImportCardProps {
  readonly dimension: AttributeDimension;
  readonly attribute: AttributeColumn;
}

/**
 * Imports the attribute's value file (tech spec §5): `code,description`. A new code is added, a
 * known code gets the description of the file, nothing is deleted, and a file with a problem
 * changes nothing. The report lists what the file did, or each problem by row.
 */
export function AttributeValuesImportCard({
  dimension,
  attribute,
}: AttributeValuesImportCardProps) {
  const endpoints = useEndpoints();
  const id = useId();
  const [file, setFile] = useState<File | undefined>();
  const importFile = useAdminMutation(
    async (csv: File) =>
      (
        await endpoints.admin.importAttributeValues(dimension.id, attribute.id, {
          csv: await csv.text(),
          fileName: csv.name,
        })
      ).data,
    { dimensionId: dimension.id },
  );
  // The mutation's data is the report the server answers.
  const report = importFile.data as ImportReport | undefined;
  const sending = importFile.isPending;

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (file !== undefined) {
      importFile.mutate(file);
    }
  }

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            Import {attribute.name} values from CSV
          </CardTitle>
          <CardDescription>
            One row per value: <span className="font-mono">code</span> and{' '}
            <span className="font-mono">description</span>. New codes are added and known codes get
            the description of the file. Nothing is deleted. If any row is invalid, nothing is
            imported.
          </CardDescription>
        </CardHeader>
        <form onSubmit={submit} className="flex flex-col gap-6">
          <CardContent className="flex flex-col gap-4">
            <MutationError error={importFile.error} />
            <Field>
              <FieldLabel htmlFor={`${id}-file`}>{attribute.name} values CSV file</FieldLabel>
              <Input
                id={`${id}-file`}
                type="file"
                accept=".csv,text/csv"
                className="max-w-sm"
                disabled={sending}
                onChange={(event) => setFile(event.target.files?.[0])}
              />
              <FieldDescription className="max-w-prose">
                Columns: <span className="font-mono text-xs">code, description</span>. Export the
                list above for a file in this format.
              </FieldDescription>
            </Field>
          </CardContent>
          <CardFooter className="justify-end">
            <Button type="submit" disabled={file === undefined || sending}>
              {sending ? <Spinner aria-hidden="true" /> : <UploadIcon aria-hidden="true" />}
              Upload and import
            </Button>
          </CardFooter>
        </form>
      </Card>
      {report === undefined ? null : <ImportReportView report={report} />}
    </div>
  );
}
