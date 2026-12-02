import { type AuthProvider, type AuthUser, getHeaderValue } from "@croco/auth-core";
import { OPERATOR_ROLE } from "../routeAccess";

export const FIXTURE_OPERATOR: AuthUser = {
  id: "fixture-operator",
  roles: [OPERATOR_ROLE],
  permissions: [],
};

export const FIXTURE_MEMBER: AuthUser = {
  id: "fixture-member",
  roles: ["user"],
  permissions: [],
};

/**
 * Test and smoke fixture for zero-credential apps: `Authorization: Bearer <principal id>` selects one of the given
 * principals. Only code passes it to `createCrocoApp`; deployed apps authenticate through the profile's provider.
 */
export function createFixtureAuthProvider(
  principals: readonly AuthUser[] = [FIXTURE_OPERATOR, FIXTURE_MEMBER],
): AuthProvider<Request> {
  const byId = new Map(principals.map((principal) => [principal.id, principal]));
  return {
    async authenticate(request) {
      const header = getHeaderValue(request, "authorization");
      const id = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
      return (id === undefined ? undefined : byId.get(id)) ?? null;
    },
  };
}

export function fixtureAuthorization(principal: AuthUser): Record<string, string> {
  return { authorization: `Bearer ${principal.id}` };
}
