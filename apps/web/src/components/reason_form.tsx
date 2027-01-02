import { MAX_NOTE_LENGTH } from '@demandpro/domain';
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Kbd } from '@/components/ui/kbd';
import { PopoverDescription, PopoverHeader, PopoverTitle } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import type { ReasonAnswer, ReasonChoice } from '../worksheet/cell_editor';

export interface ReasonFormProps {
  /** What the reason is for, for example "Reason for this change". */
  readonly title: string;
  /** The server's explanation when it asked for the reason, for example "a reason is required for changes of 10% or more". */
  readonly description?: string | undefined;
  /** The active reason codes, or `undefined` while they load. */
  readonly reasons: readonly ReasonChoice[] | undefined;
  /** Why the reason codes could not be loaded. */
  readonly loadError?: string | undefined;
  /** The reason the user chose last, picked again by default. */
  readonly initialCode?: string | undefined;
  /** Without a reason the edit cannot be saved; otherwise the reason is optional. */
  readonly required: boolean;
  /** The label of the confirm button, for example "Save edit". */
  readonly confirmLabel: string;
  onConfirm(answer: ReasonAnswer): void;
  onCancel(): void;
}

/**
 * The body of the reason popover (UI spec §5.2): a reason `Select` over the active reason codes
 * and an optional note of at most 500 characters. Enter in the note confirms and Esc cancels.
 * When a reason is required, confirming without one says so and keeps the form open.
 */
export function ReasonForm({
  title,
  description,
  reasons,
  loadError,
  initialCode,
  required,
  confirmLabel,
  onConfirm,
  onCancel,
}: ReasonFormProps) {
  const id = useId();
  const [code, setCode] = useState<string | undefined>(initialCode);
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const chose = useRef(false);

  const confirm = () => {
    if (code === undefined && required) {
      setMissing(true);
      return;
    }
    const trimmed = note.trim();
    onConfirm({
      ...(code === undefined ? {} : { reasonCode: code }),
      ...(trimmed === '' ? {} : { note: trimmed }),
    });
  };

  return (
    <div className="grid gap-3">
      <PopoverHeader>
        <PopoverTitle>{title}</PopoverTitle>
        {description === undefined ? null : <PopoverDescription>{description}</PopoverDescription>}
      </PopoverHeader>
      <FieldGroup className="gap-3">
        <Field data-invalid={missing}>
          <FieldLabel htmlFor={`${id}-reason`}>Reason{required ? '' : ' (optional)'}</FieldLabel>
          {reasons === undefined && loadError === undefined ? (
            <Skeleton className="h-8 w-full" aria-label="Loading reasons" />
          ) : (
            <Select
              value={code ?? ''}
              onValueChange={(next) => {
                setCode(next);
                setMissing(false);
                chose.current = true;
              }}
            >
              <SelectTrigger
                id={`${id}-reason`}
                className="w-full"
                aria-invalid={missing}
                disabled={reasons === undefined || reasons.length === 0}
              >
                <SelectValue placeholder="Choose a reason" />
              </SelectTrigger>
              <SelectContent
                onCloseAutoFocus={(event) => {
                  // Enter in the note confirms, so after a choice the keyboard moves on to it.
                  if (chose.current) {
                    chose.current = false;
                    event.preventDefault();
                    noteRef.current?.focus();
                  }
                }}
              >
                {(reasons ?? []).map((reason) => (
                  <SelectItem key={reason.code} value={reason.code}>
                    {reason.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {loadError === undefined ? null : <FieldError>{loadError}</FieldError>}
          {reasons !== undefined && reasons.length === 0 ? (
            <FieldError>
              No reason codes are active. Ask an administrator to add one under Admin › Reason
              codes.
            </FieldError>
          ) : null}
          {missing ? <FieldError>Choose a reason to save this edit.</FieldError> : null}
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-note`}>Note (optional)</FieldLabel>
          <Textarea
            id={`${id}-note`}
            ref={noteRef}
            value={note}
            maxLength={MAX_NOTE_LENGTH}
            rows={3}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                confirm();
              }
            }}
          />
          <FieldDescription>
            {note.length} / {MAX_NOTE_LENGTH}. <Kbd>Enter</Kbd> saves, <Kbd>Shift</Kbd>+
            <Kbd>Enter</Kbd> adds a line, <Kbd>Esc</Kbd> cancels.
          </FieldDescription>
        </Field>
      </FieldGroup>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={confirm}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
