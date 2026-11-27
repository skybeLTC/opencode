import { InstanceRuntime } from "../project/instance-runtime"
import { context } from "../project/instance-context"
import { withInstanceCleanup } from "./instance-cleanup"

export async function bootstrap<T>(directory: string, cb: () => Promise<T>) {
  const ctx = await InstanceRuntime.load({ directory })
  return withInstanceCleanup(() => context.provide(ctx, cb), () => InstanceRuntime.disposeInstance(ctx))
}
