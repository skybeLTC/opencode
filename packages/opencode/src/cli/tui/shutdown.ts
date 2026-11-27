export async function shutdownSteps(steps: {
  disposeInstances: () => Promise<void>
  stopServer: () => Promise<void>
  removeListeners: () => void
}) {
  const failures: { step: keyof typeof steps; error: unknown }[] = []
  for (const step of ["disposeInstances", "stopServer", "removeListeners"] as const) {
    try {
      await steps[step]()
    } catch (error) {
      failures.push({ step, error })
    }
  }
  return failures
}
