import {
  AUTH_PROVIDER_TOKEN,
  AuthGuard,
  type AuthProvider,
  ForbiddenProblem,
  type RouteExecutionContext,
} from "@croco/auth-core";
import { Component, type Guard, InjectOptional } from "@croco/framework-context";
import { type ExecutionContext, RolesGuard } from "@croco/protocols-rest";

/**
 * Role an authenticated principal needs for the `/ops/*` operator routes. The Better Auth admin plugin
 * issues it as the user's `role`; other auth providers must map their operator claim to it.
 */
export const OPERATOR_ROLE = "admin";

/**
 * Route guards are resolved from the generated DI graph, which only scans application sources. Package guards are
 * wrapped here so the graph registers them and binds the profile's auth provider; a package `AuthGuard` used
 * directly would be constructed without a provider and reject every request.
 */
@Component()
export class ApplicationAuthGuard implements Guard<RouteExecutionContext> {
  private readonly authGuard: AuthGuard;

  constructor(@InjectOptional(AUTH_PROVIDER_TOKEN) authProvider?: AuthProvider) {
    this.authGuard = new AuthGuard(authProvider);
  }

  canActivate(context: RouteExecutionContext): Promise<boolean> {
    return this.authGuard.canActivate(context);
  }
}

/**
 * Admits principals holding one of the `@Roles(...)` declared on the route. Denial throws `ForbiddenProblem` so
 * route contracts can declare the 403 they answer.
 */
@Component()
export class ApplicationRolesGuard implements Guard<ExecutionContext> {
  private readonly rolesGuard = new RolesGuard();

  canActivate(context: ExecutionContext): boolean {
    if (!this.rolesGuard.canActivate(context)) {
      throw new ForbiddenProblem();
    }
    return true;
  }
}
