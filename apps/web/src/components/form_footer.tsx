import { Button } from '@/components/ui/button';
import { CardFooter } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';

export interface FormFooterProps {
  /** A specific verb: "Create dimension", "Save level", never "Submit" or "OK". */
  readonly submitLabel: string;
  /** While the form saves, both buttons are disabled and submit shows a spinner. */
  readonly pending?: boolean;
  /** Keeps submit disabled while the form cannot be saved, for example until it is valid. */
  readonly submitDisabled?: boolean;
  readonly onCancel?: () => void;
  /** The id of the form the submit button belongs to, when the footer sits outside it. */
  readonly form?: string;
  /** `card` ends a form inside a `Card`; `sticky` keeps the actions visible on long forms. */
  readonly variant?: 'card' | 'sticky';
  /** The sticky bar says "Unsaved changes" while the form is dirty. */
  readonly dirty?: boolean;
}

/**
 * The actions at the end of a form (UI spec §10.5): `outline` Cancel, then the primary submit,
 * right-aligned. In a `Card` it is the `CardFooter`; long forms use the sticky bar.
 */
export function FormFooter({
  submitLabel,
  pending = false,
  submitDisabled = false,
  onCancel,
  form,
  variant = 'card',
  dirty = false,
}: FormFooterProps) {
  const actions = (
    <>
      {onCancel === undefined ? null : (
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      )}
      <Button type="submit" form={form} disabled={pending || submitDisabled}>
        {pending ? <Spinner aria-hidden="true" /> : null}
        {submitLabel}
      </Button>
    </>
  );
  if (variant === 'sticky') {
    return (
      <div
        data-slot="form-footer"
        className="sticky bottom-0 flex items-center justify-end gap-2 border-t bg-background/95 py-4 backdrop-blur"
      >
        {dirty ? <p className="mr-auto text-sm text-muted-foreground">Unsaved changes</p> : null}
        {actions}
      </div>
    );
  }
  return (
    <CardFooter data-slot="form-footer" className="justify-end gap-2">
      {actions}
    </CardFooter>
  );
}
