import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useEndpoints } from '../api/api_context';
import type { ImportReport } from '../api/import_contracts';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';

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
          <table aria-label="Import issues">
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col">Row</th>
                <th scope="col">Column</th>
                <th scope="col">Problem</th>
              </tr>
            </thead>
            <tbody>
              {report.issues.map((issue, index) => (
                <tr key={index}>
                  <td>{issue.file}</td>
                  <td>{issue.row === 0 ? 'whole file' : issue.row}</td>
                  <td>{issue.column ?? ''}</td>
                  <td>{issue.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </section>
  );
}

/** Uploads a members CSV through the presigned flow (#40) and shows the validation report. */
export function ImportPanel({ dimensionId }: { dimensionId: string }) {
  const endpoints = useEndpoints();
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | undefined>();
  const [importId, setImportId] = useState<string | undefined>();
  const start = useAdminMutation(async (csv: File) => {
    const target = await endpoints.admin.createImport({
      type: 'members',
      fileName: csv.name,
      sizeBytes: csv.size,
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
  useEffect(() => {
    if (finished) {
      void queryClient.invalidateQueries({ queryKey: MODEL_KEY });
      void queryClient.invalidateQueries({ queryKey: ['members', dimensionId] });
    }
  }, [finished, importId, queryClient, dimensionId]);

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
      <h3 id="import-heading">Import members from CSV</h3>
      <p>
        Columns: dimension_code, code, name, parent_code, depth, sort_order, attributes. The whole
        file is validated first; if anything is wrong nothing is imported.
      </p>
      <form onSubmit={submit} className="admin-row">
        <label>
          Members CSV file
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(event) => setFile(event.target.files?.[0])}
          />
        </label>
        <button type="submit" disabled={file === undefined || busy}>
          Upload and import
        </button>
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
