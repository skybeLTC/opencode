type Role = "decision" | "child"
type Route = { role: Role; endpoint: string; send: (request: Request) => Promise<Response> }

// Mock pilot guard. The allowance is consumed even on transport failure:
// following a redirect or a retry would be another upstream request.
export function requestGate(routes: readonly Route[], limits: Readonly<Record<Role, number>>, remaining?: Record<Role, number>) {
  const allowed = new Map(routes.map((route) => [route.endpoint, route]))
  const sent = { decision: 0, child: 0 }
  const blocked = { endpoint: 0, method: 0, budget: 0 }
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const route = allowed.get(request.url)
    if (!route) {
      blocked.endpoint++
      throw new Error("Pilot guard blocked endpoint before send")
    }
    if (request.method !== "POST") {
      blocked.method++
      throw new Error("Pilot guard blocked method before send")
    }
    if (sent[route.role] >= limits[route.role] || (remaining && remaining[route.role] <= 0)) {
      blocked.budget++
      throw new Error("Pilot guard blocked request above budget before send")
    }
    sent[route.role]++
    if (remaining) remaining[route.role]--
    return route.send(new Request(request, { redirect: "error" }))
  }
  return { fetch, sent, blocked }
}
