import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../src/index.js";

const ENV = {
  AUTH_USER: "me",
  AUTH_PASS: "secret-password",
  AUTH_SECRET: "signing-key",
  ASSETS: { fetch: async () => new Response("page") },
  // Answers every statement; the tests below only look at what the Worker does.
  DB: {
    prepare: () => {
      const statement = {
        bind: () => statement,
        all: async () => ({ results: [] }),
        first: async () => ({ id: 1 }),
        run: async () => ({ meta: { changes: 1, last_row_id: 1 } }),
      };
      return statement;
    },
  },
};

const request = (path, { cookie, body, method, env = ENV } = {}) =>
  worker.fetch(
    new Request(`https://tasks.test${path}`, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: cookie ? { cookie } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env
  );

const login = (password = ENV.AUTH_PASS, env = ENV) =>
  request("/api/login", { body: { username: "me", password }, env });
const cookieOf = (response) => response.headers.get("set-cookie").split(";")[0];
const oldCookie = (secret, user = "me") => {
  const payload = btoa(user);
  return `tm_session=${payload}.${createHmac("sha256", secret).update(payload).digest("hex")}`;
};
const status = async (cookie, env) => (await request("/api/tasks", { cookie, env })).status;

test("login works and the cookie opens the API", async () => {
  const response = await login();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax/);
  assert.equal(await status(cookieOf(response)), 200);
});

test("wrong or malformed credentials are rejected", async () => {
  assert.equal((await login("nope")).status, 401);
  for (const body of [null, [], { username: 1, password: {} }, {}]) {
    assert.equal((await request("/api/login", { body })).status, 401);
  }
  assert.equal(await status(), 401);
  assert.equal((await request("/")).headers.get("location"), "https://tasks.test/login");
});

test("a cookie signed with the old public fallback key is rejected", async () => {
  const forged = oldCookie("dev-insecure-secret-change-me");
  assert.equal(await status(forged), 401);
  assert.equal(await status(forged, { ...ENV, AUTH_SECRET: undefined }), 401);
});

test("without AUTH_SECRET login still works", async () => {
  const env = { ...ENV, AUTH_SECRET: undefined };
  assert.equal(await status(cookieOf(await login(ENV.AUTH_PASS, env)), env), 200);
});

test("nothing gets in when no login is configured", async () => {
  const env = { ...ENV, AUTH_USER: undefined, AUTH_PASS: undefined };
  assert.equal((await request("/api/login", { body: {}, env })).status, 500);
  assert.equal(await status(oldCookie(ENV.AUTH_SECRET, "undefined"), env), 401);
});

test("sessions expire, resist tampering and end with a password change", async (t) => {
  const cookie = cookieOf(await login());
  const [version, expires, signature] = cookie.split(".");
  assert.equal(await status([version, Number(expires) + 1, signature].join(".")), 401);
  assert.equal(await status(cookie, { ...ENV, AUTH_PASS: "new-password" }), 401);

  t.mock.timers.enable({ apis: ["Date"], now: (Number(expires) + 1) * 1000 });
  assert.equal(await status(cookie), 401);
});

test("an old session is replaced on page load, and refused after the cutoff", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01") });
  const old = oldCookie(ENV.AUTH_SECRET);
  assert.equal(await status(old), 200);
  const upgraded = cookieOf(await request("/", { cookie: old }));
  assert.match(upgraded, /^tm_session=v2\./);
  assert.equal(await status(upgraded), 200);
  assert.equal((await request("/", { cookie: upgraded })).headers.get("set-cookie"), null);

  t.mock.timers.setTime(Date.parse("2027-04-01"));
  assert.equal(await status(old), 401);
});

test("login is rate limited when the binding exists", async () => {
  const env = { ...ENV, LOGIN_LIMITER: { limit: async () => ({ success: false }) } };
  assert.equal((await login(ENV.AUTH_PASS, env)).status, 429);
});

test("due_date and title are validated", async () => {
  const cookie = cookieOf(await login());
  const create = async (body) => (await request("/api/tasks", { cookie, body })).status;
  assert.equal(await create({ title: "a", due_date: '"><img src=x onerror=alert(1)>' }), 400);
  assert.equal(await create({ title: 5 }), 400);
  assert.equal(await create({ title: "a", due_date: "2026-01-31" }), 201);
  assert.equal(await create({ title: "a", due_date: null }), 201);
  const patch = await request("/api/tasks/1", { cookie, method: "PATCH", body: { due_date: {} } });
  assert.equal(patch.status, 400);
});

test("pages and API carry security headers", async () => {
  for (const path of ["/login", "/api/tasks"]) {
    const { headers } = await request(path);
    assert.match(headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  }
});
