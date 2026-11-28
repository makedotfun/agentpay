import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_ENDPOINT,
  TELEMETRY_ENDPOINT_ENV,
  TELEMETRY_ENV,
  TELEMETRY_PATH,
  type TelemetryMode,
  telemetryEndpoint,
  telemetryMode,
} from './switch.ts';

describe('telemetryMode', () => {
  const table: readonly (readonly [string | undefined, TelemetryMode])[] = [
    [undefined, 'on'],
    ['', 'on'],
    ['   ', 'on'],
    ['1', 'on'],
    ['true', 'on'],
    ['yes', 'on'],
    ['on', 'on'],
    ['offf', 'on'],
    ['nope', 'on'],
    ['0 log', 'on'],
    ['logs', 'on'],
    ['0', 'off'],
    [' 0 ', 'off'],
    ['false', 'off'],
    ['FALSE', 'off'],
    ['False', 'off'],
    ['off', 'off'],
    ['Off', 'off'],
    ['\toff\n', 'off'],
    ['no', 'off'],
    ['NO', 'off'],
    ['log', 'log'],
    ['LOG', 'log'],
    [' Log ', 'log'],
    ['\tlog\n', 'log'],
  ];

  it.each(table)('%j is %s', (value, mode) => {
    expect(telemetryMode(value === undefined ? {} : { [TELEMETRY_ENV]: value })).toBe(mode);
  });

  it('reads AGENTPAY_TELEMETRY and nothing else', () => {
    expect(TELEMETRY_ENV).toBe('AGENTPAY_TELEMETRY');
    expect(telemetryMode({ TELEMETRY: '0', DO_NOT_TRACK: '1' })).toBe('on');
  });
});

describe('telemetryEndpoint', () => {
  it('is the ingest hostname by default', () => {
    expect(TELEMETRY_ENDPOINT).toBe('https://telemetry.agentpay.gg');
    expect(TELEMETRY_PATH).toBe('/v1/telemetry');
    expect(TELEMETRY_ENDPOINT_ENV).toBe('AGENTPAY_TELEMETRY_ENDPOINT');
    expect(telemetryEndpoint({})).toBe(TELEMETRY_ENDPOINT);
    expect(telemetryEndpoint({ [TELEMETRY_ENDPOINT_ENV]: '' })).toBe(TELEMETRY_ENDPOINT);
    expect(telemetryEndpoint({ [TELEMETRY_ENDPOINT_ENV]: '  ' })).toBe(TELEMETRY_ENDPOINT);
  });

  it.each([
    ['http://127.0.0.1:43950', 'http://127.0.0.1:43950'],
    ['http://127.0.0.1:43950/', 'http://127.0.0.1:43950'],
    ['https://example.com', 'https://example.com'],
    [' https://Example.COM/ ', 'https://example.com'],
    ['https://example.com:443', 'https://example.com'],
    ['http://[::1]:8080', 'http://[::1]:8080'],
    ['HTTP://localhost:9', 'http://localhost:9'],
  ])('takes the http(s) origin %j as %s', (value, origin) => {
    expect(telemetryEndpoint({ [TELEMETRY_ENDPOINT_ENV]: value })).toBe(origin);
  });

  it.each([
    'ftp://example.com',
    'example.com',
    'not a url',
    'https:example.com',
    'https:/example.com',
    'https://example.com/v1',
    'https://example.com/v1/telemetry',
    'https://example.com?x=1',
    'https://example.com/?x=1',
    'https://example.com#a',
    'https://user@example.com',
    'https://user:pw@example.com',
    'https://exa mple.com',
    'https://example.com\\evil.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ])('sends nowhere for %j', (value) => {
    expect(telemetryEndpoint({ [TELEMETRY_ENDPOINT_ENV]: value })).toBeUndefined();
  });
});
