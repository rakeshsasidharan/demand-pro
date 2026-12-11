import { createLambdaHandler } from './lambda';

/** Entry point of the `auth` Lambda behind API Gateway HTTP API (payload format 2.0). */
export const handler = createLambdaHandler(process.env);
