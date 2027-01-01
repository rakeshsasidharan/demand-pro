import {
  CreateOverrideReasonSchema,
  type OverrideReason,
  type UpdateOverrideReason,
} from '@demandpro/domain';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { MutationError } from './blocking_errors';
import { returnFocusTo } from './dialog_helpers';
import { TextField } from './form_fields';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FieldGroup } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { zodResolver } from '@/lib/zod_resolver';

/** The query that holds the reason codes of the admin page. */
export const REASONS_KEY = ['override-reasons'] as const;

/** Changes one reason code or adds one, then refreshes the list. */
export function useReasonMutation<TVariables>(
  run: (variables: TVariables) => Promise<unknown>,
  onSuccess?: () => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: REASONS_KEY });
      onSuccess?.();
    },
  });
}

const NewReasonSchema = z.object({
  code: CreateOverrideReasonSchema.shape.code,
  name: CreateOverrideReasonSchema.shape.name,
});
const RenameReasonSchema = z.object({ name: CreateOverrideReasonSchema.shape.name });

interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** For a dialog opened from a row's menu: the `⋯` button that gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

/** "New reason code" (UI spec §10.5): code and name in a `Dialog`; it lands at the end of the list. */
export function NewReasonDialog({
  open,
  onOpenChange,
  sortOrder,
}: DialogProps & { readonly sortOrder: number }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <NewReasonBody sortOrder={sortOrder} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function NewReasonBody({ sortOrder, onClose }: { sortOrder: number; onClose: () => void }) {
  const id = useId();
  const endpoints = useEndpoints();
  const create = useReasonMutation(
    (body: { code: string; name: string }) =>
      endpoints.admin.createOverrideReason({ ...body, sortOrder }),
    onClose,
  );
  const form = useForm<z.input<typeof NewReasonSchema>, unknown, z.output<typeof NewReasonSchema>>({
    resolver: zodResolver(NewReasonSchema),
    mode: 'onBlur',
    defaultValues: { code: '', name: '' },
  });
  const submit = form.handleSubmit((body) =>
    create.mutate(body, { onSuccess: () => toast.success(`Reason code ${body.name} added`) }),
  );
  return (
    <form id={id} onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New reason code</DialogTitle>
        <DialogDescription>
          Planners pick a reason when an override needs one. The code never changes; the name can be
          renamed later.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={create.error} />
      <FieldGroup className="gap-4">
        <TextField
          control={form.control}
          name="code"
          label="Reason code"
          description="Letters, digits, dots, dashes and underscores, such as PROMO."
        />
        <TextField control={form.control} name="name" label="Reason name" />
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={create.isPending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? <Spinner aria-hidden="true" /> : null}
          Add reason code
        </Button>
      </DialogFooter>
    </form>
  );
}

/** "Rename <reason>" (UI spec §10.6): the name in a `Dialog`; the code stays. */
export function RenameReasonDialog({
  reason,
  open,
  onOpenChange,
  returnFocus,
}: DialogProps & { readonly reason: OverrideReason }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <RenameReasonBody reason={reason} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameReasonBody({ reason, onClose }: { reason: OverrideReason; onClose: () => void }) {
  const id = useId();
  const endpoints = useEndpoints();
  const update = useReasonMutation(
    (body: UpdateOverrideReason) => endpoints.admin.updateOverrideReason(reason.id, body),
    onClose,
  );
  const form = useForm<
    z.input<typeof RenameReasonSchema>,
    unknown,
    z.output<typeof RenameReasonSchema>
  >({
    resolver: zodResolver(RenameReasonSchema),
    mode: 'onBlur',
    defaultValues: { name: reason.name },
  });
  const submit = form.handleSubmit((body) =>
    update.mutate(body, { onSuccess: () => toast.success(`Reason code renamed to ${body.name}`) }),
  );
  return (
    <form id={id} onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Rename reason code {reason.code}</DialogTitle>
        <DialogDescription>
          Edits already made keep the reason; they show the new name in their history.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={update.error} />
      <FieldGroup className="gap-4">
        <TextField control={form.control} name="name" label="Reason name" />
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={update.isPending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={update.isPending}>
          {update.isPending ? <Spinner aria-hidden="true" /> : null}
          Save name
        </Button>
      </DialogFooter>
    </form>
  );
}
