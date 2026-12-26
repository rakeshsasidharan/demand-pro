import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadSettings, parseLiveVersions } from '../lib/config';
import { synthesise } from './test_app';

function aliasVersions(template: Template): Record<string, unknown> {
  const resources = template.toJSON().Resources as Record<
    string,
    { Type: string; Properties: Record<string, unknown> }
  >;
  const result: Record<string, unknown> = {};
  for (const resource of Object.values(resources)) {
    if (resource.Type === 'AWS::Lambda::Alias') {
      const functionName = resource.Properties['FunctionName'] as { Ref: string };
      const fn = resources[functionName.Ref]?.Properties['FunctionName'] as string;
      result[fn.replace(/^demandpro-dev-/, '')] = resource.Properties['FunctionVersion'];
    }
  }
  return result;
}

describe('pinned live aliases (#38)', () => {
  it('points the alias at the version CDK publishes when nothing is pinned', () => {
    const template = Template.fromStack(synthesise().stacks.environments.dev.app);
    expect(Object.keys(template.findResources('AWS::Lambda::Version'))).toHaveLength(9);
    for (const version of Object.values(aliasVersions(template))) {
      expect(version).toMatchObject({
        'Fn::GetAtt': [expect.stringContaining('CurrentVersion'), 'Version'],
      });
    }
  });

  it('retains the CDK version, so pinning the alias never deletes a version it uses (#189)', () => {
    const template = Template.fromStack(synthesise().stacks.environments.dev.app);
    const versions = Object.values(template.findResources('AWS::Lambda::Version'));
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      expect(version).toMatchObject({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
    }
  });

  it('keeps the alias on the pinned version, so cdk deploy never moves traffic', () => {
    const { stacks } = synthesise({
      liveVersions: {
        api: '7',
        auth: '5',
        import: '4',
        migrate: '3',
        compaction: '6',
        projection: '7',
        gc: '8',
        'dr-bundle': '9',
        snapshot: '2',
      },
    });
    const template = Template.fromStack(stacks.environments.dev.app);
    expect(template.findResources('AWS::Lambda::Version')).toEqual({});
    const versions = aliasVersions(template);
    expect(versions['api']).toEqual('7');
    expect(versions['auth']).toEqual('5');
    expect(versions['import']).toEqual('4');
    expect(versions['migrate']).toEqual('3');
    expect(versions['compaction']).toEqual('6');
    expect(versions['projection']).toEqual('7');
    expect(versions['gc']).toEqual('8');
    expect(versions['dr-bundle']).toEqual('9');
    expect(versions['snapshot']).toEqual('2');
  });

  it('pins one function and lets a function without an alias yet use the CDK version', () => {
    const template = Template.fromStack(
      synthesise({ liveVersions: { api: '12' } }).stacks.environments.dev.app,
    );
    expect(Object.keys(template.findResources('AWS::Lambda::Version'))).toHaveLength(8);
    expect(aliasVersions(template)['api']).toEqual('12');
  });

  it('references the function the same way pinned or not, so the alias is updated, not replaced', () => {
    const functionNames = (template: Template): unknown[] =>
      Object.values(template.findResources('AWS::Lambda::Alias')).map(
        (alias) => (alias.Properties as { FunctionName: unknown }).FunctionName,
      );
    const unpinned = Template.fromStack(synthesise().stacks.environments.dev.app);
    const pinned = Template.fromStack(
      synthesise({
        liveVersions: {
          api: '7',
          auth: '5',
          import: '4',
          migrate: '3',
          compaction: '6',
          projection: '7',
          gc: '8',
          'dr-bundle': '9',
          snapshot: '2',
        },
      }).stacks.environments.dev.app,
    );
    expect(functionNames(pinned)).toEqual(functionNames(unpinned));
    for (const name of functionNames(pinned)) {
      expect(name).toHaveProperty('Ref');
    }
  });

  it('leaves the HTTP API integration on the alias, not on a version', () => {
    const template = Template.fromStack(
      synthesise({ liveVersions: { api: '7' } }).stacks.environments.dev.app,
    );
    const serialised = JSON.stringify(template.findResources('AWS::ApiGatewayV2::Integration'));
    expect(serialised).toContain('IntegrationUri');
    expect(serialised).not.toContain(':7');
  });
});

describe('parseLiveVersions', () => {
  it('accepts an object, a JSON string and numbers', () => {
    expect(parseLiveVersions({ api: '3', migrate: 4 })).toEqual({ api: '3', migrate: '4' });
    expect(parseLiveVersions('{"api":"3"}')).toEqual({ api: '3' });
  });

  it('is empty when unset', () => {
    expect(parseLiveVersions(undefined)).toEqual({});
    expect(parseLiveVersions('')).toEqual({});
    expect(parseLiveVersions('{}')).toEqual({});
  });

  it.each([
    ['not json', /valid JSON/],
    ['[1]', /must be an object/],
    ['"text"', /must be an object/],
    ['{"api":"$LATEST"}', /published Lambda version/],
    ['{"api":"0"}', /published Lambda version/],
    ['{"api":"1; rm"}', /published Lambda version/],
    ['{"api":null}', /published Lambda version/],
  ])('rejects %s', (raw, message) => {
    expect(() => parseLiveVersions(raw)).toThrow(message);
  });

  it('is read from the liveVersions context by loadSettings', () => {
    const settings = loadSettings(
      new App({
        context: { account: '123456789012', hostedZoneId: 'Z1', liveVersions: '{"api":"5"}' },
      }).node,
      '/tmp/bundles',
    );
    expect(settings.liveVersions).toEqual({ api: '5' });
  });
});
