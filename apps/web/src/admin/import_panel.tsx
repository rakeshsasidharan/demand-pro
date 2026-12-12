import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useEndpoints } from '../api/api_context';
import type { ImportReport } from '../api/import_contracts';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

export const IMPORT_POLL_MS = 1500;

/** The validation report of a finished import: the outcome, the counts and each issue by row. */
export function ImportReportView({ report }: { report: ImportReport }) {
  return (
    <section aria-label="Import report">
      <h4>{report.ok ? 'Import completed' : 'Import failed validation'}</h4>
      {Object.keys(report.stats).length > 0 ? (
        <ul aria-label="Import counts">
          {Object.entries(report.stats).map(([name, count]) => (
            <li key={name}>
              {name}: {count}
            </li>
          ))}
        </ul>
      ) : null}
      {report.issues.length > 0 ? (
        <>
          <p>
            {report.totalIssues} {report.totalIssues === 1 ? 'problem' : 'problems'} found
            {report.truncated ? `; the first ${report.issues.length} are listed` : ''}. Nothing was
            imported.
          </p>
          <Table aria-label="Import issues">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">File</TableHead>
                <TableHead scope="col">Row</TableHead>
                <TableHead scope="col">Column</TableHead>
                <TableHead scope="col">Problem</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.issues.map((issue, index) => (
                <TableRow key={index}>
                  <TableCell>{issue.file}</TableCell>
                  <TableCell>{issue.row === 0 ? 'whole file' : issue.row}</TableCell>
                  <TableCell>{issue.column ?? ''}</TableCell>
                  <TableCell>{issue.reason}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      ) : null}
    </section>
  );
}

/** Uploads a members CSV through the presigned flow (#40) and shows the validation report. */
export interface ImportPanelProps {
  type: 'members' | 'intersections';
  /** Required for intersection imports: the cube the rows belong to. */
  cubeCode?: string;
  heading: string;
  /** What the columns of the file must be. */
  columns: string;
  fileLabel: string;
  /** Queries to refresh once the import has finished, besides the model. */
  refreshKeys: ReadonlyArray<readonly unknown[]>;
}

export function ImportPanel(props: ImportPanelProps) {
  const { type, cubeCode, heading, columns, fileLabel, refreshKeys } = props;
  const endpoints = useEndpoints();
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | undefined>();
  const [importId, setImportId] = useState<string | undefined>();
  const start = useAdminMutation(async (csv: File) => {
    const target = await endpoints.admin.createImport({
      type,
      fileName: csv.name,
      sizeBytes: csv.size,
      ...(cubeCode === undefined ? {} : { cubeCode }),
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
    start.mutate(file, { onSuccess: (id) => setImportId(id as string) });
  }

  const busy = start.isPending || (importId !== undefined && !finished && !job.isError);
  return (
    <section aria-labelledby="import-heading">
      <h3 id="import-heading">{heading}</h3>
      <p>
        Columns: {columns}. The whole file is validated first; if anything is wrong nothing is
        imported.
      </p>
      <form onSubmit={submit} className="row-inline">
        <label>
          {fileLabel}
          <Input
            type="file"
            accept=".csv,text/csv"
            onChange={(event) => setFile(event.target.files?.[0])}
          />
        </label>
        <Button type="submit" disabled={file === undefined || busy}>
          Upload and import
        </Button>
      </form>
      <MutationError error={start.error ?? job.error} />
      {busy ? <p role="status">Importing… this can take a moment.</p> : null}
      {job.data?.report == null ? (
        finished ? (
          <p role="alert">The import ended without a report.</p>
        ) : null
      ) : (
        <ImportReportView report={job.data.report} />
      )}
    </section>
  );
}
