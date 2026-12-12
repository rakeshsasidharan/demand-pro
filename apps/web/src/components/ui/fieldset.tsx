import type * as React from 'react';
import { cn } from '@/lib/utils';

function Fieldset({ className, ...props }: React.ComponentProps<'fieldset'>) {
  return (
    <fieldset
      data-slot="fieldset"
      className={cn('grid gap-2 rounded-lg border p-3', className)}
      {...props}
    />
  );
}

function Legend({ className, ...props }: React.ComponentProps<'legend'>) {
  return (
    <legend data-slot="legend" className={cn('px-1 text-sm font-medium', className)} {...props} />
  );
}

export { Fieldset, Legend };
