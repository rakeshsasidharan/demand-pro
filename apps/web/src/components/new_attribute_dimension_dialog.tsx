import { CreateAttributeDimensionSchema, type CreateAttributeDimension } from '@demandpro/domain';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { MutationError } from '../admin/blocking_errors';
import { TextField } from '../admin/form_fields';
import { useAdminMutation } from '../admin/use_admin_mutation';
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

export interface NewAttributeDimensionDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * "New dimension" on the attribute model (UI spec §10.10): code, name and the main item's name
 * in a `Dialog` (D27). Attributes are added on the dimension's page. On success it opens the
 * new dimension.
 */
export function NewAttributeDimensionDialog({
  open,
  onOpenChange,
}: NewAttributeDimensionDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <NewDimensionForm onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function NewDimensionForm({ onClose }: { onClose: () => void }) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const create = useAdminMutation((body: CreateAttributeDimension) =>
    endpoints.admin.createAttributeDimension(body),
  );
  const form = useForm<CreateAttributeDimension, unknown, CreateAttributeDimension>({
    resolver: zodResolver(CreateAttributeDimensionSchema),
    mode: 'onBlur',
    defaultValues: { code: '', name: '', mainItemName: '' },
  });
  const pending = create.isPending;
  const submit = form.handleSubmit((body) =>
    create.mutate(body, {
      onSuccess: (result) => {
        const created = (result as { data?: { id?: unknown } }).data?.id;
        onClose();
        if (typeof created === 'string' || typeof created === 'number') {
          void navigate(`/admin/dimensions/${encodeURIComponent(String(created))}`);
        }
      },
    }),
  );
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New dimension</DialogTitle>
        <DialogDescription>
          Name the dimension and its main item, the entries planners plan, such as Server Type.
          Attributes are added on the dimension&apos;s page.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={create.error} />
      <FieldGroup className="gap-4">
        <TextField
          control={form.control}
          name="code"
          label="Code"
          description="A stable, unique code, such as PRODUCT. It never changes."
        />
        <TextField control={form.control} name="name" label="Name" />
        <TextField
          control={form.control}
          name="mainItemName"
          label="Main item name"
          description="What one entry of the dimension is called, such as Server Type."
        />
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? <Spinner aria-hidden="true" /> : null}
          Create dimension
        </Button>
      </DialogFooter>
    </form>
  );
}
