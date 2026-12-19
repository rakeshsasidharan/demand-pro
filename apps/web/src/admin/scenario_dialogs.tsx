import {
  CreateScenarioSchema,
  type CopyScenario,
  type CreateScenario,
  type ReadScenario,
  type UpdateScenario,
} from '@demandpro/domain';
import { useId } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { MutationError } from './blocking_errors';
import { returnFocusTo } from './dimension_dialogs';
import { TextField } from './form_fields';
import { useAdminMutation } from './use_admin_mutation';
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

/** Code and name, as the new, copy and rename dialogs ask for them. */
export const ScenarioFormSchema = z.object({
  code: CreateScenarioSchema.shape.code,
  name: CreateScenarioSchema.shape.name,
});
type ScenarioForm = z.input<typeof ScenarioFormSchema>;

interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** For a dialog opened from a row's menu: the `⋯` button that gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

/** The fields and buttons the three scenario dialogs share. */
function ScenarioFormBody({
  title,
  description,
  submitLabel,
  defaults,
  error,
  pending,
  onSubmit,
}: {
  readonly title: string;
  readonly description: string;
  readonly submitLabel: string;
  readonly defaults: ScenarioForm;
  readonly error: unknown;
  readonly pending: boolean;
  readonly onSubmit: (body: CreateScenario) => void;
}) {
  const id = useId();
  const form = useForm<ScenarioForm, unknown, CreateScenario>({
    resolver: zodResolver(ScenarioFormSchema),
    mode: 'onBlur',
    defaultValues: defaults,
  });
  const submit = form.handleSubmit(onSubmit);
  return (
    <form id={id} onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <MutationError error={error} />
      <FieldGroup className="gap-4">
        <TextField
          control={form.control}
          name="code"
          label="Scenario code"
          description="A stable, unique code, such as baseline."
        />
        <TextField control={form.control} name="name" label="Scenario name" />
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? <Spinner aria-hidden="true" /> : null}
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** "New scenario" (UI spec §10.5): code and name in a `Dialog`. */
export function NewScenarioDialog({ open, onOpenChange }: DialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <NewScenarioBody onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function NewScenarioBody({ onClose }: { onClose: () => void }) {
  const endpoints = useEndpoints();
  const create = useAdminMutation((body: CreateScenario) => endpoints.admin.createScenario(body), {
    onSuccess: onClose,
  });
  return (
    <ScenarioFormBody
      title="New scenario"
      description="A scenario holds its own values. Start empty, or copy an existing scenario instead."
      submitLabel="Create scenario"
      defaults={{ code: '', name: '' }}
      error={create.error}
      pending={create.isPending}
      onSubmit={(body) =>
        create.mutate(body, { onSuccess: () => toast.success(`Scenario ${body.name} created`) })
      }
    />
  );
}

/** "Copy <scenario>": a new scenario that starts with the values of `source`. */
export function CopyScenarioDialog({
  source,
  open,
  onOpenChange,
  returnFocus,
}: DialogProps & { readonly source: ReadScenario }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <CopyScenarioBody source={source} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function CopyScenarioBody({ source, onClose }: { source: ReadScenario; onClose: () => void }) {
  const endpoints = useEndpoints();
  const copy = useAdminMutation(
    (body: CopyScenario) => endpoints.admin.copyScenario(source.id, body),
    { onSuccess: onClose },
  );
  return (
    <ScenarioFormBody
      title={`Copy ${source.name}`}
      description={`The copy starts with exactly the values of ${source.name}. Later edits do not affect either one.`}
      submitLabel="Create copy"
      defaults={{ code: '', name: '' }}
      error={copy.error}
      pending={copy.isPending}
      onSubmit={(body) =>
        copy.mutate(body, {
          onSuccess: () =>
            toast.success(`Scenario ${body.name} created with the values of ${source.name}`),
        })
      }
    />
  );
}

/** "Rename <scenario>" (UI spec §10.6): its name and code in a `Dialog`. */
export function RenameScenarioDialog({
  scenario,
  open,
  onOpenChange,
  returnFocus,
}: DialogProps & { readonly scenario: ReadScenario }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <RenameScenarioBody scenario={scenario} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameScenarioBody({
  scenario,
  onClose,
}: {
  scenario: ReadScenario;
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const update = useAdminMutation(
    (body: UpdateScenario) => endpoints.admin.updateScenario(scenario.id, body),
    { onSuccess: onClose },
  );
  return (
    <ScenarioFormBody
      title={`Rename ${scenario.name}`}
      description="Values and worksheets keep using the scenario."
      submitLabel="Rename scenario"
      defaults={{ code: scenario.code, name: scenario.name }}
      error={update.error}
      pending={update.isPending}
      onSubmit={(body) => {
        // Only what changed is sent; nothing changed means nothing to save.
        const changes: UpdateScenario = {
          ...(body.name === scenario.name ? {} : { name: body.name }),
          ...(body.code === scenario.code ? {} : { code: body.code }),
        };
        if (Object.keys(changes).length === 0) {
          onClose();
        } else {
          update.mutate(changes);
        }
      }}
    />
  );
}
