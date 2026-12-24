import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PICKER_LIMIT } from '../worksheet/picker_search';
import type { PickerMember, SlicerControl } from '../worksheet/runtime';
import { setupSlicerSheet } from '../worksheet/test_support';
import { SlicerPicker } from './slicer_picker';

const LOCATION: SlicerControl = {
  dimensionId: 'location',
  name: 'Location',
  allLabel: 'All locations',
  members: [
    { id: 'east', name: 'East', code: 'EAST', depth: 0, path: '' },
    { id: 'x', name: 'Site X', code: 'SX-01', depth: 1, path: 'East' },
    { id: 'y', name: 'Site Y', code: 'SY-02', depth: 1, path: 'East' },
    { id: 'west', name: 'West', code: 'WEST', depth: 0, path: '' },
    { id: 'z', name: 'Site Z', code: 'SZ-03', depth: 1, path: 'West' },
  ],
};

/** Ten thousand sites under a hundred regions. */
function largeSlicer(): SlicerControl {
  const members: PickerMember[] = [];
  for (let region = 0; region < 100; region++) {
    members.push({
      id: `r${region}`,
      name: `Region ${region}`,
      code: `R${region}`,
      depth: 0,
      path: '',
    });
    for (let site = 0; site < 100; site++) {
      const n = region * 100 + site;
      members.push({
        id: `s${n}`,
        name: `Site ${n}`,
        code: `S-${String(n).padStart(5, '0')}`,
        depth: 1,
        path: `Region ${region}`,
      });
    }
  }
  return { dimensionId: 'site', name: 'Site', allLabel: 'All sites', members };
}

function Harness({
  slicer,
  initial,
  onChange,
}: {
  slicer: SlicerControl;
  initial?: string;
  onChange?: (memberId: string | undefined) => void;
}) {
  const [memberId, setMemberId] = useState<string | undefined>(initial);
  return (
    <SlicerPicker
      slicer={slicer}
      memberId={memberId}
      onChange={(next) => {
        setMemberId(next);
        onChange?.(next);
      }}
    />
  );
}

const optionNames = () =>
  screen.getAllByRole('option').map((option) => option.textContent?.trim() ?? '');

async function open(user: ReturnType<typeof userEvent.setup>, label = 'Location') {
  await user.click(screen.getByRole('combobox', { name: label }));
  return screen.findByPlaceholderText(new RegExp(`^Search ${label.toLowerCase()}`));
}

describe('SlicerPicker', () => {
  it('lists All first, then every member with its parent path and code', async () => {
    const user = userEvent.setup();
    render(<Harness slicer={LOCATION} />);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('All locations');
    await open(user);
    expect(optionNames()).toEqual([
      'All locations',
      'EastEAST',
      'Site XEastSX-01',
      'Site YEastSY-02',
      'WestWEST',
      'Site ZWestSZ-03',
    ]);
  });

  it('searches by name and by code, case-insensitively, keeping All first', async () => {
    const user = userEvent.setup();
    render(<Harness slicer={LOCATION} />);
    const input = await open(user);

    await user.type(input, 'site z');
    await waitFor(() => expect(optionNames()).toEqual(['All locations', 'Site ZWestSZ-03']));

    await user.clear(input);
    await user.type(input, 'sy-0');
    await waitFor(() => expect(optionNames()).toEqual(['All locations', 'Site YEastSY-02']));

    await user.clear(input);
    await user.type(input, 'nowhere');
    expect(await screen.findByText('No members match.')).toBeInTheDocument();
    expect(optionNames()).toEqual(['All locations']);
  });

  it('chooses a member, then goes back to All', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness slicer={LOCATION} onChange={onChange} />);
    const input = await open(user);
    await user.type(input, 'x');
    await user.click(await screen.findByRole('option', { name: /^Site X/ }));

    expect(onChange).toHaveBeenLastCalledWith('x');
    await waitFor(() => expect(screen.queryByRole('option')).not.toBeInTheDocument());
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('Site X');

    // The search starts empty again, and the chosen member is marked.
    await open(user);
    expect(optionNames()).toHaveLength(6);
    await user.click(screen.getByRole('option', { name: 'All locations' }));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('All locations');
  });

  it('reads a saved member that no longer exists as All', () => {
    render(<Harness slicer={LOCATION} initial="gone" />);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('All locations');
  });

  it('selects with the keyboard', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness slicer={LOCATION} onChange={onChange} />);
    const input = await open(user);
    await user.type(input, 'west');
    await waitFor(() => expect(optionNames()).toEqual(['All locations', 'WestWEST']));
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('west');
  });

  it('opens and filters a dimension of 10,000 members rendering only the first matches', async () => {
    const user = userEvent.setup();
    const slicer = largeSlicer();
    expect(slicer.members).toHaveLength(10_100);
    render(<Harness slicer={slicer} />);

    const opened = performance.now();
    const input = await open(user, 'Site');
    expect(performance.now() - opened).toBeLessThan(1000);
    // All, then the first matches only.
    expect(screen.getAllByRole('option')).toHaveLength(PICKER_LIMIT + 1);
    expect(screen.getByText(/Showing 100 of 10,100 members/)).toBeInTheDocument();

    const typed = performance.now();
    await user.type(input, 'S-0999');
    await waitFor(() =>
      expect(optionNames()).toEqual([
        'All sites',
        ...Array.from({ length: 10 }, (_, i) => {
          const n = 9990 + i;
          return `Site ${n}Region 99S-0${n}`;
        }),
      ]),
    );
    expect(performance.now() - typed).toBeLessThan(2000);
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
  });

  it('updates the slicer in the store through the controller', async () => {
    const user = userEvent.setup();
    const world = setupSlicerSheet();
    render(
      <SlicerPicker
        slicer={LOCATION}
        memberId={undefined}
        onChange={(memberId) => world.controller.setSlicer('location', memberId)}
      />,
    );
    const input = await open(user);
    await user.type(input, 'Site Y');
    await user.click(await screen.findByRole('option', { name: /^Site Y/ }));
    expect(world.store.getState().slicers).toEqual({ location: 'y' });
    expect(world.controller.getViewModel().slicers).toEqual({ location: 'y' });
  });
});
