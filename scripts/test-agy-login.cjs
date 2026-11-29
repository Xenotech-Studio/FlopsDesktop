const assert = require("node:assert/strict");
const test = require("node:test");
const { authorization, navigationAllowed, proxyConfig } = require("../main/agyLogin");

function request(redirect = "https://antigravity.google/oauth-callback") {
  return "https://accounts.google.com/o/oauth2/auth?" + new URLSearchParams({
    client_id: "mock", state: "mock-state", code_challenge: "mock-pkce", response_type: "code", redirect_uri: redirect,
  });
}

test("AGY authorization accepts the hosted callback and the bound loopback callback", () => {
  const hosted = authorization(request());
  assert.ok(hosted);
  assert.equal(navigationAllowed("https://accounts.google.com/signin", hosted), true);
  assert.equal(navigationAllowed("https://antigravity.google/oauth-callback?code=mock&state=mock-state", hosted), true);
  assert.equal(navigationAllowed("https://antigravity.google/oauth-callback?code=mock&state=wrong", hosted), false);
  assert.equal(navigationAllowed("http://localhost:35253/auth/callback?code=mock&state=mock-state", hosted), false);
  assert.equal(navigationAllowed("agy://callback?code=mock&state=mock-state", hosted), false);
  const loopback = authorization(request("http://localhost:35253/auth/callback"));
  assert.ok(loopback);
  assert.equal(navigationAllowed("http://localhost:35253/auth/callback?code=mock&state=mock-state", loopback), true);
  assert.equal(navigationAllowed("http://localhost:35254/auth/callback?code=mock&state=mock-state", loopback), false);
  assert.equal(navigationAllowed("http://localhost:35253/other?state=mock-state", loopback), false);
});

test("only a Google authorization request with a recognized AGY return route can open a browser", () => {
  for (const url of [
    request("https://other.invalid/oauth-callback"),
    request("http://192.168.0.1:35253/auth/callback"),
    request("http://localhost/auth/callback"),
    request("https://antigravity.google/oauth-callback?next=other"),
    request().replace("accounts.google.com", "accounts.google.com.example.invalid"),
    request().replace("accounts.google.com", "user:password@accounts.google.com"),
    request().replace("code_challenge=mock-pkce", "code_challenge="),
    request().replace("state=mock-state", "state="),
  ]) assert.equal(authorization(url), null);
});

test("the ephemeral browser applies only an HTTP(S) proxy origin and bypasses it for callback hosts", () => {
  assert.deepEqual(proxyConfig(""), { mode: "direct" });
  assert.deepEqual(proxyConfig("http://127.0.0.1:19999"), {
    mode: "fixed_servers", proxyRules: "http://127.0.0.1:19999", proxyBypassRules: "localhost;127.0.0.1;[::1]",
  });
  for (const url of ["socks5://localhost:19999", "https://u:p@localhost:19999", "https://localhost/proxy"]) {
    assert.equal(proxyConfig(url), null);
  }
});
