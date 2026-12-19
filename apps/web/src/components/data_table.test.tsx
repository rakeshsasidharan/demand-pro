import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DatabaseIcon } from 'lucide-react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DataTable, type DataTableColumn } from './data_table';

interface Dimension {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly members: number;
}

const dimension = (n: number): Dimension => ({
  id: `d${n}`,
  name: `Dimension ${String(n).padStart(2, '0')}`,
  code: `D${n}`,
  members: (n * 37) % 100,
});

const COLUMNS: readonly DataTableColumn<Dimension>[] = [
  { id: 'code', header: 'Code', value: (row) => row.code },
  { id: 'members', header: 'Members', value: (row) => row.members, align: 'end' },
];

function renderTable(data: readonly Dimension[]) {
  render(
    <MemoryRouter>
      <TooltipProvider>
        <DataTable
          label="Dimensions"
          data={data}
          getRowId={(row) => row.id}
          name={{ header: 'Name', value: (row) => row.name, href: (row) => `/admin/d/${row.id}` }}
          columns={COLUMNS}
          actions={(row) => <Button aria-label={`Actions for ${row.name}`}>…</Button>}
          empty={{
            icon: <DatabaseIcon />,
            title: 'No dimensions yet',
            description: 'Create a dimension to start modelling.',
            action: <Button>New dimension</Button>,
          }}
        />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

/** The names in the body, in display order. */
const names = () =>
  within(screen.getByRole('table', { name: 'Dimensions' }))
    .getAllByRole('link')
    .map((link) => link.textContent);

describe('DataTable', () => {
  it('links the name to the detail page and ends each row with its actions', () => {
    renderTable([dimension(1), dimension(2)]);
    expect(screen.getByRole('link', { name: 'Dimension 01' })).toHaveAttribute(
      'href',
      '/admin/d/d1',
    );
    expect(screen.getByRole('button', { name: 'Actions for Dimension 02' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument();
    // Short lists have no filter and no paging.
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('gives a truncated name its whole text in a tooltip', async () => {
    const user = userEvent.setup();
    renderTable([dimension(1)]);
    await user.hover(screen.getByRole('link', { name: 'Dimension 01' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Dimension 01');
  });

  it('shows the name as plain text for rows with no page of their own', () => {
    render(
      <MemoryRouter>
        <TooltipProvider>
          <DataTable
            label="Import issues"
            data={[dimension(1)]}
            getRowId={(row) => row.id}
            name={{ header: 'File', value: (row) => row.name }}
            empty={{ icon: <DatabaseIcon />, title: 'No issues', description: 'Nothing to fix.' }}
          />
        </TooltipProvider>
      </MemoryRouter>,
    );
    const table = screen.getByRole('table', { name: 'Import issues' });
    expect(within(table).queryByRole('link')).toBeNull();
    expect(within(table).getByRole('cell', { name: 'Dimension 01' })).toBeInTheDocument();
  });

  it('sorts by a header, ascending then descending, and marks the sorted column', async () => {
    renderTable([dimension(3), dimension(1), dimension(2)]);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Name' }));
    expect(names()).toEqual(['Dimension 01', 'Dimension 02', 'Dimension 03']);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    await user.click(screen.getByRole('button', { name: 'Name' }));
    expect(names()).toEqual(['Dimension 03', 'Dimension 02', 'Dimension 01']);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });

  it('filters rows on any column once the list is longer than 10', async () => {
    renderTable(Array.from({ length: 12 }, (_, i) => dimension(i + 1)));
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Filter dimensions' }), 'D11');
    expect(names()).toEqual(['Dimension 11']);
  });

  it('shows an empty state when the filter matches nothing', async () => {
    renderTable(Array.from({ length: 12 }, (_, i) => dimension(i + 1)));
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Filter dimensions' }), 'zzz');
    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(screen.getByText('No dimensions match “zzz”.')).toBeInTheDocument();
  });

  it('pages 20 rows at a time above 20 rows, with a caption', async () => {
    renderTable(Array.from({ length: 45 }, (_, i) => dimension(i + 1)));
    const user = userEvent.setup();
    expect(names()).toHaveLength(20);
    expect(screen.getByText('Showing 1–20 of 45')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Showing 41–45 of 45')).toBeInTheDocument();
    expect(names()).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('shows Empty with the primary action instead of the table when there are no rows', () => {
    renderTable([]);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('No dimensions yet')).toBeInTheDocument();
    expect(screen.getByText('Create a dimension to start modelling.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New dimension' })).toBeInTheDocument();
  });

  it('right-aligns numeric columns', () => {
    renderTable([dimension(1)]);
    expect(screen.getByRole('cell', { name: '37' })).toHaveClass('text-right', 'tabular-nums');
  });
});

describe('DataTable column classes', () => {
  it('applies a column class to its header and its cells, and truncates the header text', () => {
    render(
      <MemoryRouter>
        <TooltipProvider>
          <DataTable
            label="Things"
            data={[{ id: 'a', name: 'Alpha', code: 'A' }]}
            getRowId={(row) => row.id}
            name={{ header: 'Name', value: (row) => row.name }}
            columns={[
              {
                id: 'code',
                header: 'A very long column header that cannot fit',
                value: (row) => row.code,
                className: 'max-w-40',
              },
            ]}
            empty={{ icon: <DatabaseIcon />, title: 'None', description: 'None yet.' }}
          />
        </TooltipProvider>
      </MemoryRouter>,
    );
    const header = screen.getByRole('columnheader', { name: /A very long column header/ });
    expect(header).toHaveClass('max-w-40');
    expect(within(header).getByRole('button')).toHaveAccessibleName(/A very long column header/);
    expect(within(header).getByText('A very long column header that cannot fit')).toHaveClass(
      'truncate',
    );
    expect(screen.getByRole('cell', { name: 'A' })).toHaveClass('max-w-40');
  });
});
