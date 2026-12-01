import { describe, expect, test } from "bun:test"
import {
  gatewaySettings,
  gatewayURL,
  isNewer,
  markDismissed,
  noticesPlatform,
  parseLatest,
  parseNotices,
  pendingNotices,
  type DesktopNotice,
  type LatestDesktop,
} from "./notices"

const notice = (id: string, kind: DesktopNotice["kind"] = "popup"): DesktopNotice => ({
  id,
  kind,
  title: `Title ${id}`,
  body: `Body ${id}`,
  url: null,
  url_label: null,
})

const latest = (version: string, required = false): LatestDesktop => ({
  version,
  notes: null,
  url: "https://aerless.ai/code/",
  required,
})

describe("desktop notices", () => {
  test("reads the aerless provider base URL and key from the app's config documents", () => {
    expect(
      gatewaySettings([
        { type: "document", info: { providers: { aerless: { settings: { baseURL: "https://one.test/v1" } } } } },
        { type: "document", info: { providers: { aerless: { settings: { apiKey: "key" } } } } },
        { type: "document", info: {} },
      ]),
    ).toEqual({ baseURL: "https://one.test/v1", apiKey: "key" })
  })

  test("keeps a gateway path prefix and replaces the provider's /v1", () => {
    expect(gatewayURL("https://api.aerless.ai/v1", "/v1/desktop/notices")).toBe(
      "https://api.aerless.ai/v1/desktop/notices",
    )
    expect(gatewayURL("https://host.test/api/v1/", "/v1/config")).toBe("https://host.test/api/v1/config")
  })

  test("maps the app's OS to the platform the API filters on", () => {
    expect(noticesPlatform("macos")).toBe("mac")
    expect(noticesPlatform("windows")).toBe("windows")
    expect(noticesPlatform(undefined)).toBeUndefined()
  })

  test("parses notices and the newest release, ignoring malformed rows", () => {
    const payload = {
      object: "list",
      data: [
        { id: "1", kind: "banner", title: "One", body: "Body", url: null, url_label: null },
        { id: 2, title: "Bad" },
      ],
    }
    expect(parseNotices(payload)).toEqual([
      { id: "1", kind: "banner", title: "One", body: "Body", url: null, url_label: null },
    ])
    expect(
      parseLatest({ latest_desktop: { version: "2.5.0", notes: "Notes", url: "https://x", required: true } }),
    ).toEqual({ version: "2.5.0", notes: "Notes", url: "https://x", required: true })
    expect(parseLatest({ latest_desktop: { version: "next" } })).toBeUndefined()
  })

  test("selects unread notices and a newer release only", () => {
    const pending = pendingNotices([notice("1"), notice("2")], latest("2.5.0"), "2.4.1", ["2"])
    expect(pending.map((item) => (item.type === "notice" ? item.notice.id : item.latest.version))).toEqual([
      "1",
      "2.5.0",
    ])
    expect(pendingNotices([], latest("2.4.1"), "2.4.1", [])).toEqual([])
    expect(pendingNotices([], latest("2.3.0"), "2.4.1", [])).toEqual([])
  })

  test("a dismissed version prompt and older releases do not show", () => {
    expect(pendingNotices([], latest("2.5.0"), "2.4.1", ["version:2.5.0"])).toEqual([])
    expect(isNewer("2.5.0", "2.4.1")).toBe(true)
    expect(isNewer("2.4.1", "2.4.1")).toBe(false)
    expect(isNewer("", "2.4.1")).toBe(false)
  })

  test("dismissing keeps one copy and a bounded history", () => {
    expect(markDismissed(["1"], "2")).toEqual(["1", "2"])
    expect(markDismissed(["1", "2"], "2")).toEqual(["1", "2"])

    const full = Array.from({ length: 200 }, (_, index) => String(index))
    expect(markDismissed(full, "new")).toEqual([...full.slice(1), "new"])
  })
})
