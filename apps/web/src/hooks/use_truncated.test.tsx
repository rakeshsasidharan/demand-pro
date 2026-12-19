import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTruncated } from './use_truncated';

function Probe() {
  const [ref, truncated] = useTruncated<HTMLSpanElement>();
  return (
    <span ref={ref} data-testid="text">
      {truncated ? 'cut off' : 'fits'}
    </span>
  );
}

const size = (scroll: number, client: number) => {
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get: () => scroll,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => client,
  });
};

describe('useTruncated', () => {
  let observers: Array<{ callback: () => void; disconnected: boolean }> = [];
  beforeEach(() => {
    observers = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly entry: { callback: () => void; disconnected: boolean };
        constructor(callback: () => void) {
          this.entry = { callback, disconnected: false };
          observers.push(this.entry);
        }
        observe(): void {}
        disconnect(): void {
          this.entry.disconnected = true;
        }
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
  });

  it('is true when the text is wider than its box, and follows resizes', () => {
    size(200, 100);
    render(<Probe />);
    expect(screen.getByTestId('text')).toHaveTextContent('cut off');
    size(100, 100);
    act(() => observers[0]?.callback());
    expect(screen.getByTestId('text')).toHaveTextContent('fits');
  });

  it('stops observing when the element goes away', () => {
    size(100, 100);
    const { unmount } = render(<Probe />);
    unmount();
    expect(observers[0]?.disconnected).toBe(true);
  });

  it('measures once where there is no ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    size(200, 100);
    render(<Probe />);
    expect(screen.getByTestId('text')).toHaveTextContent('cut off');
  });
});
