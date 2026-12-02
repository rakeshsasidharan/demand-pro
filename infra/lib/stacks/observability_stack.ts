import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { namePrefix, type EnvironmentConfig, type InfraSettings } from '../config';

export interface ObservabilityStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly settings: InfraSettings;
}

/**
 * Wiring for #41 (dashboard, alarms and budgets). This issue provides the environment's
 * alert topic, which #41's alarms and budgets publish to. An SNS topic has no idle charge.
 */
export class ObservabilityStack extends Stack {
  public readonly alertTopic: Topic;

  public constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    this.alertTopic = new Topic(this, 'AlertTopic', {
      topicName: `${namePrefix(props.environment.name)}alerts`,
      displayName: `DemandPro ${props.environment.name} alerts`,
      enforceSSL: true,
    });
    if (props.settings.alertEmail !== undefined) {
      this.alertTopic.addSubscription(new EmailSubscription(props.settings.alertEmail));
    }
    new CfnOutput(this, 'AlertTopicArn', { value: this.alertTopic.topicArn });
  }
}
