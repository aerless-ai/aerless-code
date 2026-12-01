import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"

export { setDeviceId, setControlGeneration } from "@/runtime/server/device"
import { setControlGeneration } from "@/runtime/server/device"

export type ControlState = {
  /** The role this device paired with. Until the server answers, it is treated as view-only. */
  role: "controller" | "viewer"
  /** The device holding control, when it is not this one. */
  controller?: string
  generation: number
  loading: boolean
  error?: string
}

export type ControlEvent = {
  readonly data: { readonly sessionID?: string; readonly action?: string; readonly controllerID?: string }
}

export type ControlApi = {
  control: {
    status(
      input: { sessionID: string },
      options?: { signal?: AbortSignal },
    ): Promise<{
      controller?: string
      generation: number
      role?: "controller" | "viewer"
      clientID?: string
    }>
    claim(input: { sessionID: string }, options?: { signal?: AbortSignal }): Promise<{ generation: number }>
    presence(input: { sessionID: string }, options?: { signal?: AbortSignal }): Promise<{ expiresAt: number }>
    takeover(input: { sessionID: string }, options?: { signal?: AbortSignal }): Promise<{ generation: number }>
    release(input: { sessionID: string }, options?: { signal?: AbortSignal }): Promise<void>
  }
}

const HEARTBEAT_MS = 10_000

/** Presence heartbeats come from this screen's own refresh, so reacting to one would loop. */
export function shouldRefreshOnControlEvent(event: ControlEvent, sessionID: string): boolean {
  return event.data?.sessionID === sessionID && event.data.action !== "heartbeat"
}

/**
 * This device's control of one session. A controller claims a free lease and renews it every ten seconds; a viewer
 * only reads the status and is never writable. `events` reports `session.control` so a takeover takes effect at once.
 */
export function createSessionControl(input: {
  sessionID: Accessor<string | undefined>
  api: () => ControlApi
  events?: { on(type: string, handler: (event: ControlEvent) => void): VoidFunction }
}) {
  // A status failure leaves this view-only: the app never guesses that it may write.
  const [state, setState] = createSignal<ControlState>({ role: "viewer", generation: 0, loading: true })
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined

  const apply = (current: {
    controller?: string
    generation: number
    role?: "controller" | "viewer"
    clientID?: string
  }) => {
    const role = current.role ?? "viewer"
    setControlGeneration(current.generation)
    setState({
      role,
      controller: current.controller && current.controller !== current.clientID ? current.controller : undefined,
      generation: current.generation,
      loading: false,
    })
    return current
  }

  const status = async (sessionID: string) => apply(await input.api().control.status({ sessionID }))

  const claim = async (sessionID: string) => {
    try {
      const lease = await input.api().control.claim({ sessionID })
      setControlGeneration(lease.generation)
      setState((previous) => ({ ...previous, controller: undefined, loading: false, error: undefined }))
    } catch {
      await status(sessionID).catch(() => undefined)
    }
  }

  const takeControl = async () => {
    const sessionID = input.sessionID()
    // Only a controller token may take over; a viewer must pair again as a controller.
    if (!sessionID || state().role !== "controller") return
    try {
      const lease = await input.api().control.takeover({ sessionID })
      setControlGeneration(lease.generation)
      setState((previous) => ({ ...previous, controller: undefined, error: undefined }))
    } catch (error) {
      setState((previous) => ({
        ...previous,
        error: error instanceof Error ? error.message : "Could not take control",
      }))
    }
  }

  const refresh = async (sessionID: string) => {
    try {
      const current = await status(sessionID)
      // The first controller to open a free session claims it; a viewer only takes one of the three viewer seats.
      if (current.role === "controller" && !current.controller) await claim(sessionID)
      if (current.role === "viewer") await input.api().control.presence({ sessionID })
    } catch (error) {
      setState({ role: "viewer", generation: 0, loading: false, error: String(error) })
    }
  }

  const heartbeat = async (sessionID: string) => {
    const current = state()
    try {
      // A viewer renews its seat too, so the three-viewer cap tracks live devices rather than stale rows.
      if (current.role === "viewer") return void (await input.api().control.presence({ sessionID }))
      await claim(sessionID)
    } catch {
      await status(sessionID).catch(() => undefined)
    }
  }

  createEffect(() => {
    const sessionID = input.sessionID()
    clearInterval(timer)
    if (!sessionID) return
    stopped = false
    void refresh(sessionID)
    timer = setInterval(() => {
      if (!stopped) void heartbeat(sessionID).catch(() => undefined)
    }, HEARTBEAT_MS)
  })

  // A takeover by another device, or a release, changes this screen without waiting for the next poll.
  createEffect(() => {
    const sessionID = input.sessionID()
    const events = input.events
    if (!sessionID || !events) return
    const stop = events.on("session.control", (event) => {
      if (!shouldRefreshOnControlEvent(event, sessionID)) return
      void refresh(sessionID)
    })
    onCleanup(stop)
  })

  onCleanup(() => {
    stopped = true
    clearInterval(timer)
    const sessionID = input.sessionID()
    if (sessionID)
      void input
        .api()
        .control.release({ sessionID })
        .catch(() => undefined)
  })

  return {
    state,
    /** True when this device may send prompts or approvals. */
    writable: () =>
      state().role === "controller" &&
      !state().controller &&
      !state().loading &&
      !state().error &&
      state().generation > 0,
    takeControl,
  }
}
