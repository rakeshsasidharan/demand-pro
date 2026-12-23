import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const MEMBERS = ['Beverages', 'Bakery', 'Dairy'];

/** The worksheet search pattern of UI spec §6: a `Command` inside a `Popover`. */
function MemberSearch({ onSelect }: { onSelect: (member: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline">Search members</Button>
      </PopoverTrigger>
      <PopoverContent className="p-0">
        <Command>
          <CommandInput placeholder="Find a member" />
          <CommandList>
            <CommandEmpty>No members match.</CommandEmpty>
            <CommandGroup heading="Product">
              {MEMBERS.map((member) => (
                <CommandItem
                  key={member}
                  onSelect={() => {
                    onSelect(member);
                    setOpen(false);
                  }}
                >
                  {member}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

describe('Popover and Command (registry components)', () => {
  it('opens the popover from its trigger and lists every item', async () => {
    const user = userEvent.setup();
    render(<MemberSearch onSelect={vi.fn()} />);

    expect(screen.queryByPlaceholderText('Find a member')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Search members' }));

    expect(await screen.findByPlaceholderText('Find a member')).toBeInTheDocument();
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(MEMBERS);
  });

  it('filters the items as the user types and shows the empty state', async () => {
    const user = userEvent.setup();
    render(<MemberSearch onSelect={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Search members' }));
    const input = await screen.findByPlaceholderText('Find a member');

    await user.type(input, 'bak');
    await waitFor(() => {
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Bakery']);
    });

    await user.clear(input);
    await user.type(input, 'zzz');
    expect(await screen.findByText('No members match.')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('selects an item with the keyboard and closes the popover', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<MemberSearch onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: 'Search members' }));
    await screen.findByPlaceholderText('Find a member');

    await user.keyboard('{ArrowDown}{Enter}');

    expect(onSelect).toHaveBeenCalledWith('Bakery');
    await waitFor(() => {
      expect(screen.queryByPlaceholderText('Find a member')).toBeNull();
    });
  });

  it('closes the popover with Escape without selecting anything', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<MemberSearch onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: 'Search members' }));
    await screen.findByPlaceholderText('Find a member');

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByPlaceholderText('Find a member')).toBeNull();
    });
    expect(onSelect).not.toHaveBeenCalled();
  });
});
