import { Match, type Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, ENVIRONMENT_TAG, environmentConfig } from '../lib/config';
import {
  allTemplates,
  environmentTemplates,
  STACK_KINDS,
  synthesise,
  templateFor,
} from './test_app';

const { stacks } = synthesise();

/** Resource types that carry a physical name, and the property that holds it. */
const NAME_PROPERTIES: Record<string, string[]> = {
  'AWS::S3::Bucket': ['BucketName'],
  'AWS::Lambda::Function': ['FunctionName'],
  'AWS::IAM::Role': ['RoleName'],
  'AWS::RDS::DBCluster': ['DBClusterIdentifier'],
  'AWS::SecretsManager::Secret': ['Name'],
  'AWS::SSM::Parameter': ['Name'],
  'AWS::SNS::Topic': ['TopicName'],
  'AWS::EC2::SecurityGroup': ['GroupName'],
  'AWS::ApiGatewayV2::Api': ['Name'],
  'AWS::Logs::LogGroup': ['LogGroupName'],
  'AWS::CloudFront::Function': ['Name'],
};

function physicalNames(template: Template): Array<{ type: string; value: string }> {
  const names: Array<{ type: string; value: string }> = [];
  for (const [type, properties] of Object.entries(NAME_PROPERTIES)) {
    for (const resource of Object.values(template.findResources(type))) {
      for (const property of properties) {
        const value: unknown = resource.Properties[property];
        if (value !== undefined) {
          names.push({ type, value: JSON.stringify(value) });
        }
      }
    }
  }
  return names;
}

describe('environments', () => {
  it('has only dev and prod, with no staging stack, name or trust subject anywhere', () => {
    expect(ENVIRONMENT_NAMES).toEqual(['dev', 'prod']);
    expect(Object.keys(stacks.environments).sort()).toEqual(['dev', 'prod']);
    for (const template of allTemplates(stacks)) {
      expect(JSON.stringify(template.toJSON())).not.toMatch(/staging/i);
    }
  });
});

describe('stack names', () => {
  it('names every environment stack DemandPro-<env>-<Stack>', () => {
    for (const env of ENVIRONMENT_NAMES) {
      expect(STACK_KINDS.map((kind) => stacks.environments[env][kind].stackName)).toEqual([
        `DemandPro-${env}-Cert`,
        `DemandPro-${env}-Network`,
        `DemandPro-${env}-Data`,
        `DemandPro-${env}-App`,
        `DemandPro-${env}-Observability`,
        `DemandPro-${env}-DrBucket`,
      ]);
    }
    expect(stacks.deployAccess.stackName).toBe('DemandPro-DeployAccess');
  });

  it('deploys CertStack to us-east-1 and everything else to us-west-2', () => {
    for (const env of ENVIRONMENT_NAMES) {
      expect(stacks.environments[env].cert.region).toBe('us-east-1');
      for (const kind of ['network', 'data', 'app', 'observability'] as const) {
        expect(stacks.environments[env][kind].region).toBe('us-west-2');
      }
    }
    expect(stacks.deployAccess.region).toBe('us-west-2');
  });
});

describe.each(ENVIRONMENT_NAMES)('%s resource naming and tags', (env) => {
  it('prefixes every physical name with demandpro-<env>-, /demandpro/<env>/ or demandpro/<env>/', () => {
    const allowed = new RegExp(
      `(demandpro-${env}-|/demandpro/${env}/|demandpro/${env}/|/aws/lambda/demandpro-${env}-)`,
    );
    for (const template of environmentTemplates(stacks, env)) {
      for (const { type, value } of physicalNames(template)) {
        expect(value, `${type} ${value}`).toMatch(allowed);
      }
    }
  });

  it('never mentions another environment in a physical name', () => {
    const others = ENVIRONMENT_NAMES.filter((other) => other !== env);
    for (const template of environmentTemplates(stacks, env)) {
      for (const { type, value } of physicalNames(template)) {
        for (const other of others) {
          expect(value, `${type} ${value}`).not.toMatch(new RegExp(`demandpro[-/]${other}[-/]`));
        }
      }
    }
  });

  it('tags the Lambda functions, the Aurora cluster, the buckets and the VPC', () => {
    const tag = Match.arrayWith([{ Key: ENVIRONMENT_TAG, Value: env }]);
    const app = templateFor(stacks, env, 'app');
    for (const name of ['api', 'auth', 'import', 'migrate', 'snapshot']) {
      app.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: `demandpro-${env}-${name}`,
        Tags: tag,
      });
    }
    app.hasResourceProperties('AWS::CloudFront::Distribution', { Tags: tag });
    app.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: `demandpro/${env}/origin-verify`,
      Tags: tag,
    });
    templateFor(stacks, env, 'data').hasResourceProperties('AWS::RDS::DBCluster', {
      DBClusterIdentifier: `demandpro-${env}-aurora`,
      Tags: tag,
    });
    templateFor(stacks, env, 'data').allResourcesProperties('AWS::S3::Bucket', { Tags: tag });
    templateFor(stacks, env, 'network').hasResourceProperties('AWS::EC2::VPC', { Tags: tag });
    templateFor(stacks, env, 'observability').hasResourceProperties('AWS::SNS::Topic', {
      Tags: tag,
    });
    templateFor(stacks, env, 'cert').hasResourceProperties('AWS::CertificateManager::Certificate', {
      Tags: tag,
    });
  });

  it('uses the per-environment hostname and /demandpro/<env>/ parameter and secret paths', () => {
    const app = templateFor(stacks, env, 'app');
    const hostname = environmentConfig(env).hostname;
    app.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: { Aliases: [hostname] },
    });
    app.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/demandpro/${env}/access/allowed-emails`,
      Type: 'StringList',
    });
    app.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/demandpro/${env}/access/admin-emails`,
      Type: 'StringList',
    });
    for (const name of ['origin-verify', 'google-oauth', 'session-signing-key']) {
      app.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: `demandpro/${env}/${name}`,
      });
    }
  });
});

describe('hostnames', () => {
  it('serves prod from the apex app domain and dev from a prefix', () => {
    expect(environmentConfig('prod').hostname).toBe('demandpro.rpillai.dev');
    expect(environmentConfig('dev').hostname).toBe('dev.demandpro.rpillai.dev');
  });
});
