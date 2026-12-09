import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import {
  Certificate,
  CertificateValidation,
  type ICertificate,
} from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { namePrefix, type EnvironmentConfig, type InfraSettings } from '../config';

export interface CertStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly settings: InfraSettings;
}

/**
 * ACM certificate for the environment hostname, validated by DNS records in the existing
 * `rpillai.dev` zone. CloudFront only accepts certificates from us-east-1, so this stack
 * lives there. When `enableWaf` is set, the CloudFront-scoped web ACL lives here too,
 * because that scope is also only available in us-east-1 (tech spec §15.7).
 */
export class CertStack extends Stack {
  public readonly certificate: ICertificate;
  public readonly webAclArn: string | undefined;

  public constructor(scope: Construct, id: string, props: CertStackProps) {
    super(scope, id, props);
    const { environment, settings } = props;

    // The zone is referenced by ID and never owned: only this environment's own validation
    // records are created and deleted in it (tech spec §15.14).
    const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: settings.hostedZoneId,
      zoneName: settings.hostedZoneName,
    });

    this.certificate = new Certificate(this, 'Certificate', {
      domainName: environment.hostname,
      validation: CertificateValidation.fromDns(zone),
    });

    if (settings.enableWaf) {
      const prefix = namePrefix(environment.name);
      const acl = new CfnWebACL(this, 'WebAcl', {
        name: `${prefix}web-acl`,
        scope: 'CLOUDFRONT',
        defaultAction: { allow: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${prefix}web-acl`,
          sampledRequestsEnabled: true,
        },
        rules: [
          {
            name: 'AWSManagedRulesCommonRuleSet',
            priority: 0,
            overrideAction: { none: {} },
            statement: {
              managedRuleGroupStatement: {
                vendorName: 'AWS',
                name: 'AWSManagedRulesCommonRuleSet',
              },
            },
            visibilityConfig: {
              cloudWatchMetricsEnabled: true,
              metricName: `${prefix}common-rules`,
              sampledRequestsEnabled: true,
            },
          },
          {
            name: 'RateLimitPerIp',
            priority: 1,
            action: { block: {} },
            statement: { rateBasedStatement: { limit: 2000, aggregateKeyType: 'IP' } },
            visibilityConfig: {
              cloudWatchMetricsEnabled: true,
              metricName: `${prefix}rate-limit`,
              sampledRequestsEnabled: true,
            },
          },
        ],
      });
      this.webAclArn = acl.attrArn;
    }

    new CfnOutput(this, 'CertificateArn', { value: this.certificate.certificateArn });
  }
}
