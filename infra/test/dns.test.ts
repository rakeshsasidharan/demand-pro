import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, environmentConfig } from '../lib/config';
import {
  allTemplates,
  environmentTemplates,
  synthesise,
  TEST_HOSTED_ZONE_ID,
  templateFor,
} from './test_app';

const { stacks, settings } = synthesise();
const UNDER_APP_DOMAIN = /^(dev\.|staging\.)?demandpro\.rpillai\.dev\.$/;

describe('DNS in the existing rpillai.dev zone (tech spec §15.14)', () => {
  it('never creates a hosted zone or delegation record in any stack', () => {
    for (const template of allTemplates(stacks)) {
      expect(template.findResources('AWS::Route53::HostedZone')).toEqual({});
      expect(
        template.findResources('AWS::Route53::RecordSet', { Properties: { Type: 'NS' } }),
      ).toEqual({});
      expect(
        template.findResources('AWS::Route53::RecordSet', { Properties: { Type: 'SOA' } }),
      ).toEqual({});
    }
  });

  it('creates records only under demandpro.rpillai.dev, never the zone apex', () => {
    const names: string[] = [];
    for (const template of allTemplates(stacks)) {
      for (const record of Object.values(template.findResources('AWS::Route53::RecordSet'))) {
        names.push(String(record.Properties.Name));
      }
    }
    expect(names).toHaveLength(ENVIRONMENT_NAMES.length * 2);
    for (const name of names) {
      expect(name).toMatch(UNDER_APP_DOMAIN);
    }
  });

  it.each(ENVIRONMENT_NAMES)(
    '%s stacks create only their own hostname records, A and AAAA',
    (env) => {
      const hostname = `${environmentConfig(env).hostname}.`;
      const records = environmentTemplates(stacks, env).flatMap((template) =>
        Object.values(template.findResources('AWS::Route53::RecordSet')),
      );
      expect(
        records.map((record) => `${record.Properties.Type} ${record.Properties.Name}`).sort(),
      ).toEqual([`A ${hostname}`, `AAAA ${hostname}`]);
      for (const record of records) {
        expect(record.Properties.HostedZoneId).toBe(TEST_HOSTED_ZONE_ID);
        // Route 53 uses a fixed hosted zone ID for every CloudFront distribution.
        expect(record.Properties.AliasTarget).toHaveProperty('HostedZoneId');
        expect(record.Properties.AliasTarget).toHaveProperty('DNSName');
      }
    },
  );

  it.each(ENVIRONMENT_NAMES)('%s alias records point at that environment distribution', (env) => {
    const app = templateFor(stacks, env, 'app');
    const distributions = Object.keys(app.findResources('AWS::CloudFront::Distribution'));
    expect(distributions).toHaveLength(1);
    app.allResourcesProperties('AWS::Route53::RecordSet', {
      AliasTarget: Match.objectLike({
        DNSName: { 'Fn::GetAtt': [distributions[0], 'DomainName'] },
      }),
    });
  });

  it.each(ENVIRONMENT_NAMES)(
    '%s certificate is in us-east-1 and validated by DNS in the zone',
    (env) => {
      expect(stacks.environments[env].cert.region).toBe('us-east-1');
      templateFor(stacks, env, 'cert').hasResourceProperties(
        'AWS::CertificateManager::Certificate',
        {
          DomainName: environmentConfig(env).hostname,
          ValidationMethod: 'DNS',
          DomainValidationOptions: [
            { DomainName: environmentConfig(env).hostname, HostedZoneId: settings.hostedZoneId },
          ],
        },
      );
    },
  );

  it.each(ENVIRONMENT_NAMES)('%s distribution serves its hostname with that certificate', (env) => {
    templateFor(stacks, env, 'app').hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        Aliases: [environmentConfig(env).hostname],
        ViewerCertificate: Match.objectLike({ SslSupportMethod: 'sni-only' }),
      },
    });
  });

  it('blocks direct access: the web bucket is private behind OAC and API Gateway needs the header', () => {
    for (const env of ENVIRONMENT_NAMES) {
      templateFor(stacks, env, 'data').hasResourceProperties('AWS::S3::Bucket', {
        BucketName: `demandpro-${env}-web-${settings.account}`,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      });
      const app = templateFor(stacks, env, 'app');
      app.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
      app.hasResourceProperties('AWS::CloudFront::Distribution', {
        DistributionConfig: Match.objectLike({
          Origins: Match.arrayWith([
            Match.objectLike({
              OriginCustomHeaders: [Match.objectLike({ HeaderName: 'X-Origin-Verify' })],
            }),
          ]),
        }),
      });
    }
  });

  it('limits the deploy role to records under demandpro.rpillai.dev in this zone', () => {
    const template = allTemplates(stacks)[0];
    const statements = Object.values(template?.findResources('AWS::IAM::Policy') ?? {}).flatMap(
      (policy) =>
        (policy.Properties.PolicyDocument as { Statement: Array<Record<string, unknown>> })
          .Statement,
    );
    const dns = statements.filter((statement) =>
      JSON.stringify(statement['Action']).includes('route53:'),
    );
    expect(dns).toHaveLength(1);
    expect(dns[0]?.['Action']).toEqual([
      'route53:ChangeResourceRecordSets',
      'route53:ListResourceRecordSets',
    ]);
    expect(JSON.stringify(dns[0]?.['Resource'])).toContain(`hostedzone/${TEST_HOSTED_ZONE_ID}`);
    expect(dns[0]?.['Condition']).toEqual({
      'ForAllValues:StringLike': {
        'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['*demandpro.rpillai.dev'],
      },
    });
  });
});
