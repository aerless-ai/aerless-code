import { createEffect } from "solid-js"
import type { OS, ServerRef, SetupContext } from "@opencode/plugin/gui"
import type definition from "./index"

/** A notice the admin page published for AERless Desktop. */
export interface DesktopNotice {
  readonly id: string
  readonly kind: "banner" | "popup"
  readonly title: string
  readonly body: string
  readonly url: string | null
  readonly url_label: string | null
}

/** The newest release from `/v1/config`. */
export interface LatestDesktop {
  readonly version: string
  readonly notes: string | null
  readonly url: string
  readonly required: boolean
}

export type Pending =
  | { readonly type: "notice"; readonly notice: DesktopNotice }
  | { readonly type: "version"; readonly latest: LatestDesktop }

const SEMVER = /^\d+\.\d+\.\d+$/
const DISMISSED_LIMIT = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The `aerless` provider's base URL and key, from the config documents the app already reads. */
export function gatewaySettings(entries: readonly unknown[]) {
  let baseURL: string | undefined
  let apiKey: string | undefined

  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "document" || !isRecord(entry.info)) continue
    const providers = entry.info.providers
    if (!isRecord(providers) || !isRecord(providers.aerless)) continue
    const settings = providers.aerless.settings
    if (!isRecord(settings)) continue
    if (typeof settings.baseURL === "string") baseURL = settings.baseURL
    if (typeof settings.apiKey === "string") apiKey = settings.apiKey
  }

  return { baseURL, apiKey }
}

/** A gateway route for a provider base URL, keeping any path prefix before `/v1`. */
export function gatewayURL(baseURL: string, path: string) {
  const url = new URL(baseURL)
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")
  url.pathname = `${prefix}${path}`
  url.search = ""
  url.hash = ""
  return url.toString()
}

/** The platform name the notices API filters on. */
export function noticesPlatform(os: OS | undefined) {
  return os === "macos" ? "mac" : os
}

function compareSemver(a: string, b: string) {
  const pa = a.split(".").map(Number)
  const pb = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

export function isNewer(version: string, current: string) {
  return SEMVER.test(version) && SEMVER.test(current) && compareSemver(version, current) > 0
}

export function parseNotices(payload: unknown): DesktopNotice[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return []

  return payload.data.flatMap((item): DesktopNotice[] => {
    if (!isRecord(item)) return []
    if (typeof item.id !== "string" || typeof item.title !== "string" || typeof item.body !== "string") return []
    return [
      {
        id: item.id,
        kind: item.kind === "banner" ? "banner" : "popup",
        title: item.title,
        body: item.body,
        url: typeof item.url === "string" ? item.url : null,
        url_label: typeof item.url_label === "string" ? item.url_label : null,
      },
    ]
  })
}

export function parseLatest(payload: unknown): LatestDesktop | undefined {
  if (!isRecord(payload) || !isRecord(payload.latest_desktop)) return undefined
  const latest = payload.latest_desktop
  if (typeof latest.version !== "string" || !SEMVER.test(latest.version)) return undefined
  if (typeof latest.url !== "string") return undefined
  return {
    version: latest.version,
    notes: typeof latest.notes === "string" ? latest.notes : null,
    url: latest.url,
    required: latest.required === true,
  }
}

/** Unread notices, then a version prompt when the server knows a newer release. */
export function pendingNotices(
  notices: readonly DesktopNotice[],
  latest: LatestDesktop | undefined,
  current: string,
  dismissed: readonly string[],
): Pending[] {
  const seen = new Set(dismissed)
  const pending: Pending[] = notices
    .filter((notice) => !seen.has(notice.id))
    .map((notice) => ({ type: "notice", notice }))

  if (latest && isNewer(latest.version, current) && !seen.has(`version:${latest.version}`)) {
    pending.push({ type: "version", latest })
  }

  return pending
}

/** Adds an id once, keeping the newest few so the store cannot grow without bound. */
export function markDismissed(dismissed: readonly string[], id: string) {
  if (dismissed.includes(id)) return [...dismissed]
  return [...dismissed, id].slice(-DISMISSED_LIMIT)
}

async function readJSON(url: string, key: string | undefined, signal: AbortSignal) {
  try {
    const response = await fetch(url, {
      signal,
      headers: {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
    })
    if (!response.ok) return undefined
    return (await response.json()) as unknown
  } catch {
    return undefined
  }
}

function dismiss(ctx: SetupContext<typeof definition>, id: string) {
  ctx.stores.dismissed.set(markDismissed(ctx.stores.dismissed.value ?? [], id))
}

async function present(ctx: SetupContext<typeof definition>, item: Pending) {
  if (item.type === "version") {
    const latest = item.latest
    const download = await ctx.dialogs.confirm({
      title: ctx.t("notice.version.title"),
      description:
        latest.notes ?? ctx.t("notice.version.description", { version: latest.version, current: ctx.app.version }),
      confirm: ctx.t("notice.version.download"),
      cancel: ctx.t("notice.later"),
    })

    if (download) ctx.system.openExternal(latest.url)
    // A required update asks again next start until the user acts on it.
    if (download || !latest.required) dismiss(ctx, `version:${latest.version}`)
    return
  }

  const notice = item.notice
  const url = notice.url

  if (notice.kind === "banner") {
    ctx.toast.show({
      title: notice.title,
      description: notice.body,
      persistent: true,
      actions: [
        ...(url
          ? [
              {
                label: notice.url_label ?? ctx.t("notice.open"),
                run: () => {
                  dismiss(ctx, notice.id)
                  ctx.system.openExternal(url)
                },
              },
            ]
          : []),
        { label: ctx.t("notice.dismiss"), run: () => dismiss(ctx, notice.id) },
      ],
    })
    return
  }

  const action = url
    ? await ctx.dialogs.confirm({
        title: notice.title,
        description: notice.body,
        confirm: notice.url_label ?? ctx.t("notice.open"),
        cancel: ctx.t("notice.dismiss"),
      })
    : (await ctx.dialogs.alert({
        title: notice.title,
        description: notice.body,
        ok: ctx.t("notice.dismiss"),
      }),
      false)

  if (action && url) ctx.system.openExternal(url)
  dismiss(ctx, notice.id)
}

async function load(ctx: SetupContext<typeof definition>, server: ServerRef) {
  const entries = await server.client.config.get().catch(() => undefined)
  if (!entries) return

  const { baseURL, apiKey } = gatewaySettings(entries)
  if (!baseURL) return
  // A `{file:…}` the server did not resolve is not a key; the notices route is public anyway.
  const key = apiKey?.startsWith("{") ? undefined : apiKey

  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)])
  const notices = new URL(gatewayURL(baseURL, "/v1/desktop/notices"))
  notices.searchParams.set("version", ctx.app.version)
  const platform = noticesPlatform(ctx.desktop?.os)
  if (platform) notices.searchParams.set("platform", platform)
  const config = gatewayURL(baseURL, "/v1/config")
  const [noticesPayload, configPayload] = await Promise.all([
    readJSON(notices.toString(), key, signal),
    readJSON(config, key, signal),
  ])

  if (ctx.signal.aborted) return

  const pending = pendingNotices(
    parseNotices(noticesPayload),
    parseLatest(configPayload),
    ctx.app.version,
    ctx.stores.dismissed.value ?? [],
  )

  for (const item of pending) {
    if (ctx.signal.aborted) return
    await present(ctx, item)
  }
}

/** Fetches once per window, after the app's own server is up, and shows what is unread. */
export function installNotices(ctx: SetupContext<typeof definition>) {
  let started = false

  createEffect(() => {
    if (started) return
    const server = ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .find((server) => server?.builtin)
    if (!server) return

    started = true
    void load(ctx, server)
  })
}
