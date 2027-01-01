import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  randomId,
  sha256,
  signGrant,
  type GrantClaims,
} from "@tkslopper/shared";
import {
  costMicrocents,
  handleGateway,
  identityScope,
  type GatewayEnv,
} from "../apps/gateway/src";
import vibbitChatResponse from "./fixtures/vibbit-chat-response.json";

const now = (): number => Math.floor(Date.now() / 1000);

beforeEach(async () => {
  const timestamp = now();
  const quota = env.QUOTA.get(
    env.QUOTA.idFromName(
      identityScope(
        "prod_vibbit",
        "env_vibbit",
        "tenant_fixture",
        "principal_fixture",
      ),
    ),
  );
  await runInDurableObject(quota, async (_instance, durableState) => {
    await durableState.storage.deleteAll();
  });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM provider_attempts"),
    env.DB.prepare("DELETE FROM idempotency_keys"),
    env.DB.prepare("DELETE FROM token_grants"),
    env.DB.prepare("DELETE FROM entitlements"),
    env.DB.prepare("DELETE FROM activations"),
    env.DB.prepare("DELETE FROM access_codes"),
    env.DB.prepare("DELETE FROM service_credentials"),
    env.DB.prepare("DELETE FROM aliases"),
    env.DB.prepare("DELETE FROM environments"),
    env.DB.prepare("DELETE FROM products"),
    env.DB.prepare("DELETE FROM admin_audit"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO products (id, slug, display_name, created_at, updated_at)
       VALUES ('prod_vibbit', 'vibbit', 'Vibbit fixture', ?, ?)`,
    ).bind(timestamp, timestamp),
    env.DB.prepare(
      `INSERT OR IGNORE INTO products (id, slug, display_name, created_at, updated_at)
       VALUES ('prod_tapplet', 'tapplet', 'Tapplet fixture', ?, ?)`,
    ).bind(timestamp, timestamp),
    env.DB.prepare(
      `INSERT OR IGNORE INTO environments
       (id, product_id, name, audience, rpm_limit, tpm_limit, concurrency_limit,
        daily_budget_microcents, max_request_bytes, created_at, updated_at)
       VALUES ('env_vibbit', 'prod_vibbit', 'test', 'vibbit:test', 20, 1000000, 2, 1000000, 8388608, ?, ?)`,
    ).bind(timestamp, timestamp),
    env.DB.prepare(
      `INSERT OR IGNORE INTO environments
       (id, product_id, name, audience, rpm_limit, tpm_limit, concurrency_limit,
        daily_budget_microcents, max_request_bytes, created_at, updated_at)
       VALUES ('env_tapplet', 'prod_tapplet', 'test', 'tapplet:test', 20, 1000000, 2, 1000000, 8388608, ?, ?)`,
    ).bind(timestamp, timestamp),
    env.DB.prepare(
      `INSERT OR IGNORE INTO aliases
       (id, product_id, environment_id, alias, endpoint, route_id, max_input_tokens, max_output_tokens,
        input_cost_microcents_per_million, output_cost_microcents_per_million, created_at, updated_at)
       VALUES ('alias_chat', 'prod_vibbit', 'env_vibbit', 'text.chat.v1', 'chat', 'fixture-text-v1',
               500000, 4096, 1000, 2000, ?, ?)`,
    ).bind(timestamp, timestamp),
    env.DB.prepare(
      `INSERT OR IGNORE INTO aliases
       (id, product_id, environment_id, alias, endpoint, route_id, allow_images, allow_structured_json,
        max_input_tokens, max_output_tokens, created_at, updated_at)
       VALUES ('alias_vision', 'prod_tapplet', 'env_tapplet', 'vision.classify.v1', 'responses',
               'fixture-vision-v1', 1, 1, 100000, 1024, ?, ?)`,
    ).bind(timestamp, timestamp),
  ]);
});

async function grant(options?: {
  productId?: string;
  environmentId?: string;
  audience?: string;
  capability?: string;
  source?: "dev" | "service";
  sourceRef?: string;
}): Promise<string> {
  const productId = options?.productId ?? "prod_vibbit";
  const environmentId = options?.environmentId ?? "env_vibbit";
  const audience = options?.audience ?? "vibbit:test";
  const capability = options?.capability ?? "text.chat.v1";
  const source = options?.source ?? "dev";
  if (source === "service" && !options?.sourceRef)
    throw new Error("service grants require a source credential");
  const timestamp = now();
  const entitlementId = randomId("ent");
  const jti = randomId("grant");
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO entitlements
       (id, product_id, environment_id, tenant_id, principal_id, source, source_ref, capabilities_json,
        status, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, 'tenant_fixture', 'principal_fixture', ?, ?, ?, 'active', ?, ?, ?)`,
    ).bind(
      entitlementId,
      productId,
      environmentId,
      source,
      options?.sourceRef ?? null,
      JSON.stringify([capability]),
      timestamp + 600,
      timestamp,
      timestamp,
    ),
    env.DB.prepare(
      `INSERT INTO token_grants
       (id, jti_hash, entitlement_id, product_id, environment_id, tenant_id, principal_id, audience,
        capabilities_json, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'tenant_fixture', 'principal_fixture', ?, ?, ?, ?)`,
    ).bind(
      randomId("tgrant"),
      await sha256(jti),
      entitlementId,
      productId,
      environmentId,
      audience,
      JSON.stringify([capability]),
      timestamp + 600,
      timestamp,
    ),
  ]);
  const claims: GrantClaims = {
    iss: env.TOKEN_ISSUER,
    aud: audience,
    sub: "principal_fixture",
    iat: timestamp,
    exp: timestamp + 600,
    jti,
    tks: {
      productId,
      environmentId,
      tenantId: "tenant_fixture",
      principalId: "principal_fixture",
      capabilities: [capability],
      tokenType: source,
    },
  };
  return signGrant(claims, env.TOKEN_SIGNING_SECRET);
}

function chatRequest(
  token: string,
  overrides?: Record<string, string>,
  body: Record<string, unknown> = {
    model: "text.chat.v1",
    messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_PROMPT_SENTINEL" }],
    max_completion_tokens: 100,
    stream: false,
  },
): Request {
  return new Request("https://gateway.example.invalid/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...overrides,
    },
    body: JSON.stringify(body),
  });
}

function upstreamEnv(timeoutMs: number): GatewayEnv {
  return {
    ...(env as unknown as GatewayEnv),
    PROVIDER_ROUTES_JSON: JSON.stringify({
      "fixture-text-v1": {
        id: "fixture-text-v1",
        adapter: "openai-compatible",
        provider: "custom",
        profile: "custom",
        model: "physical-fixture-v1",
        baseUrl: "https://provider.example.invalid",
        credentialBinding: "UPSTREAM_KEY",
        endpoints: ["chat"],
        supportsImages: false,
        supportsReasoning: false,
        supportsStructuredJson: false,
        timeoutMs,
      },
    }),
    UPSTREAM_KEY: "public-fixture-upstream-value",
  };
}

async function quotaState(): Promise<{
  spentTodayMicrocents: number;
  reservedTodayMicrocents: number;
  reservations: Record<string, unknown>;
}> {
  const stub = env.QUOTA.get(
    env.QUOTA.idFromName(
      identityScope(
        "prod_vibbit",
        "env_vibbit",
        "tenant_fixture",
        "principal_fixture",
      ),
    ),
  );
  const state = await runInDurableObject(
    stub,
    async (_instance, durableState) =>
      durableState.storage.get<{
        spentTodayMicrocents: number;
        reservedTodayMicrocents: number;
        reservations: Record<string, unknown>;
      }>("quota"),
  );
  if (!state) throw new Error("quota state was not persisted");
  return state;
}

function abortableProviderFetch(onStart?: () => void) {
  return vi.fn<typeof fetch>().mockImplementation((_input, init) => {
    onStart?.();
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const abort = (): void =>
        reject(new Error("synthetic provider fetch aborted"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  });
}

function providerChatResponse(
  usage?: Record<string, unknown> | null,
): Response {
  return Response.json({
    id: "chatcmpl_accounting_fixture",
    object: "chat.completion",
    model: "physical-fixture-v1",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "fixture response" },
        finish_reason: "stop",
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  });
}

describe("gateway integration and isolation", () => {
  it("serves a full non-streaming fixture result and records one physical attempt", async () => {
    const token = await grant();
    const response = await SELF.fetch(
      chatRequest(token, { "idempotency-key": "fixture-request-0001" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-tkslopper-request-id")).toMatch(/^req_/u);
    await expect(response.json()).resolves.toEqual(vibbitChatResponse);
    const attempt = await env.DB.prepare(
      "SELECT status_code, error_class, input_tokens, output_tokens FROM provider_attempts",
    ).first<{
      status_code: number;
      error_class: string | null;
      input_tokens: number;
      output_tokens: number;
    }>();
    expect(attempt).toMatchObject({
      status_code: 200,
      error_class: null,
      input_tokens: 8,
      output_tokens: 3,
    });
    expect(JSON.stringify(attempt)).not.toContain(
      "SYNTHETIC_PRIVATE_PROMPT_SENTINEL",
    );
    expect(JSON.stringify(attempt)).not.toContain("fixture response");
  });

  it("returns HTTP 200 with an explicit incomplete outcome when provider completion is unconfirmed", async () => {
    const token = await grant();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          id: "chatcmpl_incomplete_fixture",
          object: "chat.completion",
          model: "physical-fixture-v1",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "unconfirmed fixture response",
              },
            },
          ],
        }),
      ),
    );
    try {
      const response = await handleGateway(
        chatRequest(token, { "idempotency-key": "incomplete-fixture-0001" }),
        upstreamEnv(5000),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        model: "text.chat.v1",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "unconfirmed fixture response",
              refusal: null,
            },
            finish_reason: null,
          },
        ],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("derives Cloudflare metadata from authenticated policy and ignores caller gateway headers", async () => {
    const token = await grant();
    const bindings = upstreamEnv(5000);
    const routes = JSON.parse(bindings.PROVIDER_ROUTES_JSON) as Record<
      string,
      Record<string, unknown>
    >;
    for (const route of Object.values(routes)) {
      route.provider = "openai";
      route.profile = "openai";
      route.gateway = {
        accountId: "0".repeat(32),
        gatewayId: "synthetic",
        credentialBinding: "AIG_KEY",
      };
    }
    const gatewayEnv = {
      ...bindings,
      PROVIDER_ROUTES_JSON: JSON.stringify(routes),
      AIG_KEY: "public-fixture-gateway-credential",
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(providerChatResponse());
    vi.stubGlobal("fetch", fetcher);
    try {
      const response = await handleGateway(
        chatRequest(token, {
          "cf-aig-metadata": '{"principal":"spoofed"}',
          "cf-aig-collect-log-payload": "true",
          "cf-aig-max-attempts": "5",
        }),
        gatewayEnv,
      );
      expect(response.status).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
      expect(headers.get("cf-aig-collect-log-payload")).toBe("false");
      expect(headers.get("cf-aig-max-attempts")).toBe("1");
      const metadata = JSON.parse(headers.get("cf-aig-metadata")!) as Record<
        string,
        unknown
      >;
      expect(Object.keys(metadata)).toHaveLength(5);
      expect(metadata).toEqual({
        product_id: "prod_vibbit",
        environment_id: "env_vibbit",
        request_id: response.headers.get("x-tkslopper-request-id"),
        tenant: expect.any(String) as unknown,
        principal: expect.any(String) as unknown,
      });
      expect(metadata.principal).toEqual(expect.any(String));
      expect(metadata.principal).not.toBe("");
      expect(JSON.stringify(metadata)).not.toMatch(
        /spoofed|principal_fixture|tenant_fixture|SYNTHETIC_PRIVATE_PROMPT/u,
      );

      for (const value of [
        "",
        bindings.TOKEN_SIGNING_SECRET,
        bindings.UPSTREAM_KEY,
      ]) {
        const health = await handleGateway(
          new Request("https://gateway.invalid/healthz"),
          { ...gatewayEnv, AIG_KEY: value },
        );
        expect(health.status).toBe(500);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects attribution overrides and cross-product aliases", async () => {
    const token = await grant();
    expect(
      (
        await SELF.fetch(
          chatRequest(token, { "x-tkslopper-product": "prod_tapplet" }),
        )
      ).status,
    ).toBe(400);
    const tappletToken = await grant({
      productId: "prod_tapplet",
      environmentId: "env_tapplet",
      audience: "tapplet:test",
      capability: "text.chat.v1",
    });
    expect((await SELF.fetch(chatRequest(tappletToken))).status).toBe(403);
  });

  it("requires explicit alias and route support for structured JSON", async () => {
    const textToken = await grant();
    expect(
      (
        await SELF.fetch(
          chatRequest(textToken, undefined, {
            model: "text.chat.v1",
            messages: [{ role: "user", content: "synthetic" }],
            response_format: { type: "json_object" },
          }),
        )
      ).status,
    ).toBe(400);

    const visionToken = await grant({
      productId: "prod_tapplet",
      environmentId: "env_tapplet",
      audience: "tapplet:test",
      capability: "vision.classify.v1",
    });
    const response = await SELF.fetch(
      new Request("https://gateway.example.invalid/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${visionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "vision.classify.v1",
          input: "Return a synthetic label.",
          text: {
            format: {
              type: "json_schema",
              name: "label_result",
              strict: true,
              schema: { type: "object" },
            },
          },
          max_output_tokens: 100,
        }),
      }),
    );
    expect(response.status).toBe(200);
  });

  it("fails closed on a claim/database identity mismatch and live kill switch", async () => {
    const token = await grant();
    const segments = token.split(".");
    expect(segments).toHaveLength(3);
    const malformed = `${segments[0]}.${segments[1]}.invalid`;
    expect((await SELF.fetch(chatRequest(malformed))).status).toBe(401);
    await env.DB.prepare(
      "UPDATE token_grants SET audience = 'other:test'",
    ).run();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(401);
    await env.DB.prepare(
      "UPDATE token_grants SET audience = 'vibbit:test'",
    ).run();
    await env.DB.prepare("UPDATE entitlements SET status = 'revoked'").run();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(403);
    await env.DB.prepare("UPDATE entitlements SET status = 'active'").run();
    await env.DB.prepare(
      "UPDATE environments SET kill_switch = 1 WHERE id = 'env_vibbit'",
    ).run();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(403);
  });

  it("fails closed when a service entitlement parent is disabled or expired", async () => {
    const timestamp = now();
    await env.DB.prepare(
      `INSERT INTO service_credentials
       (id, product_id, environment_id, tenant_id, principal_id, secret_salt, secret_hash,
        capabilities_json, expires_at, created_at)
       VALUES ('service_live_parent', 'prod_vibbit', 'env_vibbit', 'tenant_fixture',
               'principal_fixture', 'salt', 'hash', '["text.chat.v1"]', ?, ?)`,
    )
      .bind(timestamp + 600, timestamp)
      .run();
    const token = await grant({
      source: "service",
      sourceRef: "service_live_parent",
    });

    expect((await SELF.fetch(chatRequest(token))).status).toBe(200);
    await env.DB.prepare(
      "UPDATE service_credentials SET disabled = 1 WHERE id = 'service_live_parent'",
    ).run();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(403);
    await env.DB.prepare(
      "UPDATE service_credentials SET disabled = 0, expires_at = ? WHERE id = 'service_live_parent'",
    )
      .bind(timestamp - 1)
      .run();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(403);
  });

  it("fails closed at authentication when the linked entitlement tuple disagrees", async () => {
    const timestamp = now();
    const jti = randomId("grant");
    const claims: GrantClaims = {
      iss: env.TOKEN_ISSUER,
      aud: "vibbit:test",
      sub: "principal_fixture",
      iat: timestamp,
      exp: timestamp + 600,
      jti,
      tks: {
        productId: "prod_vibbit",
        environmentId: "env_vibbit",
        tenantId: "tenant_fixture",
        principalId: "principal_fixture",
        capabilities: ["text.chat.v1"],
        tokenType: "dev",
      },
    };
    const token = await signGrant(claims, env.TOKEN_SIGNING_SECRET);
    let prepareCalls = 0;
    const authStatement = {
      bind() {
        return this;
      },
      first() {
        return {
          grant_id: "tgrant_fixture",
          product_id: "prod_vibbit",
          environment_id: "env_vibbit",
          tenant_id: "tenant_fixture",
          principal_id: "principal_fixture",
          audience: "vibbit:test",
          capabilities_json: '["text.chat.v1"]',
          grant_expires_at: timestamp + 600,
          revoked_at: null,
          entitlement_status: "active",
          entitlement_source: "dev",
          entitlement_expires_at: timestamp + 600,
          entitlement_product_id: "prod_tapplet",
          entitlement_environment_id: "env_tapplet",
          entitlement_tenant_id: "tenant_fixture",
          entitlement_principal_id: "principal_fixture",
          access_code_disabled: null,
          access_code_expires_at: null,
          activation_id: null,
          activation_revoked_at: null,
          product_enabled: 1,
          product_kill_switch: 0,
          environment_enabled: 1,
          environment_kill_switch: 0,
          environment_policy_version: 1,
          rpm_limit: 20,
          tpm_limit: 1_000_000,
          concurrency_limit: 2,
          daily_budget_microcents: 1_000_000,
          max_request_bytes: 8_388_608,
        };
      },
    };
    const malformedDb = {
      prepare(query: string) {
        prepareCalls += 1;
        if (!query.includes("FROM token_grants")) {
          throw new Error(
            "gateway continued after malformed entitlement identity",
          );
        }
        return authStatement;
      },
    } as unknown as D1Database;
    const response = await handleGateway(chatRequest(token), {
      ...(env as unknown as GatewayEnv),
      DB: malformedDb,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "authorization_failed" },
    });
    expect(prepareCalls).toBe(2);
  });

  it("prevents idempotency replay without storing the response payload", async () => {
    const token = await grant();
    const headers = { "idempotency-key": "fixture-request-0002" };
    expect((await SELF.fetch(chatRequest(token, headers))).status).toBe(200);
    expect((await SELF.fetch(chatRequest(token, headers))).status).toBe(409);
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM provider_attempts WHERE product_id = ?",
    )
      .bind("prod_vibbit")
      .first<{ count: number }>();
    expect(row?.count).toBe(1);
    const stored = await env.DB.prepare(
      "SELECT * FROM idempotency_keys LIMIT 1",
    ).first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(
      "SYNTHETIC_PRIVATE_PROMPT_SENTINEL",
    );
    expect(JSON.stringify(stored)).not.toContain("fixture response");
  });

  it("does not leak request payloads through logs", async () => {
    const logger = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const token = await grant();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(200);
    expect(JSON.stringify(logger.mock.calls)).not.toContain(
      "SYNTHETIC_PRIVATE_PROMPT_SENTINEL",
    );
    expect(JSON.stringify(logger.mock.calls)).not.toContain("fixture response");
    logger.mockRestore();
  });
});

describe("Stage 0 failure-path accounting", () => {
  it("uses an unambiguous identity tuple for quota and idempotency scopes", () => {
    expect(
      identityScope("product", "environment", "tenant:a", "principal"),
    ).not.toBe(
      identityScope("product", "environment", "tenant", "a:principal"),
    );
  });

  it("accounts zero and stores no attempt when intent persistence fails before dispatch", async () => {
    await env.DB.prepare(
      `CREATE TRIGGER fail_attempt_start
       BEFORE INSERT ON provider_attempts
       BEGIN SELECT RAISE(ABORT, 'synthetic attempt start failure'); END`,
    ).run();
    try {
      const token = await grant();
      const response = await SELF.fetch(
        chatRequest(token, { "idempotency-key": "start-failure-fixture-0001" }),
      );
      expect(response.status).toBe(500);
      expect(
        (
          await env.DB.prepare(
            "SELECT COUNT(*) AS count FROM provider_attempts",
          ).first<{ count: number }>()
        )?.count,
      ).toBe(0);
      const quota = await quotaState();
      expect(quota.reservations).toEqual({});
      expect(quota.reservedTodayMicrocents).toBe(0);
      expect(quota.spentTodayMicrocents).toBe(0);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_attempt_start").run();
    }
  });

  it("retries uncertain admission and zero-cost pre-dispatch cleanup", async () => {
    await env.DB.prepare(
      `CREATE TRIGGER fail_attempt_start
       BEFORE INSERT ON provider_attempts
       BEGIN SELECT RAISE(ABORT, 'synthetic attempt start failure'); END`,
    ).run();
    const operations: Array<Record<string, unknown>> = [];
    let reservationExists = false;
    const quotaStub = {
      fetch(_url: string, init?: RequestInit): Promise<Response> {
        if (typeof init?.body !== "string")
          throw new Error("synthetic quota request body was not a string");
        const operation = JSON.parse(init.body) as Record<string, unknown>;
        operations.push(operation);
        const matching = operations.filter(
          ({ operation: name }) => name === operation.operation,
        ).length;
        if (operation.operation === "acquire") {
          reservationExists = true;
          if (matching === 1)
            return Promise.reject(new Error("synthetic lost acquire response"));
          return Promise.resolve(
            Response.json({ acquired: true, existing: true }),
          );
        }
        if (matching === 1)
          return Promise.resolve(
            Response.json({ completed: false }, { status: 503 }),
          );
        reservationExists = false;
        return Promise.resolve(Response.json({ completed: true, found: true }));
      },
    };
    const quotaNamespace = {
      idFromName: () => ({ synthetic: true }),
      get: () => quotaStub,
    } as unknown as DurableObjectNamespace;
    try {
      const token = await grant();
      const response = await handleGateway(chatRequest(token), {
        ...(env as unknown as GatewayEnv),
        QUOTA: quotaNamespace,
      });
      expect(response.status).toBe(500);
      expect(operations.map(({ operation }) => operation)).toEqual([
        "acquire",
        "acquire",
        "complete",
        "complete",
      ]);
      for (const completion of operations.slice(2)) {
        expect(completion).toMatchObject({
          actualTokens: 0,
          actualCostMicrocents: 0,
        });
      }
      expect(reservationExists).toBe(false);
      expect(
        (
          await env.DB.prepare(
            "SELECT COUNT(*) AS count FROM provider_attempts",
          ).first<{ count: number }>()
        )?.count,
      ).toBe(0);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_attempt_start").run();
    }
  });

  it.each([
    { name: "a completion receipt", body: { completed: true, found: true } },
    { name: "a missing existing flag", body: { acquired: true } },
    {
      name: "a non-boolean existing flag",
      body: { acquired: true, existing: "false" },
    },
  ])(
    "fails closed and cleans up when quota admission returns $name",
    async ({ body }) => {
      const operations: Array<Record<string, unknown>> = [];
      const quotaStub = {
        fetch(_url: string, init?: RequestInit): Promise<Response> {
          if (typeof init?.body !== "string")
            throw new Error("synthetic quota request body was not a string");
          const operation = JSON.parse(init.body) as Record<string, unknown>;
          operations.push(operation);
          return Promise.resolve(
            operation.operation === "acquire"
              ? Response.json(body)
              : Response.json({ completed: true, found: true }),
          );
        },
      };
      const quotaNamespace = {
        idFromName: () => ({ synthetic: true }),
        get: () => quotaStub,
      } as unknown as DurableObjectNamespace;
      const providerFetch = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", providerFetch);
      try {
        const token = await grant();
        const response = await handleGateway(chatRequest(token), {
          ...(env as unknown as GatewayEnv),
          QUOTA: quotaNamespace,
        });
        expect(response.status).toBe(503);
        expect(providerFetch).not.toHaveBeenCalled();
        expect(operations.map(({ operation }) => operation)).toEqual([
          "acquire",
          "complete",
        ]);
        expect(operations[1]).toMatchObject({
          actualTokens: 0,
          actualCostMicrocents: 0,
        });
        expect(
          (
            await env.DB.prepare(
              "SELECT COUNT(*) AS count FROM provider_attempts",
            ).first<{ count: number }>()
          )?.count,
        ).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("exposes an unresolved reservation when pre-dispatch cleanup is unavailable", async () => {
    const operations: Array<Record<string, unknown>> = [];
    let reservationExists = false;
    const quotaStub = {
      fetch(_url: string, init?: RequestInit): Promise<Response> {
        if (typeof init?.body !== "string")
          throw new Error("synthetic quota request body was not a string");
        const operation = JSON.parse(init.body) as Record<string, unknown>;
        operations.push(operation);
        if (operation.operation === "acquire") {
          reservationExists = true;
          return Promise.reject(new Error("synthetic lost acquire response"));
        }
        return Promise.resolve(
          Response.json({ completed: false }, { status: 503 }),
        );
      },
    };
    const quotaNamespace = {
      idFromName: () => ({ synthetic: true }),
      get: () => quotaStub,
    } as unknown as DurableObjectNamespace;
    const logger = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const token = await grant();
      const response = await handleGateway(chatRequest(token), {
        ...(env as unknown as GatewayEnv),
        QUOTA: quotaNamespace,
      });
      expect(response.status).toBe(503);
      expect(operations.map(({ operation }) => operation)).toEqual([
        "acquire",
        "acquire",
        "complete",
        "complete",
      ]);
      for (const completion of operations.slice(2)) {
        expect(completion).toMatchObject({
          actualTokens: 0,
          actualCostMicrocents: 0,
        });
      }
      expect(reservationExists).toBe(true);
      expect(JSON.parse(String(logger.mock.calls.at(-1)?.[0]))).toMatchObject({
        event: "inference_request",
        status: 503,
        attempts: 0,
        quotaReservationState: "unresolved",
      });
    } finally {
      logger.mockRestore();
    }
  });

  it.each(["chat", "responses"] as const)(
    "rejects unbounded real-provider images before admission on %s",
    async (endpoint) => {
      await env.DB.prepare(
        "UPDATE aliases SET allow_images = 1, endpoint = ? WHERE id = 'alias_chat'",
      )
        .bind(endpoint)
        .run();
      const token = await grant();
      const upstream = upstreamEnv(5000);
      const routes = JSON.parse(upstream.PROVIDER_ROUTES_JSON) as Record<
        "fixture-text-v1",
        { supportsImages: boolean; endpoints: string[] }
      >;
      routes["fixture-text-v1"].supportsImages = true;
      routes["fixture-text-v1"].endpoints = [endpoint];
      upstream.PROVIDER_ROUTES_JSON = JSON.stringify(routes);
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(providerChatResponse());
      vi.stubGlobal("fetch", fetcher);
      try {
        for (const url of [
          "https://images.example.invalid/large.png",
          "data:image/png;base64,aA==",
        ]) {
          const content =
            endpoint === "chat"
              ? [{ type: "image_url", image_url: { url, detail: "low" } }]
              : [{ type: "input_image", image_url: url, detail: "high" }];
          const body = {
            model: "text.chat.v1",
            ...(endpoint === "chat"
              ? { messages: [{ role: "user", content }], max_tokens: 100 }
              : { input: [{ role: "user", content }], max_output_tokens: 100 }),
          };
          const response = await handleGateway(
            new Request(
              `https://gateway.example.invalid/v1/${endpoint === "chat" ? "chat/completions" : "responses"}`,
              {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(body),
              },
            ),
            upstream,
          );
          expect(response.status).toBe(503);
          await expect(response.json()).resolves.toMatchObject({
            error: { code: "provider_unavailable" },
          });
        }
        expect(fetcher).not.toHaveBeenCalled();
        expect(
          await env.DB.prepare(
            "SELECT count(*) AS count FROM provider_attempts",
          ).first("count"),
        ).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    {
      usage: { prompt_tokens: 500001, completion_tokens: 7 },
      input: 500001,
      output: 7,
      cost: 502,
    },
    {
      usage: { prompt_tokens: 5, completion_tokens: 1001 },
      input: 5,
      output: 1001,
      cost: 4,
    },
    { usage: { prompt_tokens: 500001 }, input: 500001, output: 100, cost: 502 },
    {
      usage: { prompt_tokens: 5, completion_tokens: 200000 },
      input: 5,
      output: 200000,
      cost: 401,
    },
    {
      usage: { prompt_tokens: 5, completion_tokens: 200001 },
      input: 5,
      output: 200001,
      cost: 402,
    },
    {
      usage: { prompt_tokens: 10000001, completion_tokens: 7 },
      input: 10000001,
      output: 7,
      cost: 10002,
    },
  ])(
    "retains measured overrun accounting for $usage",
    async ({ usage, input, output, cost }) => {
      const token = await grant();
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(providerChatResponse(usage)),
      );
      try {
        const response = await handleGateway(
          chatRequest(token),
          upstreamEnv(5000),
        );
        expect(response.status).toBe(502);
        expect(
          await env.DB.prepare(
            "SELECT input_tokens, output_tokens, cost_microcents, error_class FROM provider_attempts",
          ).first(),
        ).toMatchObject({
          input_tokens: input,
          output_tokens: output,
          cost_microcents: cost,
          error_class: "provider_protocol",
        });
        expect(await quotaState()).toMatchObject({
          spentTodayMicrocents: cost,
          reservations: {},
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(
    [false, true].flatMap((unavailable) => [
      { unavailable, input: 500001, output: 7, cost: 502 },
      { unavailable, input: 10000001, output: 7, cost: 10002 },
      { unavailable, input: 5, output: 200001, cost: 402 },
    ]),
  )(
    "preserves $input/$output overrun evidence with unavailable quota: $unavailable",
    async ({ unavailable, input, output, cost }) => {
      const token = await grant();
      const realQuota = env.QUOTA.get(
        env.QUOTA.idFromName(
          identityScope(
            "prod_vibbit",
            "env_vibbit",
            "tenant_fixture",
            "principal_fixture",
          ),
        ),
      );
      let completions = 0;
      const quotaStub = {
        async fetch(url: string, init?: RequestInit): Promise<Response> {
          if (typeof init?.body !== "string")
            throw new Error("quota body must be JSON");
          const body = JSON.parse(init.body) as { operation: string };
          if (body.operation !== "complete") return realQuota.fetch(url, init);
          completions += 1;
          if (unavailable) return new Response(null, { status: 503 });
          const result = await realQuota.fetch(url, init);
          // The first settlement committed but its acknowledgement was lost.
          return completions === 1
            ? new Response(null, { status: 503 })
            : result;
        },
      };
      const upstream = {
        ...upstreamEnv(5000),
        QUOTA: {
          idFromName: () => ({ synthetic: true }),
          get: () => quotaStub,
        } as unknown as DurableObjectNamespace,
      };
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        providerChatResponse({
          prompt_tokens: input,
          completion_tokens: output,
        }),
      );
      vi.stubGlobal("fetch", fetcher);
      try {
        const headers = { "idempotency-key": "overrun-retry-fixture-0001" };
        expect(
          (await handleGateway(chatRequest(token, headers), upstream)).status,
        ).toBe(unavailable ? 503 : 502);
        expect(completions).toBe(2);
        expect(
          (await handleGateway(chatRequest(token, headers), upstream)).status,
        ).toBe(409);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(
          await env.DB.prepare(
            "SELECT input_tokens, output_tokens, cost_microcents, error_class FROM provider_attempts",
          ).first(),
        ).toMatchObject({
          input_tokens: input,
          output_tokens: output,
          cost_microcents: cost,
          error_class: unavailable ? "attempt_started" : "provider_protocol",
        });
        if (!unavailable)
          expect(await quotaState()).toMatchObject({
            spentTodayMicrocents: cost,
            reservations: {},
          });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    {
      name: "complete zero usage",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      expectedInput: 0,
      expectedOutput: 0,
      exposesUsage: true,
    },
    {
      name: "partial usage",
      usage: { prompt_tokens: 5 },
      expectedInput: 5,
      expectedOutput: 100,
      exposesUsage: false,
    },
    {
      name: "missing usage",
      usage: undefined,
      expectedInput: undefined,
      expectedOutput: 100,
      exposesUsage: false,
    },
    {
      name: "null usage",
      usage: null,
      expectedInput: undefined,
      expectedOutput: 100,
      exposesUsage: false,
    },
  ])(
    "accounts $name without misrepresenting public usage",
    async ({ usage, expectedInput, expectedOutput, exposesUsage }) => {
      const token = await grant();
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(providerChatResponse(usage)),
      );
      try {
        const response = await handleGateway(
          chatRequest(token),
          upstreamEnv(5000),
        );
        expect(response.status).toBe(200);
        const body = await response.json<Record<string, unknown>>();
        if (exposesUsage) {
          expect(body.usage).toEqual({
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
          });
        } else {
          expect(body).not.toHaveProperty("usage");
        }
        const attempt = await env.DB.prepare(
          `SELECT input_tokens, output_tokens, cost_microcents
             FROM provider_attempts`,
        ).first<{
          input_tokens: number;
          output_tokens: number;
          cost_microcents: number;
        }>();
        expect(attempt?.output_tokens).toBe(expectedOutput);
        if (expectedInput === undefined)
          expect(attempt?.input_tokens).toBeGreaterThan(0);
        else expect(attempt?.input_tokens).toBe(expectedInput);
        const quota = await quotaState();
        expect(quota.reservations).toEqual({});
        expect(quota.spentTodayMicrocents).toBe(attempt?.cost_microcents);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("aborts one provider call at its deadline and finalizes conservative accounting", async () => {
    const token = await grant();
    const providerFetch = abortableProviderFetch();
    vi.stubGlobal("fetch", providerFetch);
    try {
      const response = await handleGateway(
        chatRequest(token, { "idempotency-key": "deadline-fixture-0001" }),
        upstreamEnv(1000),
      );
      expect(response.status).toBe(504);
      expect(providerFetch).toHaveBeenCalledTimes(1);
      expect(providerFetch.mock.calls[0]?.[1]?.signal?.reason).toBe("deadline");

      const attempt = await env.DB.prepare(
        `SELECT status_code, error_class, cost_microcents, created_at, stale_after
           FROM provider_attempts`,
      ).first<{
        status_code: number;
        error_class: string;
        cost_microcents: number;
        created_at: number;
        stale_after: number;
      }>();
      expect(attempt).toMatchObject({
        status_code: 504,
        error_class: "provider_timeout",
      });
      expect(attempt!.stale_after - attempt!.created_at).toBe(31);
      const quota = await quotaState();
      expect(quota.reservations).toEqual({});
      expect(quota.reservedTodayMicrocents).toBe(0);
      expect(quota.spentTodayMicrocents).toBe(attempt!.cost_microcents);
      const idempotency = await env.DB.prepare(
        "SELECT status, created_at, expires_at FROM idempotency_keys",
      ).first<{ status: string; created_at: number; expires_at: number }>();
      expect(idempotency?.status).toBe("failed");
      expect(idempotency!.expires_at - idempotency!.created_at).toBe(86_400);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves bounded stale provenance when attempt finalization fails", async () => {
    await env.DB.prepare(
      `CREATE TRIGGER fail_attempt_finalization
       BEFORE UPDATE ON provider_attempts
       BEGIN SELECT RAISE(ABORT, 'synthetic attempt finalization failure'); END`,
    ).run();
    const logger = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const token = await grant();
      const response = await handleGateway(
        chatRequest(token, { "idempotency-key": "finalize-fixture-0001" }),
        env,
      );
      // The provider answered and quota settled; only the D1 projection
      // failed, so the paid result is still returned and flagged.
      expect(response.status).toBe(200);
      const event = JSON.parse(String(logger.mock.calls.at(-1)?.[0])) as Record<
        string,
        unknown
      >;
      expect(event).toMatchObject({ status: 200, attemptProjection: "failed" });
      expect(event).not.toHaveProperty("quotaReservationState");
      const attempt = await env.DB.prepare(
        `SELECT status_code, error_class, cost_microcents, created_at, stale_after
           FROM provider_attempts`,
      ).first<{
        status_code: number;
        error_class: string;
        cost_microcents: number;
        created_at: number;
        stale_after: number;
      }>();
      expect(attempt).toMatchObject({
        status_code: 0,
        error_class: "attempt_started",
      });
      expect(attempt!.stale_after - attempt!.created_at).toBe(40);
      const quota = await quotaState();
      expect(quota.reservations).toEqual({});
      // The ledger settled at the fixture's reported usage (8 input and 3
      // output tokens); only the D1 projection kept its reservation ceiling.
      expect(quota.spentTodayMicrocents).toBe(
        costMicrocents(8, 1000) + costMicrocents(3, 2000),
      );
      expect(
        (
          await env.DB.prepare("SELECT status FROM idempotency_keys").first<{
            status: string;
          }>()
        )?.status,
      ).toBe("completed");
    } finally {
      logger.mockRestore();
      await env.DB.prepare("DROP TRIGGER fail_attempt_finalization").run();
    }
  });

  it.each([
    {
      name: "complete zero usage",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      expectedTokens: 0,
      expectedCost: 0,
    },
    {
      name: "partial usage",
      usage: { prompt_tokens: 5 },
      expectedTokens: 105,
      expectedCost: 2,
    },
    {
      name: "complete usage",
      usage: { prompt_tokens: 5, completion_tokens: 7 },
      expectedTokens: 12,
      expectedCost: 2,
    },
  ])(
    "preserves $name when quota completion succeeds on retry",
    async ({ usage, expectedTokens, expectedCost }) => {
      const operations: Array<Record<string, unknown>> = [];
      const quotaStub = {
        fetch(_url: string, init?: RequestInit): Promise<Response> {
          if (typeof init?.body !== "string")
            throw new Error("synthetic quota request body was not a string");
          const operation = JSON.parse(init.body) as Record<string, unknown>;
          operations.push(operation);
          const completionCount = operations.filter(
            ({ operation }) => operation === "complete",
          ).length;
          return Promise.resolve(
            operation.operation === "acquire" || completionCount === 2
              ? operation.operation === "acquire"
                ? Response.json({ acquired: true, existing: false })
                : Response.json({ completed: true, found: true })
              : Response.json({ completed: false }, { status: 503 }),
          );
        },
      };
      const quotaNamespace = {
        idFromName: () => ({ synthetic: true }),
        get: () => quotaStub,
      } as unknown as DurableObjectNamespace;
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(providerChatResponse(usage)),
      );
      try {
        const token = await grant();
        const response = await handleGateway(chatRequest(token), {
          ...upstreamEnv(5000),
          QUOTA: quotaNamespace,
        });
        expect(response.status).toBe(200);
        expect(operations.map(({ operation }) => operation)).toEqual([
          "acquire",
          "complete",
          "complete",
        ]);
        for (const completion of operations.slice(1)) {
          expect(completion).toMatchObject({
            actualTokens: expectedTokens,
            actualCostMicrocents: expectedCost,
          });
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("retries quota completion once, returns the paid result and leaves a bounded stale signal", async () => {
    const operations: Array<Record<string, unknown>> = [];
    const quotaStub = {
      fetch(_url: string, init?: RequestInit): Promise<Response> {
        if (typeof init?.body !== "string")
          throw new Error("synthetic quota request body was not a string");
        const parsed: unknown = JSON.parse(init.body);
        if (typeof parsed !== "object" || parsed === null)
          throw new Error("synthetic quota request body was not an object");
        const operation = parsed as Record<string, unknown>;
        operations.push(operation);
        return Promise.resolve(
          operation.operation === "acquire"
            ? Response.json({ acquired: true, existing: false })
            : Response.json({ completed: false }, { status: 503 }),
        );
      },
    };
    const quotaNamespace = {
      idFromName: () => ({ synthetic: true }),
      get: () => quotaStub,
    } as unknown as DurableObjectNamespace;
    const token = await grant();
    const response = await handleGateway(
      chatRequest(token, { "idempotency-key": "quota-failure-fixture-0001" }),
      { ...(env as unknown as GatewayEnv), QUOTA: quotaNamespace },
    );
    // The paid result is returned; the unsettled reservation keeps its
    // conservative charge and the attempt stays visible as stale.
    expect(response.status).toBe(200);
    expect(operations.map(({ operation }) => operation)).toEqual([
      "acquire",
      "complete",
      "complete",
    ]);
    expect(operations[0]?.reservationTtlSeconds).toBe(40);
    const attempt = await env.DB.prepare(
      `SELECT status_code, error_class, created_at, stale_after
         FROM provider_attempts`,
    ).first<{
      status_code: number;
      error_class: string;
      created_at: number;
      stale_after: number;
    }>();
    expect(attempt).toMatchObject({
      status_code: 0,
      error_class: "attempt_started",
    });
    expect(attempt!.stale_after - attempt!.created_at).toBe(40);
    expect(
      (
        await env.DB.prepare("SELECT status FROM idempotency_keys").first<{
          status: string;
        }>()
      )?.status,
    ).toBe("completed");

    await env.DB.prepare(
      "UPDATE provider_attempts SET stale_after = unixepoch()",
    ).run();
    const stale = await env.DB.prepare(
      "SELECT * FROM stale_provider_attempts",
    ).first<Record<string, unknown>>();
    expect(stale?.request_id).toMatch(/^req_/u);
    expect(stale).toMatchObject({
      product_id: "prod_vibbit",
      environment_id: "env_vibbit",
      alias: "text.chat.v1",
      policy_version: 1,
      route_id: "fixture-text-v1",
      provider: "fixture",
      resolved_model: "fixture-chat-v1",
      endpoint: "chat",
      output_tokens: 100,
    });
    expect(typeof stale?.input_tokens).toBe("number");
    expect(typeof stale?.cost_microcents).toBe("number");
    expect(typeof stale?.created_at).toBe("number");
    expect(typeof stale?.stale_after).toBe("number");
    expect(Object.keys(stale ?? {}).sort()).toEqual(
      [
        "request_id",
        "product_id",
        "environment_id",
        "alias",
        "policy_version",
        "route_id",
        "provider",
        "resolved_model",
        "endpoint",
        "input_tokens",
        "output_tokens",
        "cost_microcents",
        "created_at",
        "stale_after",
      ].sort(),
    );
  });

  it("leaves the attempt stale when quota reports an unknown completion", async () => {
    const operations: Array<Record<string, unknown>> = [];
    const quotaStub = {
      fetch(_url: string, init?: RequestInit): Promise<Response> {
        if (typeof init?.body !== "string")
          throw new Error("synthetic quota request body was not a string");
        const operation = JSON.parse(init.body) as Record<string, unknown>;
        operations.push(operation);
        return Promise.resolve(
          operation.operation === "acquire"
            ? Response.json({ acquired: true, existing: false })
            : Response.json({ completed: true, found: false }),
        );
      },
    };
    const quotaNamespace = {
      idFromName: () => ({ synthetic: true }),
      get: () => quotaStub,
    } as unknown as DurableObjectNamespace;
    const token = await grant();

    const response = await handleGateway(chatRequest(token), {
      ...(env as unknown as GatewayEnv),
      QUOTA: quotaNamespace,
    });

    expect(response.status).toBe(200);
    expect(operations.map(({ operation }) => operation)).toEqual([
      "acquire",
      "complete",
    ]);
    await expect(
      env.DB.prepare(
        "SELECT status_code, error_class FROM provider_attempts",
      ).first(),
    ).resolves.toMatchObject({
      status_code: 0,
      error_class: "attempt_started",
    });
  });
});

describe("gateway configuration", () => {
  const gatewayEnv = env as unknown as GatewayEnv;
  const legacyQuota = {
    idFromName: () => ({ synthetic: true }),
    get: () => ({
      fetch: () =>
        Promise.resolve(Response.json({ status: "ok", protocolVersion: "1" })),
    }),
  } as unknown as DurableObjectNamespace;

  it("fails closed on unknown environments and invalid global body limits", async () => {
    const healthRequest = () =>
      new Request("https://gateway.example.invalid/healthz");
    expect(
      (
        await handleGateway(healthRequest(), {
          ...gatewayEnv,
          DEPLOYMENT_ENV: "prodution",
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await handleGateway(healthRequest(), {
          ...gatewayEnv,
          MAX_BODY_BYTES: "not-a-number",
        })
      ).status,
    ).toBe(500);
  });

  it("fails health when a compatible route credential is absent, short, or reuses signing material", async () => {
    const healthRequest = () =>
      new Request("https://gateway.example.invalid/healthz");
    const configured = upstreamEnv(5000);
    for (const upstreamKey of [
      undefined,
      "too-short",
      gatewayEnv.TOKEN_SIGNING_SECRET,
    ]) {
      expect(
        (
          await handleGateway(healthRequest(), {
            ...configured,
            UPSTREAM_KEY: upstreamKey,
          })
        ).status,
      ).toBe(500);
    }
    expect((await handleGateway(healthRequest(), configured)).status).toBe(200);
  });

  it("fails readiness without routes, core bindings, or a working D1 binding", async () => {
    const healthRequest = () =>
      new Request("https://gateway.example.invalid/healthz");
    const unavailableDb = {
      prepare() {
        throw new Error("synthetic D1 outage");
      },
    } as unknown as D1Database;
    const incompatibleDb = {
      prepare() {
        return {
          first: () => Promise.resolve({ value: "old-schema" }),
        };
      },
    } as unknown as D1Database;
    const unavailableQuota = {
      idFromName: () => ({ synthetic: true }),
      get: () => ({
        fetch: () => Promise.reject(new Error("synthetic quota outage")),
      }),
    } as unknown as DurableObjectNamespace;
    for (const configured of [
      { ...gatewayEnv, PROVIDER_ROUTES_JSON: "{}" },
      { ...gatewayEnv, DB: undefined as unknown as D1Database },
      { ...gatewayEnv, QUOTA: undefined as unknown as DurableObjectNamespace },
      { ...gatewayEnv, DB: unavailableDb },
      { ...gatewayEnv, DB: incompatibleDb },
      { ...gatewayEnv, QUOTA: unavailableQuota },
      { ...gatewayEnv, QUOTA: legacyQuota },
    ]) {
      expect((await handleGateway(healthRequest(), configured)).status).toBe(
        500,
      );
    }
  });

  it("rejects the exact legacy quota protocol and passes readiness against the current coordinator", async () => {
    const healthRequest = () =>
      new Request("https://gateway.example.invalid/healthz");
    expect(
      (
        await handleGateway(healthRequest(), {
          ...upstreamEnv(5000),
          QUOTA: legacyQuota,
        })
      ).status,
    ).toBe(500);

    const quota = env.QUOTA.get(env.QUOTA.idFromName("readiness-probe"));
    await expect(
      (await quota.fetch("https://quota.internal/healthz")).json(),
    ).resolves.toEqual({ status: "ok", protocolVersion: "2" });
    expect(
      (await handleGateway(healthRequest(), upstreamEnv(5000))).status,
    ).toBe(200);
  });
});

describe("exact quota reservations", () => {
  it("calculates maximum configured rates without floating-point loss", () => {
    expect(costMicrocents(10_000_000, 1_000_000_000_000)).toBe(
      10_000_000_000_000,
    );
    expect(costMicrocents(1, 1)).toBe(1);
  });

  it("serializes concurrency and releases it on completion", async () => {
    const stub = env.QUOTA.get(
      env.QUOTA.idFromName("quota-concurrency-fixture"),
    );
    const acquire = (requestId: string) =>
      stub.fetch("https://quota.internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "acquire",
          requestId,
          reservationTtlSeconds: 60,
          estimatedTokens: 100,
          reservedCostMicrocents: 10,
          limits: {
            rpm: 10,
            tpm: 1000,
            concurrency: 1,
            dailyBudgetMicrocents: 100,
          },
        }),
      });
    const requestIds = ["request-a", "request-b"];
    const acquisitions = await Promise.all(requestIds.map(acquire));
    expect(acquisitions.map(({ status }) => status).sort()).toEqual([200, 429]);
    const acquiredRequestId =
      requestIds[acquisitions.findIndex(({ status }) => status === 200)];
    if (!acquiredRequestId)
      throw new Error("concurrency reservation had no winner");
    expect(
      (
        await stub.fetch("https://quota.internal/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            operation: "complete",
            requestId: acquiredRequestId,
            actualTokens: 80,
            actualCostMicrocents: 8,
          }),
        })
      ).status,
    ).toBe(200);
    expect((await acquire("request-c")).status).toBe(200);
  });

  it("makes repeated admission and completion idempotent by request ID", async () => {
    const stub = env.QUOTA.get(
      env.QUOTA.idFromName("quota-idempotent-fixture"),
    );
    const request = {
      operation: "acquire",
      requestId: "request-idempotent",
      reservationTtlSeconds: 60,
      estimatedTokens: 100,
      reservedCostMicrocents: 10,
      limits: {
        rpm: 10,
        tpm: 1000,
        concurrency: 2,
        dailyBudgetMicrocents: 100,
      },
    };
    const call = (body: Record<string, unknown>) =>
      stub.fetch("https://quota.internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    await expect((await call(request)).json()).resolves.toMatchObject({
      acquired: true,
      existing: false,
    });
    await expect((await call(request)).json()).resolves.toMatchObject({
      acquired: true,
      existing: true,
    });
    const completion = {
      operation: "complete",
      requestId: request.requestId,
      actualTokens: 80,
      actualCostMicrocents: 8,
    };
    expect((await call(completion)).status).toBe(200);
    await expect((await call(completion)).json()).resolves.toMatchObject({
      completed: true,
      found: false,
      knownCompleted: true,
    });
    expect(
      (
        await call({
          ...completion,
          actualCostMicrocents: completion.actualCostMicrocents + 1,
        })
      ).status,
    ).toBe(409);

    const state = await runInDurableObject(
      stub,
      async (_instance, durableState) =>
        durableState.storage.get<{
          requestsThisMinute: number;
          tokensThisMinute: number;
          spentTodayMicrocents: number;
        }>("quota"),
    );
    expect(state).toMatchObject({
      requestsThisMinute: 1,
      tokensThisMinute: 80,
      spentTodayMicrocents: 8,
    });
  });

  it("fences completed request IDs and repairs hidden duplicate reservations", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
      const stub = env.QUOTA.get(
        env.QUOTA.idFromName("quota-completed-replay-fixture"),
      );
      const call = (body: Record<string, unknown>) =>
        stub.fetch("https://quota.internal/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const acquire = (requestId: string, tokens = 100, cost = 10) =>
        call({
          operation: "acquire",
          requestId,
          reservationTtlSeconds: 60,
          estimatedTokens: tokens,
          reservedCostMicrocents: cost,
          limits: {
            rpm: 10,
            tpm: 1000,
            concurrency: 1,
            dailyBudgetMicrocents: 100,
          },
        });
      const complete = (requestId: string, tokens: number, cost: number) =>
        call({
          operation: "complete",
          requestId,
          actualTokens: tokens,
          actualCostMicrocents: cost,
        });

      expect((await acquire("completed-request")).status).toBe(200);
      expect((await complete("completed-request", 80, 8)).status).toBe(200);

      const delayedAcquire = await acquire("completed-request");
      expect(delayedAcquire.status).toBe(409);
      await expect(delayedAcquire.json()).resolves.toMatchObject({
        acquired: false,
        reason: "request_completed",
      });

      await runInDurableObject(stub, async (_instance, durableState) => {
        const state = await durableState.storage.get<{
          minuteKey: string;
          requestsThisMinute: number;
          tokensThisMinute: number;
          dayKey: string;
          reservedTodayMicrocents: number;
          reservations: Record<
            string,
            {
              estimatedTokens: number;
              reservedCostMicrocents: number;
              expiresAt: number;
              minuteKey: string;
              dayKey: string;
            }
          >;
        }>("quota");
        if (!state) throw new Error("completed quota state was not persisted");
        state.requestsThisMinute += 1;
        state.tokensThisMinute += 100;
        state.reservedTodayMicrocents += 10;
        state.reservations["completed-request"] = {
          estimatedTokens: 100,
          reservedCostMicrocents: 10,
          expiresAt: Math.floor(Date.now() / 1000) + 60,
          minuteKey: state.minuteKey,
          dayKey: state.dayKey,
        };
        await durableState.storage.put("quota", state);
      });
      await expect(
        (await complete("completed-request", 80, 8)).json(),
      ).resolves.toMatchObject({
        completed: true,
        found: false,
        knownCompleted: true,
      });

      expect((await acquire("next-request")).status).toBe(200);
      expect((await complete("next-request", 0, 0)).status).toBe(200);

      vi.setSystemTime(new Date("2026-01-01T12:01:01.000Z"));
      expect((await acquire("post-expiry-probe", 0, 0)).status).toBe(200);
      const state = await runInDurableObject(
        stub,
        async (_instance, durableState) =>
          durableState.storage.get<{
            requestsThisMinute: number;
            tokensThisMinute: number;
            spentTodayMicrocents: number;
            reservedTodayMicrocents: number;
            reservations: Record<string, unknown>;
          }>("quota"),
      );
      expect(state).toMatchObject({
        requestsThisMinute: 1,
        tokensThisMinute: 0,
        spentTodayMicrocents: 8,
        reservedTodayMicrocents: 0,
      });
      expect(Object.keys(state?.reservations ?? {})).toEqual([
        "post-expiry-probe",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a first completion after reservation expiry as unknown", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
      const stub = env.QUOTA.get(
        env.QUOTA.idFromName("quota-late-completion-fixture"),
      );
      const call = (body: Record<string, unknown>) =>
        stub.fetch("https://quota.internal/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      expect(
        (
          await call({
            operation: "acquire",
            requestId: "late-completion",
            reservationTtlSeconds: 5,
            estimatedTokens: 100,
            reservedCostMicrocents: 10,
            limits: {
              rpm: 10,
              tpm: 1000,
              concurrency: 2,
              dailyBudgetMicrocents: 100,
            },
          })
        ).status,
      ).toBe(200);

      vi.setSystemTime(new Date("2026-01-01T12:00:06.000Z"));
      const completion = await call({
        operation: "complete",
        requestId: "late-completion",
        actualTokens: 80,
        actualCostMicrocents: 8,
      });
      expect(completion.status).toBe(404);
      await expect(completion.json()).resolves.toMatchObject({
        completed: false,
        reason: "unknown_reservation",
      });
      const state = await runInDurableObject(
        stub,
        async (_instance, durableState) =>
          durableState.storage.get<{
            tokensThisMinute: number;
            spentTodayMicrocents: number;
            reservations: Record<string, unknown>;
          }>("quota"),
      );
      expect(state).toMatchObject({
        tokensThisMinute: 100,
        spentTodayMicrocents: 10,
        reservations: {},
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects budget over-reservation atomically", async () => {
    const stub = env.QUOTA.get(env.QUOTA.idFromName("quota-budget-fixture"));
    const reserve = (requestId: string) =>
      stub.fetch("https://quota.internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "acquire",
          requestId,
          reservationTtlSeconds: 60,
          estimatedTokens: 100,
          reservedCostMicrocents: 60,
          limits: {
            rpm: 10,
            tpm: 1000,
            concurrency: 2,
            dailyBudgetMicrocents: 100,
          },
        }),
      });
    const responses = await Promise.all([
      reserve("request-budget-a"),
      reserve("request-budget-b"),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 402]);
    const denied = responses.find(({ status }) => status === 402);
    if (!denied) throw new Error("budget reservation was not denied");
    await expect(denied.json()).resolves.toMatchObject({
      acquired: false,
      reason: "budget",
    });
  });

  it("does not subtract an expired prior-day reservation from the new day", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T23:59:50.000Z"));
      const stub = env.QUOTA.get(
        env.QUOTA.idFromName("quota-midnight-fixture"),
      );
      const reserve = (requestId: string, reservedCostMicrocents: number) =>
        stub.fetch("https://quota.internal/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            operation: "acquire",
            requestId,
            reservationTtlSeconds: 20,
            estimatedTokens: 1,
            reservedCostMicrocents,
            limits: {
              rpm: 10,
              tpm: 1000,
              concurrency: 10,
              dailyBudgetMicrocents: 100,
            },
          }),
        });

      expect((await reserve("prior-day", 60)).status).toBe(200);
      vi.setSystemTime(new Date("2026-01-02T00:00:01.000Z"));
      expect((await reserve("new-day", 60)).status).toBe(200);
      vi.setSystemTime(new Date("2026-01-02T00:00:11.000Z"));
      expect((await reserve("new-day-over-budget", 50)).status).toBe(402);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases expired concurrency but conservatively charges reserved spend", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
      const stub = env.QUOTA.get(
        env.QUOTA.idFromName("quota-expiry-recovery-fixture"),
      );
      const reserve = (requestId: string, reservedCostMicrocents: number) =>
        stub.fetch("https://quota.internal/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            operation: "acquire",
            requestId,
            reservationTtlSeconds: 5,
            estimatedTokens: 10,
            reservedCostMicrocents,
            limits: {
              rpm: 10,
              tpm: 1000,
              concurrency: 1,
              dailyBudgetMicrocents: 100,
            },
          }),
        });

      expect((await reserve("expired-unknown", 60)).status).toBe(200);
      vi.setSystemTime(new Date("2026-01-01T12:00:06.000Z"));
      expect((await reserve("after-expiry", 0)).status).toBe(200);
      expect(
        (
          await stub.fetch("https://quota.internal/", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              operation: "complete",
              requestId: "after-expiry",
              actualTokens: 1,
              actualCostMicrocents: 0,
            }),
          })
        ).status,
      ).toBe(200);
      expect((await reserve("over-conservative-budget", 50)).status).toBe(402);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces RPM and estimated TPM ceilings", async () => {
    const acquire = (
      scope: string,
      requestId: string,
      limits: { rpm: number; tpm: number },
      estimatedTokens: number,
    ) => {
      const stub = env.QUOTA.get(env.QUOTA.idFromName(scope));
      return stub.fetch("https://quota.internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "acquire",
          requestId,
          reservationTtlSeconds: 60,
          estimatedTokens,
          reservedCostMicrocents: 0,
          limits: {
            ...limits,
            concurrency: 10,
            dailyBudgetMicrocents: 100,
          },
        }),
      });
    };
    expect(
      (await acquire("quota-rpm-fixture", "rpm-a", { rpm: 1, tpm: 1000 }, 10))
        .status,
    ).toBe(200);
    expect(
      (await acquire("quota-rpm-fixture", "rpm-b", { rpm: 1, tpm: 1000 }, 10))
        .status,
    ).toBe(429);
    expect(
      (await acquire("quota-tpm-fixture", "tpm-a", { rpm: 10, tpm: 100 }, 60))
        .status,
    ).toBe(200);
    expect(
      (await acquire("quota-tpm-fixture", "tpm-b", { rpm: 10, tpm: 100 }, 50))
        .status,
    ).toBe(429);
  });
});

describe("student-facing gateway behaviour", () => {
  function upstreamProfileEnv(
    profile: "custom" | "openai",
    route: Record<string, unknown> = {},
  ): GatewayEnv {
    const base = upstreamEnv(5000);
    const routes = JSON.parse(base.PROVIDER_ROUTES_JSON) as Record<
      string,
      Record<string, unknown>
    >;
    routes["fixture-text-v1"] = {
      ...routes["fixture-text-v1"],
      provider: profile,
      profile,
      ...route,
    };
    return { ...base, PROVIDER_ROUTES_JSON: JSON.stringify(routes) };
  }

  function sentBody(
    fetcher: ReturnType<typeof vi.fn<typeof fetch>>,
  ): Record<string, unknown> {
    const body = fetcher.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("no provider body was sent");
    return JSON.parse(body) as Record<string, unknown>;
  }

  it("serves Claude behind the granted alias, rejects unsupported controls before admission, and accounts native usage", async () => {
    const token = await grant();
    const anthropicEnv = upstreamProfileEnv("custom", {
      adapter: "anthropic",
      provider: "anthropic",
      profile: "anthropic",
      model: "claude-haiku-5-5",
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [{ type: "text", text: "Hello from Claude" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 11,
          cache_read_input_tokens: 7,
          output_tokens: 5,
        },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    const body = {
      model: "text.chat.v1",
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 9000,
    };
    try {
      const rejected = await handleGateway(
        chatRequest(
          token,
          { "idempotency-key": "claude-validation" },
          { ...body, temperature: 0.7 },
        ),
        anthropicEnv,
      );
      expect(rejected.status).toBe(400);
      expect(fetcher).not.toHaveBeenCalled();
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM provider_attempts",
        ).first("count"),
      ).toBe(0);
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM idempotency_keys",
        ).first("count"),
      ).toBe(0);
      const response = await handleGateway(
        chatRequest(token, { "idempotency-key": "claude-validation" }, body),
        anthropicEnv,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        model: "text.chat.v1",
        choices: [
          { finish_reason: "stop", message: { content: "Hello from Claude" } },
        ],
        usage: { prompt_tokens: 18, completion_tokens: 5, total_tokens: 23 },
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(sentBody(fetcher).max_tokens).toBe(4096);
      expect(
        await env.DB.prepare(
          "SELECT provider, resolved_model, input_tokens, output_tokens FROM provider_attempts",
        ).first(),
      ).toEqual({
        provider: "anthropic",
        resolved_model: "claude-haiku-5-5",
        input_tokens: 18,
        output_tokens: 5,
      });
      const quota = await quotaState();
      expect(quota.reservedTodayMicrocents).toBe(0);
      expect(quota.spentTodayMicrocents).toBe(
        costMicrocents(18, 1000) + costMicrocents(5, 2000),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("releases quota and idempotency after a definitive Anthropic schema rejection", async () => {
    await env.DB.prepare(
      "UPDATE aliases SET allow_structured_json = 1 WHERE id = 'alias_chat'",
    ).run();
    const token = await grant();
    const anthropicEnv = upstreamProfileEnv("custom", {
      adapter: "anthropic",
      provider: "anthropic",
      profile: "anthropic",
      model: "claude-haiku-5-5",
      supportsStructuredJson: true,
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Unsupported schema",
          },
        },
        { status: 400 },
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    try {
      const headers = { "idempotency-key": "claude-schema-rejection" };
      const request = () =>
        chatRequest(token, headers, {
          model: "text.chat.v1",
          messages: [{ role: "user", content: "Return JSON" }],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "answer",
              strict: true,
              schema: {
                type: "object",
                additionalProperties: { type: "number" },
              },
            },
          },
        });
      const response = await handleGateway(request(), anthropicEnv);
      expect(response.status).toBe(400);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(await response.json()).toMatchObject({
        error: { code: "invalid_request" },
      });
      expect(await quotaState()).toMatchObject({
        reservations: {},
        reservedTodayMicrocents: 0,
        spentTodayMicrocents: 0,
      });
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM idempotency_keys",
        ).first("count"),
      ).toBe(0);
      expect(
        await env.DB.prepare(
          "SELECT status_code, cost_microcents FROM provider_attempts",
        ).first(),
      ).toEqual({ status_code: 400, cost_microcents: 0 });
      // The same key is available for an explicit caller retry, not held as a
      // completed/in-flight request, and the adapter itself never retries.
      expect((await handleGateway(request(), anthropicEnv)).status).toBe(400);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { profile: "custom" as const, field: "max_tokens" },
    { profile: "openai" as const, field: "max_completion_tokens" },
  ])(
    "sends a default output limit upstream when the client omits one ($profile)",
    async ({ profile, field }) => {
      const token = await grant();
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          providerChatResponse({ prompt_tokens: 5, completion_tokens: 2000 }),
        );
      vi.stubGlobal("fetch", fetcher);
      try {
        const response = await handleGateway(
          chatRequest(token, undefined, {
            model: "text.chat.v1",
            messages: [{ role: "user", content: "hello" }],
          }),
          upstreamProfileEnv(profile),
        );
        // More than the old implicit 1,024 tokens is now a normal answer.
        expect(response.status).toBe(200);
        const wire = sentBody(fetcher);
        expect(wire[field]).toBe(4096);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    {
      profile: "custom" as const,
      client: { max_completion_tokens: 100 },
      sent: "max_tokens",
      absent: "max_completion_tokens",
    },
    {
      profile: "openai" as const,
      client: { max_tokens: 100 },
      sent: "max_completion_tokens",
      absent: "max_tokens",
    },
  ])(
    "normalises the output limit spelling for the $profile profile",
    async ({ profile, client, sent, absent }) => {
      const token = await grant();
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(providerChatResponse({ prompt_tokens: 5 }));
      vi.stubGlobal("fetch", fetcher);
      try {
        const response = await handleGateway(
          chatRequest(token, undefined, {
            model: "text.chat.v1",
            messages: [{ role: "user", content: "hello" }],
            ...client,
          }),
          upstreamProfileEnv(profile),
        );
        expect(response.status).toBe(200);
        const wire = sentBody(fetcher);
        expect(wire[sent]).toBe(100);
        expect(wire).not.toHaveProperty(absent);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("sends the output limit on the Responses endpoint", async () => {
    const timestamp = now();
    await env.DB.prepare(
      `INSERT INTO aliases
       (id, product_id, environment_id, alias, endpoint, route_id, max_input_tokens, max_output_tokens,
        input_cost_microcents_per_million, output_cost_microcents_per_million, created_at, updated_at)
       VALUES ('alias_chat_responses', 'prod_vibbit', 'env_vibbit', 'text.chat.v1', 'responses',
               'fixture-text-v1', 500000, 2048, 1000, 2000, ?, ?)`,
    )
      .bind(timestamp, timestamp)
      .run();
    const token = await grant();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: "resp_limit",
        object: "response",
        model: "physical-fixture-v1",
        status: "completed",
        output: [
          {
            id: "msg_limit",
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    try {
      const response = await handleGateway(
        new Request("https://gateway.example.invalid/v1/responses", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "text.chat.v1", input: "hello" }),
        }),
        upstreamProfileEnv("openai", { endpoints: ["chat", "responses"] }),
      );
      expect(response.status).toBe(200);
      expect(sentBody(fetcher).max_output_tokens).toBe(2048);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clamps an oversized output request to the alias limit instead of rejecting it", async () => {
    const token = await grant();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(providerChatResponse({ prompt_tokens: 5 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const response = await handleGateway(
        chatRequest(token, undefined, {
          model: "text.chat.v1",
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 100_000,
        }),
        upstreamEnv(5000),
      );
      expect(response.status).toBe(200);
      expect(sentBody(fetcher).max_tokens).toBe(4096);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not bound a provider answer by the environment's request size limit", async () => {
    await env.DB.prepare(
      "UPDATE environments SET max_request_bytes = 2048 WHERE id = 'env_vibbit'",
    ).run();
    const token = await grant();
    const answer = "a".repeat(6000);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          id: "chatcmpl_long_answer",
          object: "chat.completion",
          model: "physical-fixture-v1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: answer },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 90 },
        }),
      ),
    );
    try {
      const response = await handleGateway(
        chatRequest(token),
        upstreamEnv(5000),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        choices: [{ message: { content: answer }, finish_reason: "stop" }],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { reported: "physical-fixture-v1-2024-07-18", status: 200 },
    { reported: "physical-fixture-v1-20240718", status: 200 },
    { reported: "physical-fixture-v1-0613", status: 200 },
    { reported: "physical-fixture-v1-mini", status: 502 },
    { reported: "other-model", status: 502 },
  ])(
    "accepts dated provider snapshots of the route model ($reported)",
    async ({ reported, status }) => {
      const token = await grant();
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          Response.json({
            id: "chatcmpl_snapshot",
            object: "chat.completion",
            model: reported,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
          }),
        ),
      );
      try {
        const response = await handleGateway(
          chatRequest(token),
          upstreamEnv(5000),
        );
        expect(response.status).toBe(status);
        if (status === 200)
          await expect(response.json()).resolves.toMatchObject({
            model: "text.chat.v1",
          });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("accepts a route's explicitly allowed alternative model name", async () => {
    const token = await grant();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          id: "chatcmpl_alternative",
          object: "chat.completion",
          model: "vendor/physical-fixture",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        }),
      ),
    );
    try {
      const response = await handleGateway(
        chatRequest(token),
        upstreamProfileEnv("custom", {
          acceptedModels: ["vendor/physical-fixture"],
        }),
      );
      expect(response.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { upstream: 400, status: 400, code: "invalid_request", charged: false },
    { upstream: 422, status: 400, code: "invalid_request", charged: false },
    {
      upstream: 429,
      status: 429,
      code: "rate_limit_exceeded",
      charged: false,
    },
    {
      upstream: 401,
      status: 502,
      code: "provider_unavailable",
      charged: false,
    },
    {
      upstream: 404,
      status: 502,
      code: "provider_unavailable",
      charged: false,
    },
    {
      upstream: 500,
      status: 502,
      code: "provider_unavailable",
      charged: true,
    },
  ])(
    "maps upstream $upstream to $status and charges only ambiguous failures",
    async ({ upstream, status, code, charged }) => {
      const token = await grant();
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          new Response(JSON.stringify({ error: { message: "synthetic" } }), {
            status: upstream,
            headers:
              upstream === 429
                ? { "content-type": "application/json", "retry-after": "7" }
                : { "content-type": "application/json" },
          }),
        ),
      );
      try {
        const response = await handleGateway(
          chatRequest(token),
          upstreamEnv(5000),
        );
        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toMatchObject({
          error: { code },
        });
        if (upstream === 429)
          expect(response.headers.get("retry-after")).toBe("7");
        const attempt = await env.DB.prepare(
          "SELECT status_code, cost_microcents FROM provider_attempts",
        ).first<{ status_code: number; cost_microcents: number }>();
        expect(attempt?.status_code).toBe(upstream);
        const quota = await quotaState();
        expect(quota.reservations).toEqual({});
        if (charged) {
          expect(attempt?.cost_microcents).toBeGreaterThan(0);
          expect(quota.spentTodayMicrocents).toBe(attempt?.cost_microcents);
        } else {
          expect(attempt?.cost_microcents).toBe(0);
          expect(quota.spentTodayMicrocents).toBe(0);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("releases the idempotency key after an uncharged upstream rate limit", async () => {
    const token = await grant();
    const headers = { "idempotency-key": "upstream-rate-limit-0001" };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("{}", {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT",
          },
        }),
      )
      .mockResolvedValueOnce(providerChatResponse({ prompt_tokens: 5 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const limited = await handleGateway(
        chatRequest(token, headers),
        upstreamEnv(5000),
      );
      expect(limited.status).toBe(429);
      // An HTTP-date Retry-After is not relayed; the default applies.
      expect(limited.headers.get("retry-after")).toBe("10");
      const retried = await handleGateway(
        chatRequest(token, headers),
        upstreamEnv(5000),
      );
      expect(retried.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects a request that can never fit the per-minute token limit", async () => {
    await env.DB.prepare(
      "UPDATE environments SET tpm_limit = 1000 WHERE id = 'env_vibbit'",
    ).run();
    const token = await grant();
    const response = await SELF.fetch(
      chatRequest(token, undefined, {
        model: "text.chat.v1",
        messages: [{ role: "user", content: "hello" }],
        max_tokens: 2000,
      }),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("retry-after")).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "invalid_request" },
    });
  });

  it("tells the client when to retry a local rate limit", async () => {
    await env.DB.prepare(
      "UPDATE environments SET rpm_limit = 1 WHERE id = 'env_vibbit'",
    ).run();
    const token = await grant();
    expect((await SELF.fetch(chatRequest(token))).status).toBe(200);
    const limited = await SELF.fetch(chatRequest(token));
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it("releases an idempotency key when the request is denied before dispatch", async () => {
    await env.DB.prepare(
      "UPDATE environments SET daily_budget_microcents = 0 WHERE id = 'env_vibbit'",
    ).run();
    const token = await grant();
    const headers = { "idempotency-key": "retry-after-denial-0001" };
    expect((await SELF.fetch(chatRequest(token, headers))).status).toBe(402);
    await env.DB.prepare(
      "UPDATE environments SET daily_budget_microcents = 1000000 WHERE id = 'env_vibbit'",
    ).run();
    expect((await SELF.fetch(chatRequest(token, headers))).status).toBe(200);
    // A dispatched request still fences its key against replay.
    expect((await SELF.fetch(chatRequest(token, headers))).status).toBe(409);
  });

  it("explains alias and streaming rejections", async () => {
    const token = await grant();
    const physical = await SELF.fetch(
      chatRequest(token, undefined, {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hello" }],
      }),
    );
    expect(physical.status).toBe(400);
    expect(
      (await physical.json<{ error: { message: string } }>()).error.message,
    ).toContain("GET /v1/models");
    const streaming = await SELF.fetch(
      chatRequest(token, undefined, {
        model: "text.chat.v1",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );
    expect(streaming.status).toBe(400);
    expect(
      (await streaming.json<{ error: { message: string } }>()).error.message,
    ).toContain("streaming is not supported");
    const both = await SELF.fetch(
      chatRequest(token, undefined, {
        model: "gpt-4o",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );
    const message = (await both.json<{ error: { message: string } }>()).error
      .message;
    expect(message).toContain("capability alias");
    expect(message).toContain("streaming is not supported");
  });

  it("serves a credential-free, route-independent direct model catalogue", async () => {
    const response = await handleGateway(
      new Request("https://gateway.example.invalid/v1/model-catalogue", {
        headers: { origin: "https://app.example.invalid" },
      }),
      { DB: env.DB } as GatewayEnv,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.has("access-control-allow-credentials")).toBe(
      false,
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    const body = await response.json<{
      object: string;
      version: number;
      data: Array<Record<string, unknown>>;
    }>();
    expect(body.object).toBe("list");
    expect(body.version).toBe(1);
    expect(body.data).toContainEqual({
      id: "claude-haiku-5-5",
      provider: "anthropic",
      display_name: "Claude Haiku 5.5",
      tier: "economy",
      is_default: true,
    });
    expect(body.data).toContainEqual({
      id: "gpt-6-luna",
      provider: "openai",
      display_name: "GPT-6 Luna",
      tier: "economy",
      is_default: true,
    });
    expect(body.data).toContainEqual({
      id: "gpt-6.1-terra",
      provider: "openai",
      display_name: "GPT-6.1 Terra",
      tier: "balanced",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "claude-fable-5-1",
      provider: "anthropic",
      display_name: "Claude Fable 5.1",
      tier: "premium",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "gpt-6.2-sol",
      provider: "openai",
      display_name: "GPT-6.2 Sol",
      tier: "balanced",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "gpt-6.2-astra",
      provider: "openai",
      display_name: "GPT-6.2 Astra",
      tier: "premium",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "claude-fable-5-2",
      provider: "anthropic",
      display_name: "Claude Fable 5.2",
      tier: "premium",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "gpt-6.3-astra",
      provider: "openai",
      display_name: "GPT-6.3 Astra",
      tier: "premium",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "claude-sonnet-5-6",
      provider: "anthropic",
      display_name: "Claude Sonnet 5.6",
      tier: "balanced",
      is_default: false,
    });
    expect(body.data).toContainEqual({
      id: "claude-opus-5-6",
      provider: "anthropic",
      display_name: "Claude Opus 5.6",
      tier: "premium",
      is_default: false,
    });
    const ids = new Set<string>();
    for (const entry of body.data) {
      expect(Object.keys(entry).sort()).toEqual([
        "display_name",
        "id",
        "is_default",
        "provider",
        "tier",
      ]);
      expect(["economy", "balanced", "premium"]).toContain(entry.tier);
      expect(entry.id).toEqual(expect.any(String));
      expect(entry.display_name).toEqual(expect.any(String));
      expect(entry.is_default).toEqual(expect.any(Boolean));
      const key = `${String(entry.provider)}:${String(entry.id)}`;
      expect(ids.has(key)).toBe(false);
      ids.add(key);
    }
    for (const provider of new Set(body.data.map((entry) => entry.provider))) {
      expect(
        body.data.filter(
          (entry) => entry.provider === provider && entry.is_default,
        ),
      ).toHaveLength(1);
    }
    // This public catalogue grants no managed access or CORS privileges.
    const managed = await SELF.fetch(
      new Request("https://gateway.example.invalid/v1/models"),
    );
    expect(managed.status).toBe(401);
    expect(managed.headers.has("access-control-allow-origin")).toBe(false);
    const preflight = await SELF.fetch(
      new Request("https://gateway.example.invalid/v1/model-catalogue", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.invalid",
          "access-control-request-method": "GET",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toBe(
      "GET, OPTIONS",
    );
    expect(preflight.headers.has("access-control-allow-headers")).toBe(false);
  });

  it("lists only the aliases the credential may call", async () => {
    const token = await grant();
    const response = await SELF.fetch(
      new Request("https://gateway.example.invalid/v1/models", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json<{
      object: string;
      data: Array<Record<string, unknown>>;
    }>();
    expect(body.object).toBe("list");
    expect(body.data).toEqual([
      {
        id: "text.chat.v1",
        object: "model",
        created: 0,
        owned_by: "tkslopper",
        endpoints: ["/v1/chat/completions"],
        max_input_tokens: 500000,
        max_output_tokens: 4096,
        supports_images: false,
        supports_reasoning_effort: false,
        supports_structured_json: false,
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("fixture-chat-v1");

    const single = await SELF.fetch(
      new Request("https://gateway.example.invalid/v1/models/text.chat.v1", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(single.status).toBe(200);
    const missing = await SELF.fetch(
      new Request(
        "https://gateway.example.invalid/v1/models/vision.classify.v1",
        { headers: { authorization: `Bearer ${token}` } },
      ),
    );
    expect(missing.status).toBe(404);
    const anonymous = await SELF.fetch(
      new Request("https://gateway.example.invalid/v1/models"),
    );
    expect(anonymous.status).toBe(401);
  });
});
