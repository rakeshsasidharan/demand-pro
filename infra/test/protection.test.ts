import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES } from '../lib/config';
import { STACK_KINDS, synthesise, TEST_ACCOUNT, templateFor } from './test_app';

const { stacks } = synthesise();

describe('prod protection (tech spec §15.8)', () => {
  it('enables termination protection on every prod stack and no other stack', () => {
    for (const env of ENVIRONMENT_NAMES) {
      for (const kind of STACK_KINDS) {
        expect(stacks.environments[env][kind].terminationProtection, `${env} ${kind}`).toBe(
          env === 'prod',
        );
      }
    }
  });

  it('turns on Aurora deletion protection and retention only in prod', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const data = templateFor(stacks, env, 'data');
      data.hasResourceProperties('AWS::RDS::DBCluster', { DeletionProtection: env === 'prod' });
      const cluster = Object.values(data.findResources('AWS::RDS::DBCluster'))[0];
      expect(cluster?.DeletionPolicy).toBe(
        { prod: 'Retain', staging: 'Snapshot', dev: 'Delete' }[env],
      );
    }
  });

  it('retains the prod buckets on stack deletion and deletes dev and staging buckets', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const buckets = Object.values(
        templateFor(stacks, env, 'data').findResources('AWS::S3::Bucket'),
      );
      expect(buckets).toHaveLength(3);
      for (const bucket of buckets) {
        expect(bucket.DeletionPolicy).toBe(env === 'prod' ? 'Retain' : 'Delete');
      }
    }
  });

  it('retains the access parameters and secrets the owner fills in, in every environment', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const app = templateFor(stacks, env, 'app');
      for (const type of ['AWS::SSM::Parameter']) {
        for (const resource of Object.values(app.findResources(type))) {
          expect(resource.DeletionPolicy).toBe('Retain');
        }
      }
      const owned = Object.values(app.findResources('AWS::SecretsManager::Secret')).filter(
        (secret) => !JSON.stringify(secret.Properties.Name).includes('origin-verify'),
      );
      expect(owned).toHaveLength(2);
      for (const secret of owned) {
        expect(secret.DeletionPolicy).toBe('Retain');
      }
    }
  });

  it('applies the documented backup retention and sizes per environment (§15.5)', () => {
    const expected = { prod: [14, 8], staging: [7, 4], dev: [1, 2] } as const;
    for (const env of ENVIRONMENT_NAMES) {
      const [days, maxAcu] = expected[env];
      templateFor(stacks, env, 'data').hasResourceProperties('AWS::RDS::DBCluster', {
        BackupRetentionPeriod: days,
        ServerlessV2ScalingConfiguration: { MaxCapacity: maxAcu },
      });
    }
  });

  it('blocks all public access and enforces SSE-S3 on every bucket', () => {
    for (const env of ENVIRONMENT_NAMES) {
      templateFor(stacks, env, 'data').allResourcesProperties('AWS::S3::Bucket', {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
          ],
        },
      });
    }
  });

  it('applies lifecycle rules: imports 30 days, snapshots 7 days', () => {
    const data = templateFor(stacks, 'dev', 'data');
    data.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `demandpro-dev-imports-${TEST_ACCOUNT}`,
      LifecycleConfiguration: {
        Rules: [
          Match.objectLike({ ExpirationInDays: 30, Id: 'expire-imports', Status: 'Enabled' }),
        ],
      },
    });
    data.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `demandpro-dev-snapshots-${TEST_ACCOUNT}`,
      LifecycleConfiguration: {
        Rules: [
          Match.objectLike({ ExpirationInDays: 7, Id: 'expire-snapshots', Status: 'Enabled' }),
        ],
      },
    });
  });
});
