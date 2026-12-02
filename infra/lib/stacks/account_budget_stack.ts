import { Annotations, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import type { Construct } from 'constructs';
import { ACCOUNT_BUDGET_USD, type InfraSettings } from '../config';
import { budgetNotifications } from './observability_stack';

export interface AccountBudgetStackProps extends StackProps {
  readonly settings: InfraSettings;
}

/**
 * Account-wide cost alert at USD 50 (tech spec §15.6). It is shared by all environments, so
 * it lives in its own stack rather than in any one environment's ObservabilityStack.
 */
export class AccountBudgetStack extends Stack {
  public constructor(scope: Construct, id: string, props: AccountBudgetStackProps) {
    super(scope, id, props);
    const { alertEmail } = props.settings;
    if (alertEmail === undefined) {
      Annotations.of(this).addWarningV2(
        'demandpro:budget-skipped',
        'No alertEmail configured: the account budget was not created.',
      );
      return;
    }
    new CfnBudget(this, 'AccountBudget', {
      budget: {
        budgetName: 'demandpro-account-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: ACCOUNT_BUDGET_USD, unit: 'USD' },
      },
      notificationsWithSubscribers: budgetNotifications(alertEmail),
    });
  }
}
