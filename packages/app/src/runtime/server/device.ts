// This device's id, sent on every call, and the control generation of the session it is changing. A getter keeps the
// value live: the generated client reads the headers when it sends each request.
const state: { clientId?: string; generation?: number } = {}

export function setDeviceId(id: string) {
  state.clientId = id
}

export function setControlGeneration(generation: number) {
  state.generation = generation
}

export function deviceHeaders() {
  return {
    get "x-opencode-client-id"(): string {
      return state.clientId ?? ""
    },
    get "x-opencode-control-generation"(): string {
      return state.generation === undefined ? "" : String(state.generation)
    },
  }
}
