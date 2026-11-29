/**
 * What `AuthProvider` actually puts on the context, which is a different
 * question from how the guards read it.
 *
 * `routeGuards.test.tsx` pins what `RoleRoute` does for a given auth state,
 * with `useAuth` mocked. It cannot catch the provider reporting a state the
 * guards cannot survive — and it was: `loading` was cleared as soon as the
 * *session* resolved, while the roles were still in flight, so every direct
 * load of /operator saw `{ user, roles: [] }` and redirected the operator
 * home.
 *
 * The window has to be pinned at the one moment it exists: after the provider
 * has asked for the roles and before that query answers. `rolesQueried` is how
 * the test knows the session has been processed without reading `loading`,
 * which is the thing under test.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "../AuthContext";

const h = vi.hoisted(() => {
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    gate,
    /** Lets the user_roles query answer; until then it stays outstanding. */
    release: () => open(),
    state: {
      session: null as null | { user: { id: string; email: string } },
      rolesQueried: false,
    },
  };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      getSession: async () => ({ data: { session: h.state.session } }),
    },
    from: () => {
      h.state.rolesQueried = true;
      return {
        select: () => ({
          eq: async () => {
            await h.gate;
            return { data: [{ role: "operator" }], error: null };
          },
        }),
      };
    },
  },
}));

const Probe = () => {
  const { loading, roles } = useAuth();
  return <p>{loading ? "Loading…" : roles.join(",") || "no roles"}</p>;
};

beforeEach(() => {
  h.state.session = null;
  h.state.rolesQueried = false;
});

describe("AuthProvider", () => {
  it("stays loading until the roles arrive, not just until the session does", async () => {
    h.state.session = { user: { id: "op1", email: "op@shuttlebook.test" } };
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );

    // The session has been processed: the roles query is out but unanswered.
    await waitFor(() => expect(h.state.rolesQueried).toBe(true));
    await act(async () => {});
    expect(screen.getByText("Loading…")).toBeInTheDocument();

    h.release();
    await waitFor(() => expect(screen.getByText("operator")).toBeInTheDocument());
  });

  it("stops loading for a visitor with no session", async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );

    await waitFor(() => expect(screen.getByText("no roles")).toBeInTheDocument());
    expect(h.state.rolesQueried).toBe(false);
  });
});
