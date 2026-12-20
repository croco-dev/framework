export function renderControllerTemplate(className: string, kebab: string): string {
  const camel = className.charAt(0).toLowerCase() + className.slice(1);

  return `import {
  Body,
  Controller,
  Delete,
  defineRouteContract,
  Get,
  HttpMethod,
  Param,
  Post,
  Put,
  type RouteBody,
  type RouteParam,
  type RouteResponse,
} from "@croco/protocols-rest";
import { z } from "zod";

const ${camel}Schema = z.object({
  id: z.string(),
});
const ${camel}IdParamsSchema = z.object({
  id: z.string(),
});
const create${className}BodySchema = z.object({});
const update${className}BodySchema = z.object({});

export const create${className}Route = defineRouteContract({
  id: "${kebab}.create",
  method: HttpMethod.POST,
  path: "/${kebab}",
  operationId: "create${className}",
  body: create${className}BodySchema,
  response: ${camel}Schema,
  problems: [],
});

export const findAll${className}Route = defineRouteContract({
  id: "${kebab}.list",
  method: HttpMethod.GET,
  path: "/${kebab}",
  operationId: "list${className}",
  response: z.array(${camel}Schema),
  problems: [],
});

export const find${className}ByIdRoute = defineRouteContract({
  id: "${kebab}.get",
  method: HttpMethod.GET,
  path: "/${kebab}/:id",
  operationId: "get${className}ById",
  params: ${camel}IdParamsSchema,
  response: ${camel}Schema,
  problems: [],
});

export const update${className}Route = defineRouteContract({
  id: "${kebab}.update",
  method: HttpMethod.PUT,
  path: "/${kebab}/:id",
  operationId: "update${className}",
  params: ${camel}IdParamsSchema,
  body: update${className}BodySchema,
  response: ${camel}Schema,
  problems: [],
});

export const delete${className}Route = defineRouteContract({
  id: "${kebab}.delete",
  method: HttpMethod.DELETE,
  path: "/${kebab}/:id",
  operationId: "delete${className}",
  params: ${camel}IdParamsSchema,
  response: ${camel}Schema,
  problems: [],
});

@Controller("/${kebab}")
export class ${className}Controller {
  @Post(create${className}Route)
  async create(
    @Body(create${className}Route) body: RouteBody<typeof create${className}Route>,
  ): Promise<RouteResponse<typeof create${className}Route>> {
    void body;
    return { id: "" };
  }

  @Get(findAll${className}Route)
  async findAll(): Promise<RouteResponse<typeof findAll${className}Route>> {
    return [];
  }

  @Get(find${className}ByIdRoute)
  async findById(
    @Param(find${className}ByIdRoute, "id") id: RouteParam<typeof find${className}ByIdRoute, "id">,
  ): Promise<RouteResponse<typeof find${className}ByIdRoute>> {
    return { id };
  }

  @Put(update${className}Route)
  async update(
    @Param(update${className}Route, "id") id: RouteParam<typeof update${className}Route, "id">,
    @Body(update${className}Route) body: RouteBody<typeof update${className}Route>,
  ): Promise<RouteResponse<typeof update${className}Route>> {
    void body;
    return { id };
  }

  @Delete(delete${className}Route)
  async delete(
    @Param(delete${className}Route, "id") id: RouteParam<typeof delete${className}Route, "id">,
  ): Promise<RouteResponse<typeof delete${className}Route>> {
    return { id };
  }
}
`;
}
