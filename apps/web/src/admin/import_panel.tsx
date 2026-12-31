import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlertIcon, CircleCheckIcon, FileCheckIcon, UploadIcon } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent } from 'react';
import type * as React from 'react';
import { useEndpoints } from '../api/api_context';
import type { ImportIssue, ImportJob, ImportReport } from '../api/import_contracts';
import { DataTable } from '../components/data_table';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';

export const IMPORT_POLL_MS = 1500;

/** "membersCreated" → "Members created". */
export function statLabel(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface IssueRow extends ImportIssue {
  readonly key: string;
}

/**
 * The validation report of a finished import (UI spec §10.10): a summary `Alert` with the counts,
 * then each problem by file, row and column in a `DataTable`.
 */
export function ImportReportView({ report }: { report: ImportReport }) {
  const stats = Object.entries(report.stats);
  const rows: IssueRow[] = report.issues.map((issue, index) => ({ ...issue, key: String(index) }));
  return (
    <Card aria-label="Import report">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Import report
        </CardTitle>
        {stats.length > 0 ? (
          <CardDescription aria-label="Import counts">
            {stats
              .map(([name, count]) => `${statLabel(name)}: ${count.toLocaleString()}`)
              .join(' · ')}
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {report.ok ? (
          <Alert role="status">
            <CircleCheckIcon aria-hidden="true" />
            <AlertTitle>Import completed</AlertTitle>
            <AlertDescription>The file passed validation and was imported.</AlertDescription>
          </Alert>
        ) : (
          <Alert variant="destructive">
            <CircleAlertIcon aria-hidden="true" />
            <AlertTitle>Import failed validation</AlertTitle>
            <AlertDescription>
              {report.issues.length > 0
                ? `${report.totalIssues.toLocaleString()} ${report.totalIssues === 1 ? 'problem' : 'problems'} found${report.truncated ? `; the first ${report.issues.length.toLocaleString()} are listed` : ''}. Nothing was imported.`
                : 'Nothing was imported.'}
            </AlertDescription>
          </Alert>
        )}
        {rows.length > 0 ? (
          <DataTable
            label="Import issues"
            data={rows}
            getRowId={(row) => row.key}
            name={{ header: 'File', value: (row) => row.file }}
            columns={[
              {
                id: 'row',
                header: 'Row',
                value: (row) => row.row,
                cell: (row) => (row.row === 0 ? 'Whole file' : row.row.toLocaleString()),
                align: 'end',
              },
              { id: 'column', header: 'Column', value: (row) => row.column ?? '' },
              { id: 'reason', header: 'Problem', value: (row) => row.reason, sortable: false },
            ]}
            filterLabel="Filter problems"
            empty={{
              icon: <FileCheckIcon aria-hidden="true" />,
              title: 'No problems',
              description: 'The file passed validation.',
            }}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

/** Where an import stands, for the progress bar and its status line. */
export function importStage(
  uploading: boolean,
  job: Pick<ImportJob, 'status'> | undefined,
): { value: number; label: string } | undefined {
  if (uploading) {
    return { value: 20, label: 'Uploading the file…' };
  }
  if (job?.status === 'pending') {
    return { value: 45, label: 'Waiting for the import to start…' };
  }
  if (job?.status === 'running') {
    return { value: 75, label: 'Validating and importing… this can take a moment.' };
  }
  return undefined;
}

/** Uploads a CSV file through the presigned flow (#40) and shows the validation report. */
export interface ImportPanelProps {
  type: 'members' | 'items' | 'intersections' | 'holds';
  /** Required for intersection and holds imports: the cube the rows belong to. */
  cubeCode?: string;
  /** Required for a main items file (`items`): the dimension it fills. */
  dimensionCode?: string;
  heading: string;
  /** What the columns of the file must be. */
  columns: string;
  /** Replaces the default card description, for a file format that needs explaining. */
  description?: React.ReactNode;
  fileLabel: string;
  /** Queries to refresh once the import has finished, besides the model. */
  refreshKeys: ReadonlyArray<readonly unknown[]>;
  /** A small valid file, offered for download next to the format. */
  sample?: { readonly fileName: string; readonly csv: string };
}

/**
 * The import card (UI spec §10.10): the format, the file `Field` and "Upload and import" with a
 * `Spinner`; during the job a `Progress` with a status line; then the report.
 */
export function ImportPanel(props: ImportPanelProps) {
  const { type, cubeCode, dimensionCode, heading, columns, fileLabel, refreshKeys, sample } = props;
  const endpoints = useEndpoints();
  const queryClient = useQueryClient();
  const id = useId();
  const [file, setFile] = useState<File | undefined>();
  const [importId, setImportId] = useState<string | undefined>();
  const start = useAdminMutation(async (csv: File) => {
    const target = await endpoints.admin.createImport({
      type,
      fileName: csv.name,
      sizeBytes: csv.size,
      ...(cubeCode === undefined ? {} : { cubeCode }),
      ...(dimensionCode === undefined ? {} : { dimensionCode }),
    });
    await endpoints.admin.uploadImport(target.uploadUrl, csv);
    return target.importId;
  });
  const job = useQuery({
    queryKey: ['import', importId],
    enabled: importId !== undefined,
    queryFn: ({ signal }) => endpoints.admin.importJob(importId ?? '', signal),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'succeeded' || status === 'failed' ? false : IMPORT_POLL_MS;
    },
  });
  const finished = job.data?.status === 'succeeded' || job.data?.status === 'failed';
  // A finished import has changed the model; refresh what the screen shows once per import.
  // The keys travel as text so a new array on each render does not rerun the effect.
  const refreshText = JSON.stringify(refreshKeys);
  useEffect(() => {
    if (finished) {
      void queryClient.invalidateQueries({ queryKey: MODEL_KEY });
      for (const queryKey of JSON.parse(refreshText) as unknown[][]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
  }, [finished, importId, queryClient, refreshText]);

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (file === undefined) {
      return;
    }
    setImportId(undefined);
    start.mutate(file, { onSuccess: (started) => setImportId(started as string) });
  }

  const busy = start.isPending || (importId !== undefined && !finished && !job.isError);
  const stage = busy ? importStage(start.isPending, job.data ?? { status: 'pending' }) : undefined;
  const sampleHref =
    sample === undefined
      ? undefined
      : `data:text/csv;charset=utf-8,${encodeURIComponent(sample.csv)}`;
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            {heading}
          </CardTitle>
          <CardDescription>
            {props.description ??
              'The whole file is validated first; if anything is wrong, nothing is imported.'}
          </CardDescription>
        </CardHeader>
        <form onSubmit={submit} className="flex flex-col gap-6">
          <CardContent className="flex flex-col gap-4">
            <MutationError error={start.error ?? job.error} />
            <Field>
              <FieldLabel htmlFor={`${id}-file`}>{fileLabel}</FieldLabel>
              <Input
                id={`${id}-file`}
                type="file"
                accept=".csv,text/csv"
                className="max-w-sm"
                disabled={busy}
                onChange={(event) => setFile(event.target.files?.[0])}
              />
              <FieldDescription className="max-w-prose">
                Columns: <span className="font-mono text-xs">{columns}</span>.
                {sample === undefined || sampleHref === undefined ? null : (
                  <>
                    {' '}
                    <a href={sampleHref} download={sample.fileName}>
                      Download a sample file
                    </a>
                    .
                  </>
                )}
              </FieldDescription>
            </Field>
            {stage === undefined ? null : (
              <div className="flex max-w-sm flex-col gap-2">
                <Progress value={stage.value} aria-label="Import progress" />
                <p role="status" className="text-sm text-muted-foreground">
                  {stage.label}
                </p>
              </div>
            )}
            {finished && job.data?.report == null ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertTitle>The import ended without a report.</AlertTitle>
              </Alert>
            ) : null}
          </CardContent>
          <CardFooter className="justify-end">
            <Button type="submit" disabled={file === undefined || busy}>
              {busy ? <Spinner aria-hidden="true" /> : <UploadIcon aria-hidden="true" />}
              Upload and import
            </Button>
          </CardFooter>
        </form>
      </Card>
      {job.data?.report == null ? null : <ImportReportView report={job.data.report} />}
    </div>
  );
}
