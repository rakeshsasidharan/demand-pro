import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ReasonForm, type ReasonFormProps } from './reason_form';

const REASONS = [
  { code: 'PROMO', name: 'Promotion' },
  { code: 'LATE', name: 'Late order' },
];

function mount(props: Partial<ReasonFormProps> = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <ReasonForm
      title="Reason for this change"
      reasons={REASONS}
      required
      confirmLabel="Save edit"
      onConfirm={onConfirm}
      onCancel={onCancel}
      {...props}
    />,
  );
  return { onConfirm, onCancel, user: userEvent.setup() };
}

async function choose(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('combobox', { name: /Reason/ }));
  await user.click(await screen.findByRole('option', { name }));
}

describe('ReasonForm', () => {
  it('does not confirm a required reason that was not chosen, and says so', async () => {
    const { user, onConfirm } = mount({ description: 'a reason is required for changes of 10%' });
    expect(screen.getByText('a reason is required for changes of 10%')).toBeInTheDocument();
    expect(screen.getByText('Reason')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save edit' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Choose a reason to save this edit.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Reason/ })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    // Choosing one clears the message.
    await choose(user, 'Promotion');
    expect(screen.queryByText('Choose a reason to save this edit.')).toBeNull();
  });

  it('confirms the chosen reason with a trimmed note', async () => {
    const { user, onConfirm } = mount();
    await choose(user, 'Late order');
    await user.type(screen.getByRole('textbox', { name: /Note/ }), '  Customer pull-in ');
    await user.click(screen.getByRole('button', { name: 'Save edit' }));
    expect(onConfirm).toHaveBeenCalledWith({ reasonCode: 'LATE', note: 'Customer pull-in' });
  });

  it('confirms with Enter in the note, and keeps Shift+Enter for a new line', async () => {
    const { user, onConfirm } = mount();
    await choose(user, 'Promotion');
    const note = screen.getByRole('textbox', { name: /Note/ });
    await user.click(note);
    await user.keyboard('first{Shift>}{Enter}{/Shift}second');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(note).toHaveValue('first\nsecond');
    await user.keyboard('{Enter}');
    expect(onConfirm).toHaveBeenCalledWith({ reasonCode: 'PROMO', note: 'first\nsecond' });
  });

  it('does not confirm with Enter while a required reason is missing', async () => {
    const { user, onConfirm } = mount();
    await user.click(screen.getByRole('textbox', { name: /Note/ }));
    await user.keyboard('{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Choose a reason to save this edit.')).toBeInTheDocument();
  });

  it('lets an optional reason be skipped, with or without a note', async () => {
    const { user, onConfirm } = mount({ required: false });
    expect(screen.getByText('Reason (optional)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save edit' }));
    expect(onConfirm).toHaveBeenLastCalledWith({});
    await user.type(screen.getByRole('textbox', { name: /Note/ }), 'Just a note');
    await user.click(screen.getByRole('button', { name: 'Save edit' }));
    expect(onConfirm).toHaveBeenLastCalledWith({ note: 'Just a note' });
  });

  it('preselects the reason used last', async () => {
    const { user, onConfirm } = mount({ initialCode: 'LATE' });
    expect(screen.getByRole('combobox', { name: /Reason/ })).toHaveTextContent('Late order');
    await user.click(screen.getByRole('button', { name: 'Save edit' }));
    expect(onConfirm).toHaveBeenCalledWith({ reasonCode: 'LATE' });
  });

  it('cancels with the Cancel button', async () => {
    const { user, onCancel, onConfirm } = mount();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('limits the note to 500 characters and counts them', async () => {
    const { user } = mount();
    const note = screen.getByRole('textbox', { name: /Note/ });
    expect(note).toHaveAttribute('maxlength', '500');
    await user.click(note);
    await user.paste('x'.repeat(600));
    expect((note as HTMLTextAreaElement).value).toHaveLength(500);
    expect(screen.getByText(/500 \/ 500/)).toBeInTheDocument();
  });

  it('shows a skeleton while the reasons load and the error when they could not be', () => {
    mount({ reasons: undefined });
    expect(screen.getByLabelText('Loading reasons')).toBeInTheDocument();
  });

  it('says so when the reasons could not be loaded', () => {
    mount({ reasons: undefined, loadError: 'The reasons could not be loaded. Try again.' });
    expect(screen.getByText('The reasons could not be loaded. Try again.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Reason/ })).toBeDisabled();
  });

  it('tells the user to ask an administrator when no reason code is active', () => {
    mount({ reasons: [] });
    expect(screen.getByText(/No reason codes are active/)).toBeInTheDocument();
  });
});
