import { Inject } from "@croco/framework-context";
import {
  Controller,
  Get,
  ProblemResponses,
  Roles,
  routeProblemResponses,
  UseGuards,
} from "@croco/protocols-rest";
import { ApplicationAuthGuard, ApplicationRolesGuard, OPERATOR_ROLE } from "../routeAccess";
import { SAAS_RUNTIME_STATE_TOKEN, type SaasRuntimeState } from "../saasDemo";
import { diagnosticsRoute, healthRoute } from "./schemas";

@Controller("/ops")
export class OperationsController {
  constructor(
    @Inject(SAAS_RUNTIME_STATE_TOKEN)
    private readonly runtimeState: SaasRuntimeState,
  ) {}

  @Get(healthRoute)
  async health() {
    return this.runtimeState.current.healthService.check();
  }

  @Get(diagnosticsRoute)
  @UseGuards(ApplicationAuthGuard, ApplicationRolesGuard)
  @Roles(OPERATOR_ROLE)
  @ProblemResponses(...routeProblemResponses(diagnosticsRoute))
  async diagnostics() {
    return this.runtimeState.current.diagnosticsCollector.getReport();
  }
}
