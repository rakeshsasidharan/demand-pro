import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { S3Client } from '@aws-sdk/client-s3';

/**
 * A local S3-compatible server for the blob store tests: path-style GET and PUT of objects, with
 * `If-None-Match: *` on PUT answered like S3 does (412 when the key exists). It speaks real HTTP,
 * so the real `S3Client` is under test, and nothing reaches AWS. `DEMANDPRO_TEST_S3_URL` points
 * the same tests at an emulator such as MinIO instead.
 */
export interface TestS3 {
  readonly client: S3Client;
  readonly bucket: string;
  /** Requests received, newest last, as `METHOD /key`. */
  readonly requests: string[];
  stop(): Promise<void>;
}

function xmlError(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { 'content-type': 'application/xml' });
  response.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`);
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Drops the aws-chunked framing the SDK may add to a body. */
function payloadOf(request: IncomingMessage, raw: Buffer): Buffer {
  if (!String(request.headers['content-encoding'] ?? '').includes('aws-chunked')) {
    return raw;
  }
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset);
    const size = parseInt(raw.subarray(offset, lineEnd).toString('ascii').split(';')[0] ?? '0', 16);
    if (size === 0) {
      break;
    }
    parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

export async function startTestS3(): Promise<TestS3> {
  const bucket = 'demandpro-test';
  const requests: string[] = [];
  let endpoint = process.env['DEMANDPRO_TEST_S3_URL'] ?? '';
  let server: Server | undefined;
  if (endpoint === '') {
    const objects = new Map<string, Buffer>();
    server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
        requests.push(`${request.method ?? ''} /${key}`);
        if (request.method === 'GET') {
          const found = objects.get(key);
          if (found === undefined) {
            xmlError(response, 404, 'NoSuchKey');
            return;
          }
          response.writeHead(200, { 'content-length': found.length, etag: '"1"' });
          response.end(found);
          return;
        }
        if (request.method === 'PUT') {
          const body = payloadOf(request, await readBody(request));
          // Node runs this handler to completion between awaits, so check-and-set is atomic.
          if (request.headers['if-none-match'] === '*' && objects.has(key)) {
            xmlError(response, 412, 'PreconditionFailed');
            return;
          }
          objects.set(key, body);
          response.writeHead(200, { etag: '"1"' });
          response.end();
          return;
        }
        xmlError(response, 405, 'MethodNotAllowed');
      })();
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  }
  const client = new S3Client({
    endpoint,
    region: 'us-west-2',
    forcePathStyle: true,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 1,
  });
  return {
    client,
    bucket,
    requests,
    stop: async () => {
      client.destroy();
      await new Promise<void>((resolve) =>
        server === undefined ? resolve() : server.close(() => resolve()),
      );
    },
  };
}
