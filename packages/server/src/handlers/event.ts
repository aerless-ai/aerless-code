import { Event } from "@opencode/schema/event"
import { Effect, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { EventFeed } from "../event-feed"
import { authFor } from "../middleware/authorization"

export const EventHandler = HttpApiBuilder.group(Api, "server.event", (handlers) =>
  Effect.gen(function* () {
    const feed = yield* EventFeed.Service
    return handlers.handleRaw("event.subscribe", (ctx) =>
      Effect.gen(function* () {
        const connected = {
          id: Event.ID.create(),
          type: "server.connected",
          data: {},
        } as const
        // A viewer sees only session events: credentials, config, plugins, MCP, PTY and machine events never leave
        // the server on its feed. Session reads are already allowed for a viewer, so this is its conversation.
        const viewer = authFor(ctx.request)?.identity?.role === "viewer"
        const filter = viewer
          ? (event: { readonly type: string; readonly data: unknown }) =>
              event.type.startsWith("session.") &&
              typeof (event.data as { readonly sessionID?: unknown }).sessionID === "string"
          : undefined
        const output = Stream.unwrap(
          feed
            .subscribe(ctx.query.types, filter)
            .pipe(Effect.map((live) => Stream.make(EventFeed.frame(connected)).pipe(Stream.concat(live)))),
        )
        const heartbeat = Stream.tick("15 seconds").pipe(Stream.map(() => ": heartbeat\n\n"))
        return HttpServerResponse.stream(
          output.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
          {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          },
        )
      }),
    )
  }),
)
