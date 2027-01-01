/** "1 attribute", "1,240 main items". */
export function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

/** Gives focus back to `target` on close, when the element that opened the dialog is gone. */
export function returnFocusTo(target: HTMLElement | null | undefined) {
  return (event: Event): void => {
    if (target?.isConnected === true) {
      event.preventDefault();
      target.focus();
    }
  };
}
