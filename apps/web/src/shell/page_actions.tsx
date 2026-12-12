import { createContext, use, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface PageActionsContextValue {
  target: HTMLElement | null;
  setTarget: (element: HTMLElement | null) => void;
}

const PageActionsContext = createContext<PageActionsContextValue | undefined>(undefined);

export function PageActionsProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  return <PageActionsContext value={{ target, setTarget }}>{children}</PageActionsContext>;
}

/** The right-aligned slot in the top bar (UI spec 3.2). */
export function PageActionsSlot({ className }: { className?: string }) {
  const setTarget = use(PageActionsContext)?.setTarget;
  return <div ref={setTarget} className={className} data-slot="page-actions" />;
}

/** Renders its children in the top bar's actions slot, from anywhere inside a page. */
export function PageActions({ children }: { children: ReactNode }) {
  const target = use(PageActionsContext)?.target ?? null;
  return target === null ? null : createPortal(children, target);
}
