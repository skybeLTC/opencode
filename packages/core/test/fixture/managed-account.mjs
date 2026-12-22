// Loader and pin fixture only; it cannot register a real issuer or route.
export default {
  abi: 1,
  id: "fixture-managed-account",
  integrationID: "fixture-integration",
  methods: [{ native: "fixture-issuer", slot: "fixture-slot", label: "Fixture method" }],
  catalog: {
    providerID: "fixture-provider",
    subscription: "fixture-subscription",
    package: "fixture-package",
    select: () => [],
  },
  grant: { accountClaim: () => undefined, allowsRefresh: () => false },
  request: {
    baseURL: "https://adapter.example.invalid",
    path: "/fixture",
    acceptsPackage: () => false,
    accountHeaders: () => ({}),
  },
}
