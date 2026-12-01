import { Tags, type App, type Stack } from 'aws-cdk-lib';
import {
  APP_REGION,
  CERT_REGION,
  ENVIRONMENT_NAMES,
  ENVIRONMENT_TAG,
  environmentConfig,
  stackName,
  type EnvironmentName,
  type InfraSettings,
} from './config';
import { AppStack } from './stacks/app_stack';
import { CertStack } from './stacks/cert_stack';
import { DataStack } from './stacks/data_stack';
import { DeployAccessStack } from './stacks/deploy_access_stack';
import { NetworkStack } from './stacks/network_stack';
import { ObservabilityStack } from './stacks/observability_stack';

export interface EnvironmentStacks {
  readonly cert: CertStack;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly app: AppStack;
  readonly observability: ObservabilityStack;
}

export interface DemandProStacks {
  readonly deployAccess: DeployAccessStack;
  readonly environments: Record<EnvironmentName, EnvironmentStacks>;
}

function tagStack(stack: Stack, value: string): void {
  Tags.of(stack).add(ENVIRONMENT_TAG, value);
}

/** Builds the shared stack and the per-environment stacks for dev, staging and prod. */
export function buildDemandProApp(app: App, settings: InfraSettings): DemandProStacks {
  const appEnv = { account: settings.account, region: APP_REGION };
  const certEnv = { account: settings.account, region: CERT_REGION };

  const deployAccess = new DeployAccessStack(app, 'DemandPro-DeployAccess', {
    env: appEnv,
    settings,
    description: 'DemandPro: GitHub Actions deploy and diff roles (shared by all environments)',
  });
  tagStack(deployAccess, 'shared');

  const environments = {} as Record<EnvironmentName, EnvironmentStacks>;
  for (const name of ENVIRONMENT_NAMES) {
    const environment = environmentConfig(name, settings.appDomain);
    const common = { terminationProtection: environment.protected, crossRegionReferences: true };

    const cert = new CertStack(app, stackName(name, 'Cert'), {
      ...common,
      env: certEnv,
      environment,
      settings,
      description: `DemandPro ${name}: ACM certificate for CloudFront`,
    });
    const network = new NetworkStack(app, stackName(name, 'Network'), {
      ...common,
      env: appEnv,
      environment,
      description: `DemandPro ${name}: VPC with isolated subnets and S3 gateway endpoint`,
    });
    const data = new DataStack(app, stackName(name, 'Data'), {
      ...common,
      env: appEnv,
      environment,
      vpc: network.vpc,
      databaseSecurityGroup: network.databaseSecurityGroup,
      description: `DemandPro ${name}: Aurora Serverless v2 and S3 buckets`,
    });
    const appStack = new AppStack(app, stackName(name, 'App'), {
      ...common,
      env: appEnv,
      environment,
      settings,
      vpc: network.vpc,
      lambdaSecurityGroup: network.lambdaSecurityGroup,
      cluster: data.cluster,
      webBucket: data.webBucket,
      importsBucket: data.importsBucket,
      snapshotsBucket: data.snapshotsBucket,
      certificate: cert.certificate,
      webAclArn: cert.webAclArn,
      description: `DemandPro ${name}: Lambdas, HTTP API, CloudFront and DNS`,
    });
    const observability = new ObservabilityStack(app, stackName(name, 'Observability'), {
      ...common,
      env: appEnv,
      environment,
      settings,
      description: `DemandPro ${name}: alert topic, dashboard, alarms and budgets`,
    });

    for (const stack of [cert, network, data, appStack, observability]) {
      tagStack(stack, name);
    }
    environments[name] = { cert, network, data, app: appStack, observability };
  }

  return { deployAccess, environments };
}
