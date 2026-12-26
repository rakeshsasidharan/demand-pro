import { type Duration, RemovalPolicy } from 'aws-cdk-lib';
import type { ISecurityGroup, IVpc } from 'aws-cdk-lib/aws-ec2';
import { SubnetType } from 'aws-cdk-lib/aws-ec2';
import { ManagedPolicy, Role, ServicePrincipal, type PolicyStatement } from 'aws-cdk-lib/aws-iam';
import {
  Alias,
  Architecture,
  Code,
  Function as LambdaFunction,
  Runtime,
  Version,
  Tracing,
} from 'aws-cdk-lib/aws-lambda';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { LAMBDA_MAX_MEMORY_MB, namePrefix, type EnvironmentName } from '../config';

export const LIVE_ALIAS_NAME = 'live';

export interface DemandProFunctionProps {
  readonly environmentName: EnvironmentName;
  /** Short function name, e.g. `api`. The physical name is `demandpro-<env>-<name>`. */
  readonly functionName: string;
  /** Directory holding the esbuild output, with the entry point at `<directory>/index.mjs`. */
  readonly codeDirectory: string;
  /** At most `LAMBDA_MAX_MEMORY_MB` (3008), the account limit (#84). */
  readonly memoryMb: number;
  readonly timeout: Duration;
  /** Caps both the worst-case Lambda spend and the number of Aurora connections (§15.5). */
  readonly reservedConcurrency: number;
  readonly logRetention: RetentionDays;
  readonly environment?: Record<string, string>;
  /** Runs the function in the VPC's isolated subnets. Omit for functions outside the VPC. */
  readonly vpc?: { readonly vpc: IVpc; readonly securityGroup: ISecurityGroup };
  /** Statements for this environment's own resources. Keep them least-privilege. */
  readonly policyStatements?: readonly PolicyStatement[];
  /**
   * Version the `live` alias keeps pointing at. The deploy pipeline (#38) passes the alias's
   * current version, so `cdk deploy` updates the code but never moves traffic; the pipeline
   * shifts the alias after the database migration succeeded. Omit it to point the alias at the
   * version CDK publishes for the current code (a first deploy).
   */
  readonly pinnedLiveVersion?: string | undefined;
  /** Whether stack deletion keeps the log group. */
  readonly retainLogs?: boolean;
}

/**
 * A DemandPro Lambda: Node.js 22 on ARM64, an environment-prefixed name, its own IAM role
 * scoped to the environment, a log group with the environment's retention, reserved
 * concurrency and a `live` alias. #39 (auth), #40 (import) and #43 (snapshot) add their
 * functions through this construct, so every function is configured the same way (§15.8).
 */
export class DemandProFunction extends Construct {
  public readonly function: LambdaFunction;
  public readonly alias: Alias;
  public readonly role: Role;

  public constructor(scope: Construct, id: string, props: DemandProFunctionProps) {
    super(scope, id);
    const physicalName = `${namePrefix(props.environmentName)}${props.functionName}`;
    if (
      !Number.isInteger(props.memoryMb) ||
      props.memoryMb < 128 ||
      props.memoryMb > LAMBDA_MAX_MEMORY_MB
    ) {
      throw new Error(
        `${physicalName}: memoryMb ${props.memoryMb} must be a whole number from 128 to ${LAMBDA_MAX_MEMORY_MB}, the account's Lambda memory limit (#84).`,
      );
    }

    this.role = new Role(this, 'Role', {
      roleName: `${physicalName}-role`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      description: `Execution role of ${physicalName}`,
    });
    for (const statement of props.policyStatements ?? []) {
      this.role.addToPolicy(statement);
    }
    if (props.vpc !== undefined) {
      // ENI management for in-VPC functions. This managed policy is the AWS-documented
      // minimum for VPC access and its ec2 actions cannot be narrowed to resources.
      this.role.addManagedPolicy(
        ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
      );
    }

    const logGroup = new LogGroup(this, 'LogGroup', {
      logGroupName: `/aws/lambda/${physicalName}`,
      retention: props.logRetention,
      removalPolicy: props.retainLogs === true ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    logGroup.grantWrite(this.role);

    this.function = new LambdaFunction(this, 'Function', {
      functionName: physicalName,
      runtime: Runtime.NODEJS_22_X,
      architecture: Architecture.ARM_64,
      handler: 'index.handler',
      code: Code.fromAsset(props.codeDirectory),
      memorySize: props.memoryMb,
      timeout: props.timeout,
      reservedConcurrentExecutions: props.reservedConcurrency,
      role: this.role,
      logGroup,
      tracing: Tracing.DISABLED,
      // The first deploy points `live` at this version; the next one pins `live` (`liveVersions`)
      // and drops it from the template. Deleting it would fail while `live` still uses it, and
      // CloudFormation retries that for 30 minutes (#189). The pipeline prunes old versions.
      currentVersionOptions: { removalPolicy: RemovalPolicy.RETAIN },
      environment: {
        NODE_ENV: 'production',
        DEMANDPRO_ENVIRONMENT: props.environmentName,
        // Lets Node.js reuse TCP connections without per-call configuration.
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
        ...props.environment,
      },
      ...(props.vpc === undefined
        ? {}
        : {
            vpc: props.vpc.vpc,
            vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
            securityGroups: [props.vpc.securityGroup],
          }),
    });

    // Without a pin the alias points at the version published for the current code. With one
    // (every deploy after the first) it stays where the pipeline last put it, so a failed
    // migration leaves traffic on the old code (§15.9). No provisioned concurrency is
    // configured: it would bill while idle (§15.5).
    this.alias = new Alias(this, 'LiveAlias', {
      aliasName: LIVE_ALIAS_NAME,
      version:
        props.pinnedLiveVersion === undefined
          ? this.function.currentVersion
          : // Same FunctionName reference as the unpinned alias, so switching between the two
            // updates the alias in place instead of replacing it (a replacement would drop it).
            Version.fromVersionAttributes(this, 'PinnedLiveVersion', {
              lambda: this.function,
              version: props.pinnedLiveVersion,
            }),
    });
  }
}
