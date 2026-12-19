import { useId } from 'react';
import type * as React from 'react';
import { Controller, type Control, type FieldPath, type FieldValues } from 'react-hook-form';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native_select';
import { Switch } from '@/components/ui/switch';

interface FieldProps<T extends FieldValues> {
  readonly control: Control<T>;
  readonly name: FieldPath<T>;
  readonly label: string;
  /** One muted line under the control. */
  readonly description?: React.ReactNode;
  /** A max-width class for the whole field, such as `max-w-sm`: controls do not stretch (§10.3). */
  readonly width?: string;
  /** Names the control with `aria-label` instead of a visible label, for a row that already says what it is. */
  readonly hideLabel?: boolean;
}

type InputProps = Omit<
  React.ComponentProps<typeof Input>,
  'name' | 'value' | 'defaultValue' | 'onChange' | 'onBlur' | 'id' | 'ref'
>;

/** A labelled `Input` bound to a react-hook-form field (UI spec §10.5). */
export function TextField<T extends FieldValues>({
  control,
  name,
  label,
  description,
  hideLabel = false,
  width,
  ...input
}: FieldProps<T> & InputProps) {
  const id = useId();
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid} className={width}>
          {hideLabel ? null : <FieldLabel htmlFor={id}>{label}</FieldLabel>}
          <Input
            autoComplete="off"
            {...input}
            {...field}
            id={id}
            value={String(field.value ?? '')}
            aria-label={hideLabel ? label : undefined}
            aria-invalid={fieldState.invalid}
          />
          {description === undefined ? null : <FieldDescription>{description}</FieldDescription>}
          <FieldError errors={[fieldState.error]} />
        </Field>
      )}
    />
  );
}

type SelectProps = Omit<
  React.ComponentProps<typeof NativeSelect>,
  'name' | 'value' | 'defaultValue' | 'onChange' | 'onBlur' | 'id' | 'ref'
>;

/**
 * A labelled `NativeSelect` bound to a react-hook-form field. Options are the children. A numeric
 * field (`numeric`) reads and writes the option's value as a number; `fallback` is shown while the
 * field has no value yet.
 */
export function SelectField<T extends FieldValues>({
  control,
  name,
  label,
  description,
  hideLabel = false,
  width,
  numeric = false,
  fallback,
  onValueChange,
  children,
  ...select
}: FieldProps<T> &
  SelectProps & {
    readonly numeric?: boolean;
    readonly fallback?: string | number;
    /** Runs after the value changed, for fields that other fields depend on. */
    readonly onValueChange?: (value: string) => void;
    readonly children: React.ReactNode;
  }) {
  const id = useId();
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid} className={width}>
          {hideLabel ? null : <FieldLabel htmlFor={id}>{label}</FieldLabel>}
          <NativeSelect
            {...select}
            name={field.name}
            ref={field.ref}
            id={id}
            value={String(field.value ?? fallback ?? '')}
            aria-label={hideLabel ? label : undefined}
            aria-invalid={fieldState.invalid}
            onBlur={field.onBlur}
            onChange={(event) => {
              field.onChange(numeric ? Number(event.target.value) : event.target.value);
              onValueChange?.(event.target.value);
            }}
          >
            {children}
          </NativeSelect>
          {description === undefined ? null : <FieldDescription>{description}</FieldDescription>}
          <FieldError errors={[fieldState.error]} />
        </Field>
      )}
    />
  );
}

/** A `Checkbox` with its label beside it, bound to a boolean react-hook-form field. */
export function CheckboxField<T extends FieldValues>({
  control,
  name,
  label,
  description,
  onChecked,
}: FieldProps<T> & {
  /** Runs after the value changed, for fields that other fields depend on. */
  readonly onChecked?: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field orientation="horizontal" data-invalid={fieldState.invalid}>
          <Checkbox
            id={id}
            name={field.name}
            ref={field.ref}
            checked={field.value === true}
            aria-invalid={fieldState.invalid}
            onBlur={field.onBlur}
            onCheckedChange={(checked) => {
              field.onChange(checked === true);
              onChecked?.(checked === true);
            }}
          />
          <FieldContent>
            <FieldLabel htmlFor={id} className="font-normal">
              {label}
            </FieldLabel>
            {description === undefined ? null : <FieldDescription>{description}</FieldDescription>}
          </FieldContent>
        </Field>
      )}
    />
  );
}

/** A `Switch` with its label beside it, bound to a boolean react-hook-form field. */
export function SwitchField<T extends FieldValues>({
  control,
  name,
  label,
  description,
}: FieldProps<T>) {
  const id = useId();
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field orientation="horizontal" data-invalid={fieldState.invalid}>
          <FieldContent>
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
            {description === undefined ? null : <FieldDescription>{description}</FieldDescription>}
          </FieldContent>
          <Switch
            id={id}
            name={field.name}
            ref={field.ref}
            checked={field.value === true}
            aria-invalid={fieldState.invalid}
            onBlur={field.onBlur}
            onCheckedChange={field.onChange}
          />
        </Field>
      )}
    />
  );
}

/**
 * One option of a checkbox list: a `Checkbox` with its label and an optional description. The
 * list's value lives in a react-hook-form `Controller` around the options.
 */
export function CheckboxOption({
  label,
  description,
  checked,
  onCheckedChange,
}: {
  readonly label: string;
  readonly description?: React.ReactNode;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <Field orientation="horizontal">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      <FieldContent>
        <FieldLabel htmlFor={id} className="font-normal">
          {label}
        </FieldLabel>
        {description === undefined ? null : <FieldDescription>{description}</FieldDescription>}
      </FieldContent>
    </Field>
  );
}

/** The `Card` of one form section (UI spec §10.10): a titled card around one `FieldSet`. */
export function FormSection({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          {title}
        </CardTitle>
        {description === undefined ? null : <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent>
        {/* A fieldset is as wide as its content by default; min-w-0 lets long names truncate. */}
        <FieldSet className="min-w-0">
          <FieldLegend className="sr-only">{title}</FieldLegend>
          <FieldGroup>{children}</FieldGroup>
        </FieldSet>
      </CardContent>
    </Card>
  );
}
