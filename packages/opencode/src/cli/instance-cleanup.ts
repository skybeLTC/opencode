import { errorMessage } from "@/util/error"

export async function withInstanceCleanup<A>(
  run: () => Promise<A>,
  dispose: () => Promise<void>,
  reportCleanupFailure = (error: unknown) => console.error("Instance cleanup failed:", errorMessage(error)),
): Promise<A> {
  let result: A
  try {
    result = await run()
  } catch (primary) {
    try {
      await dispose()
    } catch (cleanup) {
      reportCleanupFailure(cleanup)
    } finally {
      // Do not wrap the original CliError or change what the CLI formatter sees.
      throw primary
    }
  }
  await dispose()
  return result
}
