import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"

export { setDeviceId, setControlGeneration } from "@/runtime/server/device"
import { setControlGeneration } from "@/runtime/server/device"

export type ControlState = {
  /** The role this device paired with. */
  role: "controller" | "viewer"
  /** The device holding control, when it is not this one. */
  controller?: string
  generation: number
  loading: boolean
  error?: string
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
    claim(
      input: { sessionID: string },
      options?: { signal?: AbortSignal },
    ): Promise<{ generation: number; token?: string }>
    takeover(
      input: { sessionID: string },
      options?: { signal?: AbortSignal },
    ): Promise<{
      generation: number
      token?: string
    }>
    release(input: { sessionID: string }, options?: { signal?: AbortSignal }): Promise<void>
  }
}

const HEARTBEAT_MS = 10_000

/**
 * This device's control of one session: it claims the lease when free, renews it every ten seconds, and reports when
 * another device holds it. `onToken` receives a controller token after a takeover so the connection can use it.
 */
export function createSessionControl(input: {
  sessionID: Accessor<string | undefined>
  api: () => ControlApi
  onToken?: (token: string) => void
}) {
  const [state, setState] = createSignal<ControlState>({ role: "controller", generation: 0, loading: true })
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined

  const adopt = (result: { generation: number; token?: string }) => {
    setControlGeneration(result.generation)
    if (result.token) input.onToken?.(result.token)
  }

  const status = async (sessionID: string) => {
    const current = await input.api().control.status({ sessionID })
    const role = current.role ?? "controller"
    setControlGeneration(current.generation)
    setState({
      role,
      controller: current.controller && current.controller !== current.clientID ? current.controller : undefined,
      generation: current.generation,
      loading: false,
    })
    return current
  }

  const claim = async (sessionID: string) => {
    try {
      adopt(await input.api().control.claim({ sessionID }))
      setState((previous) => ({ ...previous, controller: undefined, loading: false, error: undefined }))
    } catch {
      await status(sessionID).catch(() => undefined)
    }
  }

  const takeControl = async () => {
    const sessionID = input.sessionID()
    if (!sessionID) return
    try {
      adopt(await input.api().control.takeover({ sessionID }))
      setState((previous) => ({ ...previous, role: "controller", controller: undefined, error: undefined }))
    } catch (error) {
      setState((previous) => ({
        ...previous,
        error: error instanceof Error ? error.message : "Could not take control",
      }))
    }
  }

  const heartbeat = async (sessionID: string) => {
    const current = await input.api().control.status({ sessionID })
    if (current.controller && current.controller !== current.clientID) {
      setControlGeneration(0)
      setState({
        role: current.role ?? "controller",
        controller: current.controller,
        generation: current.generation,
        loading: false,
      })
      return
    }
    await claim(sessionID)
  }

  createEffect(() => {
    const sessionID = input.sessionID()
    clearInterval(timer)
    if (!sessionID) return
    stopped = false
    void status(sessionID).then(
      (current) => {
        // The first device to open a free session controls it; a session another device holds stays view-only.
        if ((current.role ?? "controller") === "controller" && !current.controller) return claim(sessionID)
      },
      (error) => setState((previous) => ({ ...previous, loading: false, error: String(error) })),
    )
    timer = setInterval(() => {
      if (!stopped) void heartbeat(sessionID).catch(() => undefined)
    }, HEARTBEAT_MS)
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
    writable: () => state().role === "controller" && !state().controller && !state().loading,
    takeControl,
  }
}
