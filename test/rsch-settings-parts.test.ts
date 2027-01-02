import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type {
  SettingsSection,
  StandardSettingsSectionsInput,
} from "@agent-fabric/core/ui";

const seen = vi.hoisted(() => ({
  input: undefined as unknown,
  built: undefined as unknown,
  shown: undefined as unknown,
}));

/** Records what the page gives core and what it gives the settings page. */
vi.mock("@agent-fabric/core/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agent-fabric/core/ui")>();
  return {
    ...actual,
    standardSettingsSections: (input: StandardSettingsSectionsInput) => {
      seen.input = input;
      seen.built = actual.standardSettingsSections(input);
      return seen.built;
    },
    SettingsPage: ({ sections }: { sections: SettingsSection[] }) => {
      seen.shown = sections;
      return null;
    },
  };
});

beforeEach(() => {
  seen.input = seen.built = seen.shown = undefined;
});

type Who = {
  role: "admin" | "user";
  authMethod: "local" | "oidc" | "unreadable";
};

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

/** Loads the settings page as `who` and runs `check` on what core was given. */
async function onLoaded(
  who: Who,
  check: (
    input: StandardSettingsSectionsInput,
    draw: (id: string) => Promise<Document>,
  ) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "http://rsch.test/settings",
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const user = { id: "u1", username: "u", role: who.role };
  const replies: Record<string, unknown> = {
    "/api/auth/capabilities": { localEnabled: true },
    "/api/auth/me": {
      openDev: false,
      oidcEnabled: true,
      user,
      ...(who.authMethod === "unreadable" ? {} : { authMethod: who.authMethod }),
    },
    "/api/auth/session": { user, actor: { authMethod: who.authMethod } },
    "/api/settings": { values: {} },
    "/api/providers": { providers: [], types: [] },
  };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((async (
    url: string,
  ) => {
    if (who.authMethod === "unreadable" && url === "/api/auth/session") {
      throw new TypeError("offline");
    }
    return Response.json(replies[url] ?? {}, {
      status: url in replies ? 200 : 404,
    });
  }) as never);
  const { createRoot } = await import("react-dom/client");
  const { default: RschSettings } =
    await import("../src/components/Settings/RschSettings");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(RschSettings)));
    await settle();
    assert.ok(seen.input, "the settings sections were not built");
    await check(seen.input as StandardSettingsSectionsInput, async (id) => {
      const section = (seen.shown as SettingsSection[]).find(
        (item) => item.id === id,
      );
      assert.ok(section, `missing section ${id}`);
      const host = dom.window.document.createElement("div");
      dom.window.document.body.appendChild(host);
      const view = createRoot(host);
      await act(async () =>
        view.render(
          section.render({ canEdit: true, lockedReason: undefined }) as never,
        ),
      );
      return dom.window.document;
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    fetchMock.mockRestore();
    dom.window.close();
  }
}

test("a local admin: sign-in data goes through the authentication option", async () => {
  await onLoaded({ role: "admin", authMethod: "local" }, async (input) => {
    const { oidcSettings, ...signIn } =
      input.authentication as unknown as Record<string, unknown>;
    assert.ok(React.isValidElement(oidcSettings));
    assert.deepEqual(signIn, {
      oidcEnabled: true,
      authMethod: "local",
      canChangeOwnPassword: true,
      localEnabled: true,
      isAdmin: true,
      currentUserId: "u1",
      baseUrl: "/api/auth/local-users",
    });
  });
});

test("an OIDC viewer gets no OIDC settings and no password form", async () => {
  await onLoaded({ role: "user", authMethod: "oidc" }, async (input) => {
    const signIn = input.authentication as unknown as Record<string, unknown>;
    assert.equal(signIn.oidcSettings, undefined);
    assert.equal(signIn.authMethod, "oidc");
    assert.equal(signIn.canChangeOwnPassword, false);
    assert.equal(signIn.isAdmin, false);
  });
});

test("an unreadable sign-in method keeps the page and hides the password form", async () => {
  await onLoaded({ role: "user", authMethod: "unreadable" }, async (input) => {
    const signIn = input.authentication as unknown as Record<string, unknown>;
    assert.equal(signIn.authMethod, undefined);
    assert.equal(signIn.canChangeOwnPassword, false);
  });
});

test("an admin gets the real agents section (agents: true)", async () => {
  await onLoaded({ role: "admin", authMethod: "local" }, async (input) => {
    assert.equal(input.agents, true);
  });
});

test("the API key panel is set up through the apiKeys option", async () => {
  await onLoaded({ role: "admin", authMethod: "local" }, async (input) => {
    const keys = input.apiKeys as unknown as {
      api?: { list: unknown };
      scopes?: { id: string }[];
      defaultScopes?: string[];
      canManageAll?: boolean;
    };
    assert.equal(typeof keys.api?.list, "function");
    assert.ok(keys.scopes?.some((scope) => scope.id === "rsch:admin"));
    assert.ok(keys.defaultScopes?.includes("rsch:search:read"));
    assert.equal(keys.canManageAll, true);
  });
});

for (const role of ["admin", "user"] as const) {
  test(`${role}: API key form offers rsch:data:* from API_KEY_SCOPES and defaults add rsch:data:read only`, async () => {
    const { API_KEY_SCOPES } = await import("../src/lib/auth/apiKeys");
    const expectedOffered =
      role === "admin"
        ? [...API_KEY_SCOPES]
        : API_KEY_SCOPES.filter(
            (s) => s !== "rsch:config:write" && s !== "rsch:admin",
          );
    await onLoaded({ role, authMethod: "local" }, async (input) => {
      const keys = input.apiKeys as unknown as {
        scopes?: { id: string }[];
        defaultScopes?: string[];
      };
      assert.deepEqual(
        keys.scopes?.map((s) => s.id),
        expectedOffered,
      );
      assert.deepEqual(keys.defaultScopes, [
        "rsch:search:read",
        "rsch:research:run",
        "rsch:rag:read",
        "rsch:rag:write",
        "rsch:data:read",
      ]);
    });
  });
}

test("the API key panel shows core's MCP client configuration for this service", async () => {
  await onLoaded({ role: "user", authMethod: "local" }, async (input) => {
    const keys = input.apiKeys as unknown as { mcp?: unknown };
    assert.deepEqual(keys.mcp, {
      serverName: "af_rsch",
      keyPlaceholder: "af_rsch_live_YOUR_API_KEY",
    });
  });
});

for (const role of ["admin", "user"] as const) {
  test(`${role}: the key client sends search, cursor and inactive to /api/keys`, async () => {
    await onLoaded({ role, authMethod: "local" }, async (input) => {
      const { api } = input.apiKeys as unknown as {
        api: { list(query?: object): Promise<unknown> };
      };
      const urls: string[] = [];
      vi.mocked(globalThis.fetch).mockImplementation((async (url: string) => {
        urls.push(url);
        return Response.json({ items: [], nextCursor: "next" });
      }) as never);
      const page = await api.list({ q: "a b", cursor: "c1", includeInactive: true });
      await api.list({ includeInactive: false });
      assert.deepEqual(page, { items: [], nextCursor: "next" });
      const all = role === "admin" ? "all=true&" : "";
      assert.deepEqual(urls, [
        `/api/keys?${all}q=a+b&cursor=c1&include=inactive`,
        role === "admin" ? "/api/keys?all=true" : "/api/keys",
      ]);
    });
  });

  test(`${role}: the APK link is an own section without a second MCP snippet`, async () => {
    await onLoaded({ role, authMethod: "local" }, async (input, draw) => {
      assert.ok(input.own?.some((section) => section.id === "clients"));
      const document = await draw("clients");
      assert.doesNotMatch(document.body.textContent!, /MCP Client Configuration|mcpServers/);
      assert.ok(
        document.querySelector('a[href="/api/downloads/android"][download]'),
      );
    });
  });
}

test("core's sections reach the settings page as built", async () => {
  await onLoaded({ role: "admin", authMethod: "local" }, async () => {
    // A .map() or .filter() on the result would give another array.
    assert.equal(seen.shown, seen.built);
  });
});

test("pinning: chat, search, scraping, and clients own sections cannot conform to core standard sections", async () => {
  // 1. Non-admin users do not get core's `general` section, and core's `preferences`
  // panel has no `autoMediaSearch` switch or Android APK download link.
  await onLoaded({ role: "user", authMethod: "local" }, async (input, draw) => {
    const builtIds = (seen.built as SettingsSection[]).map((s) => s.id);
    assert.ok(!builtIds.includes("general"), "general is admin-only in core");
    assert.ok(input.own?.some((s) => s.id === "chat"), "chat must be in own for all users");
    assert.ok(input.own?.some((s) => s.id === "clients"), "clients must be in own for all users");
    const chatDoc = await draw("chat");
    assert.match(chatDoc.body.textContent!, /Auto video & image search/);
  });

  // 2. Admin users get search (labelled string input for `search` document) and
  // scraping (`/api/scraping-settings` + `/api/scraping-settings/test`), which
  // GeneralSettingsPanel / InfrastructurePanel do not support.
  await onLoaded({ role: "admin", authMethod: "local" }, async (input, draw) => {
    const ownIds = (input.own ?? []).map((s) => s.id);
    assert.deepEqual(ownIds, ["chat", "search", "scraping", "clients"]);
    const searchDoc = await draw("search");
    const searxInput = [...searchDoc.querySelectorAll("input")].find(
      (el) => el.placeholder === "http://localhost:4000",
    );
    assert.ok(searxInput, "search must render a string input, not a JSON document textarea");
  });
});
