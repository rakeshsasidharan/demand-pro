import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, type ConfirmDialogProps } from './confirm_dialog';

function WithTrigger(props: Partial<ConfirmDialogProps>) {
  return (
    <ConfirmDialog
      trigger={<Button variant="outline">Delete level</Button>}
      title="Delete level Category?"
      description="1,240 members at this level will be deleted. This cannot be undone."
      confirmLabel="Delete level"
      onConfirm={vi.fn()}
      {...props}
    />
  );
}

/** A caller that runs an action, keeps the dialog open while it is pending, then closes it. */
function Controlled({ onConfirm }: { onConfirm: () => void }) {
  const [open, setOpen] = useState(true);
  const [pending, setPending] = useState(false);
  return (
    <>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete cube Demand?"
        description="Its 50,000 intersections will be deleted."
        confirmLabel="Delete cube"
        pending={pending}
        onConfirm={() => {
          onConfirm();
          setPending(true);
        }}
      />
      <Button onClick={() => setPending(false)}>Finish</Button>
      <p>{open ? 'open' : 'closed'}</p>
    </>
  );
}

describe('ConfirmDialog', () => {
  it('names the action and its consequence, with a destructive confirm that repeats the verb', async () => {
    render(<WithTrigger />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete level' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete level Category?' });
    expect(dialog).toHaveAccessibleDescription(
      '1,240 members at this level will be deleted. This cannot be undone.',
    );
    const confirm = screen.getAllByRole('button', { name: 'Delete level' }).at(-1)!;
    expect(confirm).toHaveClass('bg-destructive');
  });

  it('shows the choices that shape the action between the description and the buttons', async () => {
    render(
      <WithTrigger>
        <Button variant="outline">Also delete its 2 descendants</Button>
      </WithTrigger>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete level' }));
    const dialog = await screen.findByRole('alertdialog');
    const choice = screen.getByRole('button', { name: 'Also delete its 2 descendants' });
    expect(dialog).toContainElement(choice);
    const confirm = screen.getAllByRole('button', { name: 'Delete level' }).at(-1)!;
    expect(choice.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('returns focus to the given element when opened from somewhere that is gone', async () => {
    function FromMenu() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Button id="row-menu">Actions for Category</Button>
          <Button onClick={() => setOpen(true)}>Open</Button>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Delete level Category?"
            description="It will be deleted."
            confirmLabel="Delete level"
            returnFocus={document.getElementById('row-menu')}
            onConfirm={vi.fn()}
          />
        </>
      );
    }
    render(<FromMenu />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Category' })).toHaveFocus(),
    );
  });

  it('traps focus inside the dialog', async () => {
    render(<WithTrigger />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete level' }));
    const dialog = await screen.findByRole('alertdialog');
    for (let step = 0; step < 4; step += 1) {
      await user.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
  });

  it('cancels with Esc and returns focus to the trigger', async () => {
    const onConfirm = vi.fn();
    render(<WithTrigger onConfirm={onConfirm} />);
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Delete level' });
    await user.click(trigger);
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(trigger).toHaveFocus();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('stays open while pending, disables both buttons and ignores Esc', async () => {
    const onConfirm = vi.fn();
    render(<Controlled onConfirm={onConfirm} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete cube' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete cube' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(screen.getByText('open')).toBeInTheDocument();
  });

  it('shows a blocking-data alert and keeps confirm disabled while blocked', async () => {
    render(
      <WithTrigger
        blocked
        alert={
          <Alert variant="destructive">
            <AlertTitle>Remove the 12,400 values of Units first.</AlertTitle>
          </Alert>
        }
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete level' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Remove the 12,400 values of Units first.',
    );
    expect(screen.getAllByRole('button', { name: 'Delete level' }).at(-1)).toBeDisabled();
  });

  it('uses the default button for actions that are wide-reaching but not destructive', async () => {
    render(<WithTrigger destructive={false} confirmLabel="Regenerate time" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete level' }));
    const confirm = await screen.findByRole('button', { name: 'Regenerate time' });
    expect(confirm).toHaveClass('bg-primary');
    expect(confirm).not.toHaveClass('bg-destructive');
  });
});
