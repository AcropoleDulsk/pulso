import { StrictMode, type ComponentType, type PropsWithChildren, type ReactElement } from 'react';
import { render as rtlRender, type RenderOptions, type RenderResult } from '@testing-library/react';

export * from '@testing-library/react';

/**
 * Renders UI wrapped in React <StrictMode> by default so integration tests
 * match src/main.tsx and catch cleanup/double-mount races during TDD.
 */
export function render(ui: ReactElement, options?: RenderOptions): RenderResult {
  const CallerWrapper = options?.wrapper as ComponentType<PropsWithChildren> | undefined;

  function StrictWrapper({ children }: PropsWithChildren) {
    return (
      <StrictMode>
        {CallerWrapper ? <CallerWrapper>{children}</CallerWrapper> : children}
      </StrictMode>
    );
  }

  return rtlRender(ui, {
    ...options,
    wrapper: StrictWrapper,
  });
}
