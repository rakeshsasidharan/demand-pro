import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import {
  Effect,
  OpenIdConnectProvider,
  OpenIdConnectPrincipal,
  PolicyStatement,
  Role,
  type IOpenIdConnectProvider,
} from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { APP_REGION, DEPLOY_REGIONS, type InfraSettings } from '../config';

export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
export const DEPLOY_ROLE_NAME = 'demandpro-github-deploy';
export const DIFF_ROLE_NAME = 'demandpro-github-diff';

export interface DeployAccessStackProps extends StackProps {
  readonly settings: InfraSettings;
}

/**
 * Shared by all environments. Creates the two roles GitHub Actions assumes through OIDC
 * (tech spec §15.9). The account-wide GitHub OIDC provider is **imported** and never
 * created, modified or deleted here, because other projects share it.
 */
export class DeployAccessStack extends Stack {
  public readonly oidcProvider: IOpenIdConnectProvider;
  public readonly deployRole: Role;
  public readonly diffRole: Role;

  public constructor(scope: Construct, id: string, props: DeployAccessStackProps) {
    super(scope, id, props);
    const { settings } = props;
    // GitHub's subject format for this repository, e.g. the immutable
    // `repo:owner@123/repo@456`. It never contains a wildcard (validated in config).
    const subject = settings.githubSubjectPrefix;

    const providerArn =
      settings.githubOidcProviderArn ??
      `arn:${this.partition}:iam::${this.account}:oidc-provider/${GITHUB_OIDC_HOST}`;
    this.oidcProvider = OpenIdConnectProvider.fromOpenIdConnectProviderArn(
      this,
      'GitHubOidcProvider',
      providerArn,
    );

    const bootstrapRoleArns = (kinds: readonly string[]): string[] =>
      DEPLOY_REGIONS.flatMap((region) =>
        kinds.map(
          (kind) =>
            `arn:${this.partition}:iam::${this.account}:role/cdk-${settings.cdkQualifier}-${kind}-role-${this.account}-${region}`,
        ),
      );
    const demandProStackArn = `arn:${this.partition}:cloudformation:*:${this.account}:stack/DemandPro-*/*`;
    const bootstrapVersionParameter = `arn:${this.partition}:ssm:*:${this.account}:parameter/cdk-bootstrap/${settings.cdkQualifier}/version`;

    // --- Deploy role ---------------------------------------------------------------------
    this.deployRole = new Role(this, 'DeployRole', {
      roleName: DEPLOY_ROLE_NAME,
      description: 'Assumed by GitHub Actions on main and the prod environment',
      assumedBy: new OpenIdConnectPrincipal(this.oidcProvider, {
        StringEquals: { [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com' },
        StringLike: {
          [`${GITHUB_OIDC_HOST}:sub`]: [
            `${subject}:ref:refs/heads/main`,
            `${subject}:environment:prod`,
          ],
        },
      }),
    });
    // CDK deploys through the bootstrap roles, which scope what CloudFormation may change.
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'AssumeCdkBootstrapRoles',
        actions: ['sts:AssumeRole'],
        resources: bootstrapRoleArns(['deploy', 'file-publishing', 'lookup']),
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ReadBootstrapVersion',
        actions: ['ssm:GetParameter'],
        resources: [bootstrapVersionParameter],
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ReadDemandProStacks',
        actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'],
        resources: [demandProStackArn],
      }),
    );
    // The deploy reads the version of the session public key so a newly stored key reaches the
    // api Lambda (#99). Only that parameter: it holds the public half, nothing secret.
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ReadSessionPublicKeyVersion',
        actions: ['ssm:GetParameter'],
        resources: [
          `arn:${this.partition}:ssm:${APP_REGION}:${this.account}:parameter/demandpro/*/session-public-key`,
        ],
      }),
    );
    // Pipeline steps that run after the CDK deploy (#38): alias shift, web upload
    // and cache invalidation. All limited to DemandPro resources by name.
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ManageDemandProFunctions',
        actions: [
          'lambda:GetFunction',
          'lambda:PublishVersion',
          'lambda:GetAlias',
          'lambda:UpdateAlias',
          'lambda:ListVersionsByFunction',
          'lambda:ListAliases',
        ],
        resources: [
          `arn:${this.partition}:lambda:${APP_REGION}:${this.account}:function:demandpro-*`,
        ],
      }),
    );
    // Deletes old published versions after each deploy (#189). Only version-qualified ARNs
    // (`name:version`), so the role can never delete a function itself.
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'PruneDemandProFunctionVersions',
        actions: ['lambda:DeleteFunction'],
        resources: [
          `arn:${this.partition}:lambda:${APP_REGION}:${this.account}:function:demandpro-*:*`,
        ],
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'UploadWebAssets',
        actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
        resources: [`arn:${this.partition}:s3:::demandpro-*-web-${this.account}/*`],
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ListWebBuckets',
        actions: ['s3:ListBucket'],
        resources: [`arn:${this.partition}:s3:::demandpro-*-web-${this.account}`],
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'InvalidateCloudFront',
        actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetDistribution'],
        resources: [`arn:${this.partition}:cloudfront::${this.account}:distribution/*`],
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ChangeDemandProDnsRecords',
        actions: ['route53:ChangeResourceRecordSets', 'route53:ListResourceRecordSets'],
        resources: [`arn:${this.partition}:route53:::hostedzone/${settings.hostedZoneId}`],
        conditions: {
          'ForAllValues:StringLike': {
            'route53:ChangeResourceRecordSetsNormalizedRecordNames': [`*${settings.appDomain}`],
          },
        },
      }),
    );

    // The deploy converts each environment's model to attribute dimensions after the smoke test
    // (#275, tech spec 4.6). `convertToAttributeModel` reads the model head and scenario list,
    // fences the model and its scenarios in one change, and writes the new model document. So:
    // the model and scenario partitions of the log table only (leading keys, as in
    // log_access.ts), no Scan and no `dynamodb:*`, and the model document prefix of the data
    // bucket only.
    const logTableArn = `arn:${this.partition}:dynamodb:${APP_REGION}:${this.account}:table/demandpro-*-log`;
    const dataBucketArn = `arn:${this.partition}:s3:::demandpro-*-data-${this.account}`;
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ConvertModelReadLog',
        actions: ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query'],
        resources: [logTableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['MODEL', 'SCN#*'] },
        },
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ConvertModelWriteLog',
        // TransactWriteItems is authorised by its parts.
        actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem'],
        resources: [logTableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['MODEL', 'SCN#*'] },
        },
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ConvertModelListDocuments',
        actions: ['s3:ListBucket'],
        resources: [dataBucketArn],
        conditions: { StringLike: { 's3:prefix': ['models/*'] } },
      }),
    );
    this.deployRole.addToPolicy(
      new PolicyStatement({
        sid: 'ConvertModelDocuments',
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [`${dataBucketArn}/models/*`],
      }),
    );

    // --- Diff role ------------------------------------------------------------------------
    this.diffRole = new Role(this, 'DiffRole', {
      roleName: DIFF_ROLE_NAME,
      description: 'Read-only role for cdk diff on pull requests',
      assumedBy: new OpenIdConnectPrincipal(this.oidcProvider, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
          [`${GITHUB_OIDC_HOST}:sub`]: `${subject}:pull_request`,
        },
      }),
    });
    this.diffRole.addToPolicy(
      new PolicyStatement({
        sid: 'AssumeCdkLookupRoles',
        actions: ['sts:AssumeRole'],
        resources: bootstrapRoleArns(['lookup']),
      }),
    );
    this.diffRole.addToPolicy(
      new PolicyStatement({
        sid: 'ReadBootstrapVersion',
        actions: ['ssm:GetParameter'],
        resources: [bootstrapVersionParameter],
      }),
    );
    this.diffRole.addToPolicy(
      new PolicyStatement({
        sid: 'ReadDemandProStacks',
        effect: Effect.ALLOW,
        actions: [
          'cloudformation:DescribeStacks',
          'cloudformation:DescribeStackEvents',
          'cloudformation:GetTemplate',
          'cloudformation:GetTemplateSummary',
        ],
        resources: [demandProStackArn],
      }),
    );
    this.diffRole.addToPolicy(
      new PolicyStatement({
        sid: 'ListStacks',
        actions: ['cloudformation:ListStacks'],
        // ListStacks does not support resource-level permissions.
        resources: ['*'],
      }),
    );

    new CfnOutput(this, 'DeployRoleArn', { value: this.deployRole.roleArn });
    new CfnOutput(this, 'DiffRoleArn', { value: this.diffRole.roleArn });
  }
}
