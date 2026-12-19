/**
 * shadcn's class-name helper: joins class names and resolves Tailwind conflicts. The registry
 * components import it from the `cn` package (shadcn's drop-in replacement for clsx +
 * tailwind-merge); this re-export keeps `@/lib/utils` working for the rest of the app.
 */
export { cn } from 'cn';
