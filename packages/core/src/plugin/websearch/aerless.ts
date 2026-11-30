export * as WebSearchAerless from "./aerless.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Duration, Effect, Schema, Scope } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../../app.js"
import { Config } from "../../config.js"
import { foldSettings } from "../provider/configured.js"

const SearchResponse = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      url: Schema.String,
      snippet: Schema.String,
    }),
  ),
})

/** Web search through the AERless gateway (`POST /v1/search`), with the key and base URL of the `aerless` provider. */
export const Plugin = define<HttpClient.HttpClient | Config.Service | Scope.Scope>({
  id: "opencode.websearch.aerless",
  effect: Effect.fn("WebSearchAerless.Plugin")(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    const config = yield* Config.Service
    // Offered only where an `aerless` provider is configured, so other setups keep their provider list.
    if (typeof foldSettings(yield* config.entries(), "aerless", undefined)?.baseURL !== "string") return
    yield* ctx.websearch.transform((editor) => {
      editor.add({
        id: "aerless",
        name: "Aerless",
        execute: (input) =>
          Effect.gen(function* () {
            const settings = foldSettings(yield* config.entries(), "aerless", undefined)
            if (typeof settings?.baseURL !== "string") return yield* Effect.fail(new Error("The aerless provider is not configured"))
            const request = yield* HttpClientRequest.post(`${settings.baseURL.replace(/\/+$/, "")}/search`).pipe(
              HttpClientRequest.acceptJson,
              HttpClientRequest.setHeaders({ "User-Agent": App.useragent(ctx.app) }),
              HttpClientRequest.bearerToken(typeof settings.apiKey === "string" ? settings.apiKey.trim() : ""),
              HttpClientRequest.bodyJson({ query: input.query, max_results: 8 }),
            )
            const response = yield* HttpClient.withScope(HttpClient.filterStatusOk(http))
              .execute(request)
              .pipe(
                Effect.flatMap(HttpClientResponse.schemaBodyJson(SearchResponse)),
                Effect.scoped,
                Effect.timeoutOrElse({
                  duration: Duration.seconds(25),
                  orElse: () => Effect.fail(new Error("Aerless web search request timed out")),
                }),
              )
            return response.results.map((item) => ({
              url: item.url,
              title: item.title,
              ...(item.snippet ? { content: item.snippet } : {}),
              time: {},
            }))
          }),
      })
    })
  }),
})
