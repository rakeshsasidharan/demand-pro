import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { AccessListSource, RawAccessLists } from './access_lists';
import type { GoogleClient } from './google';

/** Reads the two `StringList` parameters under `ACCESS_PARAMETER_PATH` (tech spec §15.13). */
export class SsmAccessListSource implements AccessListSource {
  public constructor(
    private readonly parameterPath: string,
    private readonly client: SSMClient = new SSMClient({}),
  ) {}

  public async read(): Promise<RawAccessLists> {
    const base = this.parameterPath.replace(/\/+$/, '');
    const [allowed, admins] = await Promise.all([
      this.list(`${base}/allowed-emails`),
      this.list(`${base}/admin-emails`),
    ]);
    return { allowed, admins };
  }

  private async list(name: string): Promise<string[]> {
    const result = await this.client.send(new GetParameterCommand({ Name: name }));
    const value = result.Parameter?.Value;
    if (value === undefined) throw new Error(`parameter ${name} has no value`);
    return value.split(',');
  }
}

async function secretString(client: SecretsManagerClient, secretId: string): Promise<string> {
  const result = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (result.SecretString === undefined || result.SecretString === '') {
    throw new Error('secret has no string value');
  }
  return result.SecretString;
}

/** Reads and caches the Google client and the session signing key for the Lambda's lifetime. */
export class SecretsProvider {
  private google: Promise<GoogleClient> | undefined;
  private signingKey: Promise<string> | undefined;

  public constructor(
    private readonly arns: { googleSecretArn: string; sessionKeySecretArn: string },
    private readonly client: SecretsManagerClient = new SecretsManagerClient({}),
  ) {}

  /** The secret holds JSON `{ "client_id": "...", "client_secret": "..." }`. */
  public googleClient(): Promise<GoogleClient> {
    this.google ??= secretString(this.client, this.arns.googleSecretArn).then(
      (raw) => parseGoogleSecret(raw),
      (error: unknown) => {
        this.google = undefined;
        throw error;
      },
    );
    return this.google;
  }

  /** The secret holds the PKCS#8 PEM of the ES256 private key. */
  public sessionSigningKey(): Promise<string> {
    this.signingKey ??= secretString(this.client, this.arns.sessionKeySecretArn).catch(
      (error: unknown) => {
        this.signingKey = undefined;
        throw error;
      },
    );
    return this.signingKey;
  }
}

export function parseGoogleSecret(raw: string): GoogleClient {
  const value = JSON.parse(raw) as { client_id?: unknown; client_secret?: unknown };
  if (
    typeof value.client_id !== 'string' ||
    value.client_id === '' ||
    typeof value.client_secret !== 'string' ||
    value.client_secret === ''
  ) {
    throw new Error('the Google secret must be JSON with client_id and client_secret');
  }
  return { clientId: value.client_id, clientSecret: value.client_secret };
}
