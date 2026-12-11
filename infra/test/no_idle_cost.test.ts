import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES } from '../lib/config';
import { allTemplates, environmentTemplates, synthesise, templateFor } from './test_app';

const { stacks } = synthesise();

/** Resource types that bill by the hour while idle (tech spec §15, design goal). */
const IDLE_BILLING_TYPES = [
  'AWS::EC2::NatGateway',
  'AWS::EC2::EIP',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancing::LoadBalancer',
  'AWS::RDS::DBProxy',
  'AWS::ECS::Service',
  'AWS::ECS::Cluster',
  'AWS::KMS::Key',
  'AWS::WAFv2::WebACL',
  'AWS::Lambda::ProvisionedConcurrencyConfig',
  'AWS::ApplicationAutoScaling::ScalableTarget',
  'AWS::Route53::HostedZone',
];

describe('no idle compute charges', () => {
  it.each(IDLE_BILLING_TYPES)('creates no %s by default', (type) => {
    for (const template of allTemplates(stacks)) {
      expect(template.findResources(type)).toEqual({});
    }
  });

  it.each(ENVIRONMENT_NAMES)(
    '%s has no interface VPC endpoint, only the S3 gateway endpoint',
    (env) => {
      const network = templateFor(stacks, env, 'network');
      const endpoints = Object.values(network.findResources('AWS::EC2::VPCEndpoint'));
      expect(endpoints).toHaveLength(1);
      expect(endpoints[0]?.Properties).toMatchObject({ VpcEndpointType: 'Gateway' });
      expect(JSON.stringify(endpoints[0]?.Properties.ServiceName)).toContain('s3');
    },
  );

  it.each(ENVIRONMENT_NAMES)(
    '%s VPC has isolated subnets only: no internet gateway or default route',
    (env) => {
      const network = templateFor(stacks, env, 'network');
      expect(network.findResources('AWS::EC2::InternetGateway')).toEqual({});
      expect(network.findResources('AWS::EC2::Route')).toEqual({});
      expect(Object.keys(network.findResources('AWS::EC2::Subnet'))).toHaveLength(2);
      network.allResourcesProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: false });
    },
  );

  it.each(ENVIRONMENT_NAMES)(
    '%s Aurora is serverless v2 scaling to 0 ACU with auto-pause',
    (env) => {
      const data = templateFor(stacks, env, 'data');
      data.hasResourceProperties('AWS::RDS::DBCluster', {
        Engine: 'aurora-postgresql',
        EngineVersion: '16.13',
        ServerlessV2ScalingConfiguration: { MinCapacity: 0, SecondsUntilAutoPause: 600 },
        EnableIAMDatabaseAuthentication: true,
        ManageMasterUserPassword: true,
        StorageEncrypted: true,
      });
      const instances = Object.values(data.findResources('AWS::RDS::DBInstance'));
      expect(instances).toHaveLength(1);
      expect(instances[0]?.Properties).toMatchObject({ DBInstanceClass: 'db.serverless' });
    },
  );

  it.each(ENVIRONMENT_NAMES)(
    '%s Lambdas have no provisioned concurrency and run on ARM64',
    (env) => {
      const app = templateFor(stacks, env, 'app');
      const aliases = app.findResources('AWS::Lambda::Alias');
      expect(Object.keys(aliases)).toHaveLength(5);
      for (const alias of Object.values(aliases)) {
        expect(alias.Properties).not.toHaveProperty('ProvisionedConcurrencyConfig');
      }
      const functions = Object.values(app.findResources('AWS::Lambda::Function')).filter((fn) =>
        String(fn.Properties.FunctionName).startsWith(`demandpro-${env}-`),
      );
      expect(functions).toHaveLength(5);
      for (const fn of functions) {
        expect(fn.Properties).toMatchObject({ Architectures: ['arm64'], Runtime: 'nodejs22.x' });
      }
    },
  );

  it.each(ENVIRONMENT_NAMES)('%s KMS usage is limited to AWS-managed keys', (env) => {
    for (const template of environmentTemplates(stacks, env)) {
      expect(template.findResources('AWS::KMS::Key')).toEqual({});
    }
  });

  it('adds a WAF web ACL only when enableWaf is set', () => {
    const withWaf = synthesise({ enableWaf: true });
    const cert = templateFor(withWaf.stacks, 'dev', 'cert');
    cert.resourceCountIs('AWS::WAFv2::WebACL', 1);
    cert.hasResourceProperties('AWS::WAFv2::WebACL', { Scope: 'CLOUDFRONT' });
    templateFor(withWaf.stacks, 'dev', 'app').hasResourceProperties(
      'AWS::CloudFront::Distribution',
      {
        DistributionConfig: { WebACLId: Match.anyValue() },
      },
    );
  });
});
