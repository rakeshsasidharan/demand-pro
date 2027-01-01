import { useStore } from 'zustand';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { ScenarioOption } from '../worksheet/runtime';
import type { AttributeWorksheetController } from '../worksheet/attribute_worksheet_controller';
import type { AttributeWorksheetStore } from '../worksheet/attribute_worksheet_store';

export interface ScenarioSelectProps {
  readonly controller: AttributeWorksheetController;
  readonly store: AttributeWorksheetStore;
  readonly scenarios: readonly ScenarioOption[];
}

/**
 * The scenario selector for the top bar (UI spec §4.1), since it changes every value on the
 * page. Shown only when there is more than one scenario to choose from (D7).
 */
export function ScenarioSelect({ controller, store, scenarios }: ScenarioSelectProps) {
  const scenarioId = useStore(store, (state) => state.scenarioId);
  if (scenarios.length < 2) {
    return null;
  }
  return (
    <Select value={scenarioId ?? ''} onValueChange={(value) => controller.setScenario(value)}>
      <SelectTrigger size="sm" aria-label="Scenario">
        <SelectValue placeholder="Scenario" />
      </SelectTrigger>
      <SelectContent>
        {scenarios.map((scenario) => (
          <SelectItem key={scenario.id} value={scenario.id}>
            {scenario.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
