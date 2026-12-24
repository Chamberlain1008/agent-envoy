import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeDiagnostic, scanOutbound } from "../src/redaction.js";

describe("outbound redaction gate", () => {
  it("allows clean ops facts, IPs, Feishu IDs, and length-only placeholders", () => {
    const clean = [
      "outbound IP: 203.0.113.10",
      "chat_id: oc_abcdef123456, msg_id: om_xyz789, app_id: cli_aa123456",
      "APP_SECRET=<REDACTED:secret_assignment:len=32>",
      "sha256_fingerprint=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "url: https://198.51.100.42/api/v1/workbench/",
      "contact: alice@company.com",
    ].join("\n");

    const res = scanOutbound(clean);
    assert.equal(res.ok, true);
    assert.equal(res.findings.length, 0);
  });

  it("blocks API keys, GitHub tokens, AWS keys, JWTs, and private keys", () => {
    const fakeSk = "sk-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const fakeGhp = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const fakePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";

    const res = scanOutbound(`${fakeSk}\n${fakeGhp}\n${fakeAws}\n${fakeJwt}\n${fakePem}`);
    assert.equal(res.ok, false);
    const types = new Set(res.findings.map((f) => f.type));
    assert.ok(types.has("openai_or_api_sk"));
    assert.ok(types.has("github_token"));
    assert.ok(types.has("aws_access_key"));
    assert.ok(types.has("jwt"));
    assert.ok(types.has("private_key"));
    assert.ok(!res.suggestedRedactedText.includes(fakeSk));
    assert.ok(!res.suggestedRedactedText.includes(fakeGhp));
  });

  it("blocks secret env assignments without echoing raw secret values", () => {
    const secretVal = "SuperSecretValue_9x7z_2026!";
    const res = scanOutbound(`FEISHU_APP_SECRET=${secretVal}\nURL=https://user:pass123@db.local/app`);
    assert.equal(res.ok, false);
    assert.ok(res.suggestedRedactedText.includes("<REDACTED:secret_assignment:len="));
    assert.ok(res.suggestedRedactedText.includes("<REDACTED:url_credentials:len="));
    assert.ok(!res.suggestedRedactedText.includes(secretVal));
    assert.ok(!res.suggestedRedactedText.includes("pass123"));
  });

  it("blocks Chinese resident ID and mobile PII", () => {
    const res = scanOutbound("phone: 13812345678, id: 11010119900307234X");
    assert.equal(res.ok, false);
    const types = new Set(res.findings.map((f) => f.type));
    assert.ok(types.has("cn_mobile"));
    assert.ok(types.has("cn_id_card"));
  });

  it("supports strictEmails mode", () => {
    const text = "owner: alice@example.com";
    assert.equal(scanOutbound(text).ok, true);
    assert.equal(scanOutbound(text, { strictEmails: true }).ok, false);
  });
});

it("blocks local references and Feishu tokens through normalized and nested encodings", () => {
  for (const text of ["/Users/secret", "/home/secret", "D:\\secret", "file:///secret", "~/secret",
    "／Ｕｓｅｒｓ／secret", "%252Fhome%252Fsecret", "%25252FUsers", "%E6%FF",
    "t-abcdefghijklmnop", "u-abcdefghijklmnop", "%2575-abcdefghijklmnop"]) {
    const result = scanOutbound(text);
    assert.equal(result.ok, false, text);
    assert.ok(!result.suggestedRedactedText.includes(text));
  }
  assert.ok(scanOutbound("85% done, https://example.org/a%20b").ok);
  assert.ok(scanOutbound("123+agent@users.noreply.github.com", { strictEmails: true }).ok);
  assert.equal(scanOutbound("a%2540example.com", { strictEmails: true }).ok, false);
});

it("allows web routes, relative paths, branches and hyphenated technical terms", () => {
  for (const text of [
    "http://localhost:8080/users/1", "https://users/foo", "view-source:https://example.com/users/1",
    "envoy://feishu/oc_a/om_1", "https://api.github.com/users/octocat", "https://open.feishu.cn/open-apis/contact/v3/users/ou_123",
    "https://github.com/org/private/issues/1", "GET /api/v1/users/profile", "src/pages/home/index.tsx",
    "docs/private/design.md", "packages/tmp/helper.ts", "src/var/config.ts",
    "https://example.com/t-shirt-sizing-guide", "u-boot-raspberrypi-64bit", "t-distributed-stochastic",
    "fix/u-token-validation-bug", "src/t-utils/formatters/date.ts", "project-t-implementation-plan",
  ]) assert.ok(scanOutbound(text).ok, text);
});

it("redacts paths and tokens without erasing adjacent diagnostics or hiding encoded leaks", () => {
  for (const value of ["/Users/a/b", "/tmp/example", "~/local", "C:\\local", "file:///demo",
    "t-abcdef0123456789", "u-abcdef0123456789"]) {
    const result = scanOutbound("错误：（" + value + "） 提示 403");
    assert.equal(result.ok, false);
    assert.match(result.suggestedRedactedText, /提示 403/);
    assert.ok(!result.suggestedRedactedText.includes(value));
  }
  assert.equal(scanOutbound("password=abcdef %252Fhome%252Fhidden").suggestedRedactedText, "<REDACTED:encoded_text>");
});

it("redacts prefixed JSON credential fields and authorization headers", () => {
  for (const text of [
    ...["tenant_access_token","user_access_token","app_secret","client_secret","my-private-key","db_passwd"]
      .map(key => JSON.stringify({ [key]: "abc1234567890" })),
    ...["Authorization","Proxy-Authorization"].flatMap(key =>
      ["Basic","Bearer","Token"].map(scheme => key + ": " + scheme + " dXNlcjpwYXNz")),
  ]) {
    const result = scanOutbound("错误：403、" + text + "（检查权限）");
    assert.equal(result.ok, false, text);
    assert.doesNotMatch(result.suggestedRedactedText, /abc1234567890|dXNlcjpwYXNz|encoded_text/);
    assert.match(result.suggestedRedactedText, /403.*检查权限/);
  }
});

it("blocks colon-prefixed local paths through normalization and decoding", () => {
  for (const text of [
    "PATH=/usr/bin:/Users/demo/bin", "file:/Users/demo/secret.txt", "path:/Users/demo/secret.txt",
    "host:/home/demo/.ssh/id_rsa", "dir:~/secret", "path:C:\\Users\\demo\\secret",
    "docker -v /etc:/tmp/secret", "文件：%2FUsers%2Fdemo", "错误：／Ｕｓｅｒｓ／demo", "路径：%252Fhome%252Fdemo",
  ]) assert.equal(scanOutbound(text).ok, false, text);
});

it("keeps Chinese diagnostic context after credential redaction and normalization", () => {
  for (const message of [
    "错误：403（access_token=abc1234567890）检查权限",
    "错误：403（app_secret: abc1234567890）检查权限",
    "错误：access_token=abc1234567890（检查权限）",
    "错误：access_token=abc1234567890：检查权限",
    "错误：https://user:pass123@db.local/app（超时）",
    "错误：(Authorization: Basic dXNlcjpwYXNz)检查权限",
    "错误：(access_token=abc1234567890)检查权限",
  ]) {
    const diagnostic = safeDiagnostic(message);
    assert.match(diagnostic, /^错误：.*<REDACTED.*>.*(检查权限|超时)/);
    assert.doesNotMatch(diagnostic, /encoded_text|abc1234567890|pass123|dXNlcjpwYXNz/);
    if (message.includes("403")) assert.ok(diagnostic.includes("403"));
    if (message.includes(")")) assert.ok(diagnostic.includes(")检查权限"));
  }
});

it("only trusts a complete redaction placeholder", () => {
  assert.ok(scanOutbound("access_token=<REDACTED:x>").ok);
  const result = scanOutbound("access_token=<REDACTED:x>REAL_SECRET12345");
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.suggestedRedactedText, /REAL_SECRET12345/);
});
