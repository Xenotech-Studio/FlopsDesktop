import assert from 'node:assert/strict';
import test from 'node:test';
import { cobrowserProxyAuthPayload } from '../src/lib/cobrowserProxyAuthSync.mjs';

const session = {
  user_id: ' user ',
  server_base_url: ' https://server.invalid ',
  access_token: ' token ',
  device_id: ' device ',
};

test('renderer pre-hydration null never clears main-process proxy auth', () => {
  assert.equal(cobrowserProxyAuthPayload(null, false), null);
  assert.deepEqual(cobrowserProxyAuthPayload(session, true), {
    userId: 'user', serverBaseUrl: 'https://server.invalid', accessToken: 'token', deviceId: 'device',
  });
});

test('a completed unauthenticated hydration remains an explicit logout', () => {
  assert.deepEqual(cobrowserProxyAuthPayload(null, true), {
    userId: '', serverBaseUrl: '', accessToken: '', deviceId: '',
  });
});
