import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Hyperlane's S3 URI includes the region as its first segment. It isn't part
// of the object key. No endpoints, credentials or AWS options from the URI.
export function s3Store(location) {
  assert(
    typeof location === 'string' && location.length < 1024,
    'Expected validator.publicLocation',
  );
  const match =
    /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\/([a-z]{2}(?:-[a-z]+){1,2}-\d+)((?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)*)$/.exec(
      location,
    );
  assert(
    match && !match[1].includes('..') && !/^\d+(?:\.\d+){3}$/.test(match[1]),
    'Expected s3://bucket/region[/folder]',
  );
  const [, bucket, region, folder] = match;
  const domain = region.startsWith('cn-')
    ? 'amazonaws.com.cn'
    : 'amazonaws.com';
  const prefix = folder ? folder.slice(1) + '/' : '';
  const base = `https://s3.${region}.${domain}/${bucket}/${prefix}`;

  return {
    // Read anonymously, exactly as an external relayer would. A 403 is never
    // treated as an empty bucket. This also checks access to the reorg flag.
    async get(name) {
      const response = await fetch(base + name, {
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return;
      }
      const size = Number(response.headers.get('content-length'));
      const etag = response.headers.get('etag');
      assert(
        response.status === 200 &&
          size > 0 &&
          size <= 16384 &&
          /^"[A-Za-z0-9-]+"$/.test(etag),
        `Expected publicly readable S3 object ${name} (HTTP ${response.status})`,
      );
      return { value: await response.json(), etag };
    },
    async put(name, value, etag) {
      const dir = await mkdtemp(join(tmpdir(), 'popbridge-s3-'));
      try {
        const body = join(dir, 'object');
        await writeFile(body, JSON.stringify(value), {
          mode: 0o600,
          flag: 'wx',
        });
        const { HOME, PATH, AWS_PROFILE } = process.env;
        const { stdout } = await run(
          'aws',
          [
            's3api',
            'put-object',
            '--bucket',
            bucket,
            '--region',
            region,
            '--key',
            prefix + name,
            '--content-type',
            'application/json',
            '--body',
            body,
            '--output',
            'json',
            '--no-cli-pager',
            ...(etag ? ['--if-match', etag] : ['--if-none-match', '*']),
          ],
          {
            env: {
              HOME,
              PATH,
              AWS_PROFILE,
              AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
            },
            timeout: 30000,
          },
        );
        return JSON.parse(stdout).ETag;
      } catch (error) {
        throw new Error(
          `Failed to publish ${name} with AWS CLI (${error.code ?? 'invalid response'}). Check CLI, IAM policy and concurrent writes.`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
