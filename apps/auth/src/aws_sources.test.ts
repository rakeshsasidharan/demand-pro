import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { describe, expect, it, vi } from 'vitest';
import { SecretsProvider, SsmAccessListSource, parseGoogleSecret } from './aws_sources';

const ssmWith = (values: Record<string, string | undefined>) =>
  ({
    send: vi.fn((command: { input: { Name: string } }) =>
      Promise.resolve({ Parameter: { Value: values[command.input.Name] } }),
    ),
  }) as unknown as SSMClient;

describe('SsmAccessListSource', () => {
  it('reads both StringList parameters under the access path', async () => {
    const client = ssmWith({
      '/demandpro/dev/access/allowed-emails': 'a@x.io,b@x.io',
      '/demandpro/dev/access/admin-emails': 'c@x.io',
    });
    const source = new SsmAccessListSource('/demandpro/dev/access/', client);
    expect(await source.read()).toEqual({ allowed: ['a@x.io', 'b@x.io'], admins: ['c@x.io'] });
  });

  it('fails when a parameter has no value', async () => {
    const source = new SsmAccessListSource('/p', ssmWith({ '/p/allowed-emails': 'a@x.io' }));
    await expect(source.read()).rejects.toThrow(/admin-emails/);
  });
});

describe('SecretsProvider', () => {
  const clientReturning = (secrets: Record<string, string | undefined>) => {
    const send = vi.fn((command: { input: { SecretId: string } }) =>
      Promise.resolve({ SecretString: secrets[command.input.SecretId] }),
    );
    return { client: { send } as unknown as SecretsManagerClient, send };
  };

  it('reads and caches the Google client and the signing key', async () => {
    const { client, send } = clientReturning({
      g: JSON.stringify({ client_id: 'id', client_secret: 'shh' }),
      k: 'PEM',
    });
    const provider = new SecretsProvider(
      { googleSecretArn: 'g', sessionKeySecretArn: 'k' },
      client,
    );
    expect(await provider.googleClient()).toEqual({ clientId: 'id', clientSecret: 'shh' });
    expect(await provider.sessionSigningKey()).toBe('PEM');
    await provider.googleClient();
    await provider.sessionSigningKey();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failure', async () => {
    const { client, send } = clientReturning({ g: undefined, k: 'PEM' });
    const provider = new SecretsProvider(
      { googleSecretArn: 'g', sessionKeySecretArn: 'k' },
      client,
    );
    await expect(provider.googleClient()).rejects.toThrow(/no string value/);
    await expect(provider.googleClient()).rejects.toThrow(/no string value/);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('parseGoogleSecret', () => {
  it('requires client_id and client_secret', () => {
    expect(() => parseGoogleSecret('{"client_id":"a"}')).toThrow(/client_secret/);
    expect(() => parseGoogleSecret('{"client_id":"","client_secret":"b"}')).toThrow(/client_id/);
  });
});
