import { Suspense, createElement, use } from "react";
import type { ReactNode } from "react";
import { DeferredRegionUnknownError, placedRegion, readPlacedRegion } from "./deferredRegions";
import type { DeferredRegionReader, PlacedRegionResult } from "./deferredRegions";
import type { DeferredRegionDefinition } from "../routes/shell";

export type DeferredRegionOutletProps<Value> = {
  readonly reader: DeferredRegionReader | undefined;
  readonly fallback: ReactNode;
  readonly errorFallback?: ReactNode;
  readonly children: (value: Value) => ReactNode;
};

export type PlacedDeferredRegion<Value> = DeferredRegionDefinition<Value> & {
  readonly Outlet: (props: DeferredRegionOutletProps<Value>) => ReactNode;
};

/** Declare a request-scoped SSR region to render at one or more explicit outlets. */
export function defineDeferredRegion<Value>(
  options: DeferredRegionDefinition<Value>,
): PlacedDeferredRegion<Value> {
  const definition = {
    ...options,
    [placedRegion]: true,
    Outlet({
      reader,
      fallback,
      errorFallback = fallback,
      children,
    }: DeferredRegionOutletProps<Value>) {
      const result = reader?.[readPlacedRegion]?.(definition);
      if (!result) {
        throw new DeferredRegionUnknownError(definition.id);
      }
      return createElement(
        Suspense,
        { fallback },
        createElement(DeferredRegionContent<Value>, { result, errorFallback, render: children }),
      );
    },
  };
  return Object.freeze(definition);
}

function DeferredRegionContent<Value>({
  result,
  errorFallback,
  render,
}: {
  readonly result: Promise<PlacedRegionResult<Value>>;
  readonly errorFallback: ReactNode;
  readonly render: (value: Value) => ReactNode;
}): ReactNode {
  const outcome = use(result);
  return outcome.status === "loaded" ? render(outcome.value) : errorFallback;
}
