import { Context, Duration, Effect, Layer, Option, Schema } from "effect";
import {
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { RateLimiter } from "effect/persistence";

import { RADIO_BROWSER_BASE_PATH, TUNEIN_BASE_PATH } from "./api/bmx.ts";
import { ClientIpHeader } from "./config.ts";
import { DevicesRepo } from "./devices/devices-repo.ts";
import { AccountId } from "./marge/account.ts";
import {
  accountIdOf,
  isRoutedAccountRequest,
  pathOf,
  routedPathOf,
} from "./request-path.ts";

/** A token bucket each client has: `limit` requests, refilled over `window`. */
interface Bucket {
  readonly name: string;
  readonly limit: number;
  readonly window: Duration.Input;
}

/**
 * Every request but `GET /`, Railway's healthcheck. A speaker's boot is about
 * ten requests, so a household behind one address stays far below it.
 */
const ALL: Bucket = { name: "all", limit: 600, window: "1 minute" };

/** Station lookups, each of which can call TuneIn or Radio Browser. */
const STATIONS: Bucket = { name: "stations", limit: 60, window: "1 minute" };

/** `POST`, `PUT` and `DELETE` requests, which write to the database. */
const WRITES: Bucket = { name: "writes", limit: 60, window: "1 minute" };

/**
 * Requests naming an account no speaker is paired with. Its id is the only
 * secret guarding a household's presets, so a client guessing ids runs out of
 * these; a new household's setup only spends a few.
 */
const ACCOUNT_MISSES: Bucket = {
  name: "account-misses",
  limit: 20,
  window: "1 hour",
};

const STATION_PATHS = [
  `${TUNEIN_BASE_PATH}/v1/playback/station/`,
  `${RADIO_BROWSER_BASE_PATH}/stations/byuuid/`,
];

const WRITE_METHODS = ["POST", "PUT", "DELETE"];

const isAccountId = Schema.is(AccountId);

/** The `429` answering a request over `bucket`, after `retryAfter`. */
const tooManyRequests = (bucket: Bucket, retryAfter: Duration.Duration) => {
  const seconds = String(
    Math.max(1, Math.ceil(Duration.toMillis(retryAfter) / 1000)),
  );
  return HttpServerResponse.empty({
    status: 429,
    headers: {
      "retry-after": seconds,
      // As `HttpMiddleware.rateLimit` reports its buckets'.
      "ratelimit-limit": String(bucket.limit),
      "ratelimit-remaining": "0",
      "ratelimit-reset": seconds,
    },
  });
};

/**
 * The `429` a request naming an account was refused with. Such a request is
 * still routed, so its server span records the path with the account id
 * redacted, as the route it matches does; `AnswerRefusals` then answers it
 * instead of the route's handler.
 */
export class Refusal extends Context.Service<
  Refusal,
  HttpServerResponse.HttpServerResponse
>()("@revive-st/api/RateLimits/Refusal") {}

/**
 * Route middleware answering a `Refusal` in place of the route's handler. Every
 * route an account path can reach needs it.
 */
export const AnswerRefusals = HttpRouter.middleware((handler) =>
  Effect.flatMap(
    Effect.serviceOption(Refusal),
    Option.match({ onNone: () => handler, onSome: Effect.succeed }),
  ),
).layer;

/**
 * Per-client request limits, counted in memory: they restart with the server,
 * which is fine for limits against abuse.
 */
export class RateLimits extends Context.Service<
  RateLimits,
  {
    /**
     * Answers a request over one of its client's limits with a bare `429`,
     * `Retry-After` and `RateLimit-*` headers, before running `httpApp`; a
     * request on a routed account path runs it with its `Refusal`, to be
     * routed.
     * Every bucket the request falls in spends a token, in order, and every
     * response reports the bucket with the fewest left.
     */
    readonly limit: <Failure, Requirements>(
      httpApp: Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        Failure,
        Requirements
      >,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Failure,
      Requirements | HttpServerRequest.HttpServerRequest
    >;
  }
>()("@revive-st/api/RateLimits") {
  static readonly layer = Layer.effect(
    RateLimits,
    Effect.gen(function* () {
      const limiter = yield* RateLimiter.RateLimiter;
      const devicesRepo = yield* DevicesRepo;
      const clientIpHeader = yield* ClientIpHeader;

      /** The header's address when it carries one, else the peer's. */
      const clientOf = (request: HttpServerRequest.HttpServerRequest) => {
        const forwarded = Option.flatMap(clientIpHeader, (header) =>
          Option.fromUndefinedOr(request.headers[header]?.trim()),
        ).pipe(Option.filter((address) => address !== ""));
        return Option.getOrElse(
          Option.orElse(forwarded, () => request.peerAddress),
          () => "unknown",
        );
      };

      /** Spends a token from the client's `bucket`, or answers `429`. */
      const byClient = (bucket: Bucket) =>
        HttpMiddleware.rateLimit({
          limiter,
          algorithm: "token-bucket",
          limit: bucket.limit,
          window: bucket.window,
          key: (request) => `${bucket.name}:${clientOf(request)}`,
        });

      /** Spends `tokens` from the client's `bucket`, failing when it has fewer. */
      const take = (bucket: Bucket, client: string, tokens: number) =>
        limiter.consume({
          algorithm: "token-bucket",
          onExceeded: "fail",
          key: `${bucket.name}:${client}`,
          limit: bucket.limit,
          window: bucket.window,
          tokens,
        });

      /** Spends a token, or how long until one is left. */
      const spend = (bucket: Bucket, client: string) =>
        take(bucket, client, 1).pipe(
          Effect.as(Option.none<Duration.Duration>()),
          Effect.catchReason(
            "RateLimiterError",
            "RateLimitExceeded",
            (reason) => Effect.succeedSome(reason.retryAfter),
          ),
          Effect.orDie,
        );

      /** Nothing when a token is left, else about how long until one is. */
      const tokenLeft = (bucket: Bucket, client: string) =>
        take(bucket, client, 0).pipe(
          Effect.map(({ remaining }) =>
            remaining >= 1
              ? Option.none<Duration.Duration>()
              : Option.some(
                  // How long the bucket takes to refill one token.
                  Duration.divideUnsafe(
                    Duration.fromInputUnsafe(bucket.window),
                    bucket.limit,
                  ),
                ),
          ),
          Effect.orDie,
        );

      /**
       * How long the client must wait when the request names an account no
       * speaker is paired with, and it is out of misses.
       */
      const checkAccount = Effect.fn("RateLimits.checkAccount")(function* (
        request: HttpServerRequest.HttpServerRequest,
      ) {
        // Other ids are rejected by the endpoint itself.
        const accountId = accountIdOf(request.url);
        if (accountId === undefined || !isAccountId(accountId)) {
          return Option.none<Duration.Duration>();
        }
        const client = clientOf(request);
        const paired = yield* devicesRepo.findByAccount(accountId);
        // A client out of misses is refused known accounts too: answering
        // them would tell its guesses apart.
        return paired.length === 0
          ? yield* spend(ACCOUNT_MISSES, client)
          : yield* tokenLeft(ACCOUNT_MISSES, client);
      });

      const limit = <Failure, Requirements>(
        httpApp: Effect.Effect<
          HttpServerResponse.HttpServerResponse,
          Failure,
          Requirements
        >,
      ) =>
        HttpServerRequest.HttpServerRequest.use((request) => {
          const path = pathOf(request.url);
          if (request.method === "GET" && path === "/") {
            return httpApp;
          }
          let served = false;
          const serve = Effect.suspend(() => {
            served = true;
            return httpApp;
          });
          let limited: Effect.Effect<
            HttpServerResponse.HttpServerResponse,
            Failure | RateLimiter.RateLimiterError,
            Requirements | HttpServerRequest.HttpServerRequest
          > = checkAccount(request).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => serve,
                onSome: (retryAfter) =>
                  Effect.succeed(tooManyRequests(ACCOUNT_MISSES, retryAfter)),
              }),
            ),
          );
          // Innermost first, so ALL spends first, then STATIONS, then WRITES.
          if (WRITE_METHODS.includes(request.method)) {
            limited = byClient(WRITES)(limited);
          }
          // Matched as the router matches routes, so another spelling of a
          // station path can't skip its bucket.
          const routedPath = routedPathOf(request.url).toLowerCase();
          if (STATION_PATHS.some((prefix) => routedPath.startsWith(prefix))) {
            limited = byClient(STATIONS)(limited);
          }
          return byClient(ALL)(limited).pipe(
            // The in-memory store does not fail.
            Effect.catchTag("RateLimiterError", (error) => Effect.die(error)),
            Effect.flatMap((response) =>
              served || !isRoutedAccountRequest(request.method, request.url)
                ? Effect.succeed(response)
                : httpApp.pipe(Effect.provideService(Refusal, response)),
            ),
          );
        });

      return RateLimits.of({ limit });
    }),
  ).pipe(
    Layer.provide(RateLimiter.layer),
    Layer.provide(RateLimiter.layerStoreMemory),
  );
}
