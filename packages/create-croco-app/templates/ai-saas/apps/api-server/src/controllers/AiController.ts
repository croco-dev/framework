import { type AuthUser, User } from "@croco/auth-core";
import { Inject } from "@croco/framework-context";
import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  ProblemResponses,
  type RouteBody,
  routeProblemResponses,
  UseGuards,
} from "@croco/protocols-rest";
import {
  aiInvocationsRoute,
  aiUsageRoute,
  generateAiRoute,
  OPTIONAL_TENANT_ID_HEADER_SCHEMA,
} from "./aiSchemas";
import { AI_SAAS_RUNTIME_STATE_TOKEN, type AiSaasRuntimeState } from "../aiSaas";
import { ApplicationAuthGuard } from "../routeAccess";

@Controller("/ai")
@UseGuards(ApplicationAuthGuard)
export class AiController {
  constructor(
    @Inject(AI_SAAS_RUNTIME_STATE_TOKEN)
    private readonly runtimeState: AiSaasRuntimeState,
  ) {}

  @Post(generateAiRoute)
  @ProblemResponses(...routeProblemResponses(generateAiRoute))
  async generate(
    @User() principal: AuthUser,
    @Header("x-tenant-id", OPTIONAL_TENANT_ID_HEADER_SCHEMA) tenantId: string | undefined,
    @Body(generateAiRoute) body: RouteBody<typeof generateAiRoute>,
  ) {
    const service = this.runtimeState.current.service;
    return service.generateText({
      tenantId: await service.authorizeTenant(principal, tenantId),
      requestId: body.requestId,
      prompt: body.prompt,
      modelId: body.modelId,
    });
  }

  @Get(aiUsageRoute)
  @ProblemResponses(...routeProblemResponses(aiUsageRoute))
  async usage(
    @User() principal: AuthUser,
    @Header("x-tenant-id", OPTIONAL_TENANT_ID_HEADER_SCHEMA) tenantId: string | undefined,
  ) {
    const service = this.runtimeState.current.service;
    return service.getUsageState(await service.authorizeTenant(principal, tenantId));
  }

  @Get(aiInvocationsRoute)
  @ProblemResponses(...routeProblemResponses(aiInvocationsRoute))
  async invocations(
    @User() principal: AuthUser,
    @Header("x-tenant-id", OPTIONAL_TENANT_ID_HEADER_SCHEMA) tenantId: string | undefined,
  ) {
    const service = this.runtimeState.current.service;
    return service.listInvocationLogs(await service.authorizeTenant(principal, tenantId));
  }
}
