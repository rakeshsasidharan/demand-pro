import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { attributeSetup as setup } from '../worksheet/attribute_test_support';
import { ScenarioSelect } from './scenario_select';

async function choose(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: label }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('ScenarioSelect', () => {
  const scenarios = [
    { id: 's-plan', name: 'Plan' },
    { id: 's-upside', name: 'Upside' },
  ];

  it('is hidden when there is only one scenario (D7)', () => {
    const world = setup();
    const { container } = render(
      <ScenarioSelect
        controller={world.controller}
        store={world.store}
        scenarios={scenarios.slice(0, 1)}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('switches the scenario of the view when there is more than one', async () => {
    const user = userEvent.setup();
    const world = setup();
    world.store.getState().setScenario('s-plan');
    const { rowExpansion, timeExpansion, filter } = world.store.getState();
    render(
      <ScenarioSelect controller={world.controller} store={world.store} scenarios={scenarios} />,
    );
    expect(screen.getByRole('combobox', { name: 'Scenario' })).toHaveTextContent('Plan');
    await choose(user, 'Scenario', 'Upside');
    expect(world.store.getState().scenarioId).toBe('s-upside');
    expect(world.controller.getViewModel().scenarioId).toBe('s-upside');
    expect(world.store.getState().rowExpansion).toBe(rowExpansion);
    expect(world.store.getState().timeExpansion).toBe(timeExpansion);
    expect(world.store.getState().filter).toBe(filter);
  });
});
