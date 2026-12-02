import { App } from 'aws-cdk-lib';
import { fileURLToPath } from 'node:url';
import { loadSettings } from '../lib/config';
import { buildDemandProApp } from '../lib/demandpro_app';

const app = new App();
const defaultBundleDir = fileURLToPath(new URL('../../apps/api/dist/lambda', import.meta.url));
buildDemandProApp(app, loadSettings(app.node, defaultBundleDir));
app.synth();
