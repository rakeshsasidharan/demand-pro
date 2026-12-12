# Google sign-in setup runbook

Per-environment setup for the auth Lambda (tech spec §15.4 and §15.13). Run it once for each of
`dev` and `prod`. Nothing here is committed: the Google client secret, the session
signing key and the email lists live in AWS only.

Replace `<env>` with `dev` or `prod`, and `<host>` with the environment hostname
(`demandpro.rpillai.dev` for prod, `dev.demandpro.rpillai.dev` for dev). Use the AWS region
the stacks are deployed to (`us-west-2`).

## 1. Deploy the stacks once

The `AppStack` creates the empty secrets and parameters this runbook fills in. Deploying with
them empty is safe: with no access list, the signing key unset or the public key `UNSET`,
nobody can sign in.

## 2. Create the Google OAuth client

1. In Google Cloud Console, create an OAuth 2.0 **Web application** client.
2. Authorized redirect URI: `https://<host>/auth/callback`.
3. Consent screen: user type **External**, publishing status **In production** (the "Testing"
   status caps the app at 100 users and expires sessions after 7 days). Request only `openid`,
   `email` and `profile`, so Google's app verification is not required. Under **Branding**, set
   the App home page to `https://<host>/`, the Privacy policy to `https://<host>/privacy` and the
   Terms of service to `https://<host>/terms`. These pages are public, so Google can reach them
   without signing in.
4. Store the client in Secrets Manager as JSON:

   ```sh
   aws secretsmanager put-secret-value \
     --secret-id demandpro/<env>/google-oauth \
     --secret-string '{"client_id":"<id>.apps.googleusercontent.com","client_secret":"<secret>"}'
   ```

## 3. Create the session signing key

The key is an ES256 (P-256) key. The private half goes to Secrets Manager and is readable only
by the auth Lambda. The public half goes to SSM and is injected into the API Lambda.

```sh
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out session-key.pem
openssl ec -in session-key.pem -pubout -out session-key.pub.pem

aws secretsmanager put-secret-value \
  --secret-id demandpro/<env>/session-signing-key \
  --secret-string file://session-key.pem

aws ssm put-parameter --name /demandpro/<env>/session-public-key \
  --type String --overwrite --value file://session-key.pub.pem

shred -u session-key.pem session-key.pub.pem   # or delete them securely
```

The public key reaches the API Lambda when the stack is deployed (the value is resolved at
deploy time, because the API runs in the VPC and cannot call SSM). **Run a deploy after storing
the key** so the API picks it up: re-run the latest Deploy workflow run, or merge anything to
`main`. The pipeline reads the parameter's version and pins the API's reference to it, so a newly
stored key changes the template and reaches the function even when no code changed (#99). Until
then the API rejects every session with `401` (`reason: signature` in its log), and sign-in
loops back to Google.

To rotate the key, repeat this step and deploy again. Everyone is signed out (their session
fails verification and their refresh token no longer validates), and signs in again.

## 4. Set the access lists

Access is an explicit email list. Matching ignores case and surrounding spaces. Admins are
implicitly allowed.

```sh
aws ssm put-parameter --name /demandpro/<env>/access/allowed-emails \
  --type StringList --overwrite --value 'planner1@example.com,planner2@example.com'
aws ssm put-parameter --name /demandpro/<env>/access/admin-emails \
  --type StringList --overwrite --value 'admin@example.com'
```

CDK creates both parameters with the placeholder `UNSET` and never overwrites them, so edits
survive deploys. Changes take effect for sign-in immediately after the auth Lambda's one-minute
cache expires, and for existing sessions within about 6 minutes (the cache plus the 5-minute
session lifetime).

Fail-closed behaviour to expect:

- Both lists empty or still `UNSET`: nobody can sign in.
- SSM unreadable on a cold start: nobody can sign in.
- SSM unreadable later: the last good list keeps being used, and an error with `"alarm":true` is
  logged. Alarm on that log field.

## 5. Check it

1. Open `https://<host>/auth/login` in a private window and sign in with a listed account. You
   are redirected to `/`.
2. Sign in with an unlisted Google account. You see "Your account does not have access to
   DemandPro".
3. `curl -i https://<host>/api/health` answers `200`; any other `/api/*` route without a cookie
   answers `401`.

## Local development

`pnpm dev` runs with `AUTH_MODE=dev`: `/auth/login` signs in a fixed admin user
(`dev@demandpro.local`) and the API trusts it without a cookie. The setting is refused when
`NODE_ENV=production`, and `APP_ORIGIN` defaults to `http://localhost:5173`.
