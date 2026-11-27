import { Schema } from "effect"
import { InstanceRegistry, registerDisposer, type Generation } from "@/effect/instance-registry"

// This override belongs to one instance generation in the current OpenCode server process.
// It is never written into opencode.jsonc.
export class GenerationClosedError extends Schema.TaggedErrorClass<GenerationClosedError>()(
  "TaskRouterRuntime.GenerationClosedError",
  { message: Schema.String },
) {}

const overrides = new Map<Generation, boolean>()

registerDisposer(async (generation) => {
  overrides.delete(generation)
})

export function status(generation: Generation, config: { enabled?: boolean } | undefined) {
  const configured = config !== undefined
  const defaultEnabled = configured && config.enabled !== false
  const overridden = overrides.has(generation)
  return {
    configured,
    defaultEnabled,
    enabled: configured && (overrides.get(generation) ?? defaultEnabled),
    overridden,
  }
}

function assertOpen(generation: Generation) {
  if (InstanceRegistry.isClosing(generation))
    throw new GenerationClosedError({ message: "Instance generation is closing" })
}

export function set(generation: Generation, config: { enabled?: boolean } | undefined, enabled: boolean) {
  if (!config) throw new Error("Task model router is not configured")
  assertOpen(generation)
  overrides.set(generation, enabled)
  return status(generation, config)
}

export function reset(generation: Generation, config: { enabled?: boolean } | undefined) {
  assertOpen(generation)
  overrides.delete(generation)
  return status(generation, config)
}
