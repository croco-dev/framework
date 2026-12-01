import { Container } from "../../index";
import type { Constructor } from "../../index";

export function registerSourceLocationFixture(token: Constructor): void {
  Container.register(token, "singleton");
}
